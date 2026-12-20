import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type StreamChunk, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Router } from '../src/router.js'
import { Store, InputError } from '../src/store.js'
import { candidateState, type Group, latestSuccess, providerId, routeKey } from '../src/shared.js'

const model = 'deepseek-v4.1-flash-1214'
const routes = ['A', 'B', 'C'].map(provider => ({ provider, model, enabled: true }))
const group: Group = { id: '', name: 'Flash', strategy: 'priority', routes, fallbackSeconds: 60 }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const success: StreamChunk[] = [{ type: 'text-delta', index: 0, text: 'OK' }, stop]
async function expectSuccess(stream: AsyncIterable<StreamChunk>) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  assert.deepEqual(chunks, success)
}
const limited: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: {
  code: 'RATE_LIMIT', status: 429, message: '429: {"code":"loomy_quota","reset_at":1797474644229}',
} } }
const reset = 1797474644229

async function setup(t: TestContext, strategy: Group['strategy'] = 'priority') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mr-test-'))
  const path = join(dir, 'state.json')
  const time = { now: reset - 12345 }
  const store = new Store(path, () => time.now)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
  const calls: string[] = []
  const hidden = new Set<string>()
  const handlers = new Map<string, () => Promise<StreamChunk[]> | StreamChunk[]>()
  class Upstream extends LlmAdapter {
    async listModels(provider: string) {
      if (provider === 'broken') throw new Error('offline')
      if (hidden.has(provider)) return []
      return [{ provider, id: model, name: 'Flash' }]
    }
    async *stream(options: GenerateOptions) {
      calls.push(options.provider)
      assert.equal(options.model, model)
      yield* await (handlers.get(options.provider)?.() ?? success)
    }
  }
  ctx.llm.registerAdapter(['A', 'B', 'C', 'broken'], new Upstream())
  const router = new Router(ctx.llm, store, () => time.now)
  ctx.llm.registerAdapter([providerId], router)
  const { models } = await router.snapshot()
  store.edit(0, { ...group, strategy }, models)
  const saved = store.state.groups[0]
  const options: GenerateOptions = { provider: providerId, model: saved.id, messages: [] }
  const run = async (signal?: AbortSignal) => {
    const result: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({ ...options, signal })) result.push(chunk)
    return result
  }
  return { calls, hidden, time, handlers, router, run, store, saved, path, ctx, options, models }
}

test('catalog refresh skips missing IDs without suspending them or changing the group', async t => {
  const { hidden, router, store, calls, run } = await setup(t)
  hidden.add('A')
  assert.equal((await router.snapshot()).models.length, 3)
  assert.equal((await router.snapshot(true)).models.length, 2)
  await run()
  assert.deepEqual(store.state.pauses, {})
  assert.equal(store.state.groups[0].routes.length, 3)
  hidden.clear()
  assert.equal((await router.snapshot(true)).models.length, 3)
  await run()
  assert.deepEqual(calls, ['B', 'A'])
})

test('real Harness registry: catalog isolation, per-platform 429, precise failback and disk reload', async t => {
  const { calls, run, time, handlers, router, path, ctx, saved } = await setup(t)
  assert.equal((await router.snapshot()).models.length, 3)
  assert.deepEqual((await router.snapshot()).unavailable, ['broken'])
  assert.equal((await ctx.llm.listModels(providerId))[0].id, saved.id)
  assert.equal(ctx.llm.providerRetryPolicy(providerId).mode, 'normal')
  handlers.set('A', () => [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }, limited])
  assert.deepEqual(await run(), success)
  const restored = new Store(path)
  assert.equal(restored.state.deadlines[routeKey(routes[0])], reset)
  assert.equal(restored.state.events[1].next?.provider, 'B')
  assert.ok(!readFileSync(path, 'utf8').includes('loomy_quota'))
  time.now = reset - 1
  await run()
  time.now = reset
  handlers.delete('A')
  await run()
  assert.deepEqual(calls, ['A', 'B', 'B', 'A'])
  assert.equal(new Store(path).state.deadlines[routeKey(routes[0])], undefined)
})

for (const policy of ['round-robin', 'weighted-round-robin'] as const) {
  test(policy + ': equal weights skip a busy route and resume it in turn', async t => {
    const { run, calls, handlers, time } = await setup(t, policy)
    handlers.set('B', () => [limited])
    for (let i = 0; i < 4; i++) await run()
    assert.deepEqual(calls, ['A', 'B', 'C', 'A', 'C'])
    time.now = reset
    handlers.clear()
    await run()
    await run()
    assert.deepEqual(calls.slice(-2), ['A', 'B'])
  })
}

test('limits are bounded and repeated requests during cooldown send no further upstream calls', async t => {
  const { run, calls, handlers } = await setup(t)
  for (const r of routes) handlers.set(r.provider, () => [limited])
  for (let i = 0; i < 2; i++) {
    const [chunk] = await run()
    assert.ok(chunk.type === 'finish' && chunk.reason.kind === 'error')
    assert.match(chunk.reason.failure.message, /最早恢复时间/)
  }
  assert.deepEqual(calls, ['A', 'B', 'C'])
})

test('one concurrent caller probes A on expiry, the other continues on B', async t => {
  const { run, calls, handlers, time, router } = await setup(t)
  handlers.set('A', () => [limited])
  await run()
  time.now = reset
  let release!: () => void
  const ready = new Promise<void>(resolve => handlers.set('A', () => new Promise(done => {
    release = () => done(success)
    resolve()
  })))
  const probe = run()
  await ready
  assert.equal((await router.snapshot()).status[routeKey(routes[0])].active, 1)
  await run()
  release()
  await probe
  assert.deepEqual(calls, ['A', 'B', 'A', 'B'])
})

const missing: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: {
  code: 'INVALID_REQUEST', status: 404,
  message: '404: {"code":"model_not_found","message":"模型已在网关中关闭: Trae-deepseek-v4.1-flash。完整列表见 GET /v1/models","type":"invalid_request_error"}',
} } }

const busy: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: {
  code: 'SERVER', status: 503, message: '503: service temporarily unavailable',
} } }

for (const policy of ['priority', 'round-robin', 'weighted-round-robin'] as const) {
  test(policy + ': gateway 404 then server failure continue to C, not a second user request', async t => {
    const { run, calls, handlers, store, time, router, saved, models } = await setup(t, policy)
    if (policy === 'weighted-round-robin')
      store.edit(1, { ...saved, routes: routes.map((r, i) => ({ ...r, weight: [5, 3, 2][i] })) }, models)
    handlers.set('A', () => [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }, missing])
    handlers.set('B', () => [busy])
    assert.deepEqual(await run(), success)
    assert.deepEqual(calls, ['A', 'B', 'C'])
    const { events } = store.state
    assert.equal(events[2].kind, 'error')
    assert.match(events[2].code!, /404.*MODEL_NOT_FOUND/)
    assert.equal(events[2].next?.provider, 'B')
    assert.equal(events[1].next?.provider, 'C')
    const { status } = await router.snapshot()
    const [a, b] = routes.map(routeKey)
    assert.equal(status[a].pause?.reason, 'missing')
    assert.equal(events[2].until, undefined)
    assert.equal(store.state.deadlines[a], undefined)
    assert.equal(status[b].until, time.now + 60000)
    await run()
    assert.equal(calls.join(''), 'ABCC')
    handlers.clear()
    time.now += 60000
    await run()
    assert.equal(calls.join(''), 'ABCCB')
    store.release(routes[0], status[a].pause!.id)
    if (policy === 'round-robin') await run() // C follows B, then A re-enters.
    await run()
    assert.equal(calls.at(-1), 'A')
  })
}

test('account restrictions and exhausted credit stay paused across groups, refresh and restart', async t => {
  const { run, calls, path, store, saved, models, options, handlers, router, ctx, time } = await setup(t)
  store.edit(1, { ...group, name: 'Other' }, models)
  handlers.set('A', () => [{ type: 'finish', reason: { kind: 'error', failure: {
    code: 'SERVER', status: 503, message: '503 所有启用中的账号都被限制器拦下（已跳过 1 个账号），无账号可转发：请检查余额读数与 Token 周期用量',
  } } }])
  handlers.set('B', () => [{ type: 'finish', reason: { kind: 'error', failure: {
    code: 'QUOTA', message: '429: {"error":{"code":"insufficient_quota"}}',
  } } }])
  assert.deepEqual(await run(), success)
  const [a, b] = routes.map(routeKey)
  const snapshot = await router.snapshot(true)
  const { pauses, deadlines } = store.state
  assert.equal(pauses[a].reason, 'restricted')
  assert.equal(pauses[b].reason, 'quota')
  assert.deepEqual(deadlines, {})
  for (const key of [a, b]) {
    assert.deepEqual(snapshot.status[key].pause, pauses[key])
    assert.equal(snapshot.stats[saved.id][key].limited, 1)
  }
  assert.ok(snapshot.events.every(e => e.until === undefined))
  time.now += 86400000
  options.model = store.state.groups[1].id
  const disk = new Store(path)
  const restored = new Router(ctx.llm, disk, () => time.now)
  await expectSuccess(restored.stream(options))
  assert.equal(calls.join(''), 'ABCC')
  disk.release(routes[0], pauses[a].id)
  await expectSuccess(restored.stream(options))
  assert.equal(calls.join(''), 'ABCCAC')
  assert.throws(() => disk.release(routes[0], pauses[a].id), InputError)
  assert.notEqual(disk.state.pauses[a].id, pauses[a].id)
  assert.deepEqual(disk.state.pauses[b], pauses[b])
})

test('smooth weighted slots split concurrent calls 5:3:2 and continue across restart', async t => {
  const { run, calls, path, saved, store, models, ctx, options, time } = await setup(t, 'weighted-round-robin')
  store.edit(1, { ...saved, routes: routes.map((r, i) => ({ ...r, weight: [5, 3, 2][i] })) }, models)
  await Promise.all([run(), run(), run(), run(), run()])
  const restored = new Router(ctx.llm, new Store(path), () => time.now)
  for (let i = 0; i < 5; i++) {
    await expectSuccess(restored.stream(options))
  }
  assert.equal(calls.join(''), 'ABCAABACBA')
})

test('turning off custom weighting preserves weights but rotates evenly until re-enabled', async t => {
  const { run, calls, saved, store, models, path } = await setup(t, 'weighted-round-robin')
  const weighted = routes.map((r, i) => ({ ...r, weight: [5, 3, 2][i] }))
  store.edit(1, { ...saved, routes: weighted }, models)
  store.edit(2, { ...store.state.groups[0], strategy: 'round-robin' }, models)
  const reloaded = new Store(path).state.groups[0]
  assert.deepEqual(reloaded.routes, weighted)
  for (let i = 0; i < 6; i++) await run()
  assert.equal(calls.join(''), 'ABCABC')
  store.edit(3, { ...reloaded, strategy: 'weighted-round-robin' }, models)
  for (let i = 0; i < 10; i++) await run()
  assert.equal(calls.slice(-10).join(''), 'ABCAABACBA')
})

test('weighted routing validates weights and skips disabled or cooling candidates', async t => {
  const { store, saved, models, run, handlers, time, calls } = await setup(t, 'weighted-round-robin')
  for (const weight of [0, 1.5, 101]) {
    assert.throws(() => store.edit(1, { ...saved, routes: [{ ...routes[0], weight }] }, models), InputError)
  }
  store.edit(1, { ...saved, routes: [
    { ...routes[0], weight: 100 }, { ...routes[1], weight: 100, enabled: false }, routes[2],
  ] }, models)
  handlers.set('A', () => [limited])
  await run()
  await run()
  handlers.clear()
  time.now = reset
  await run()
  assert.deepEqual(calls, ['A', 'C', 'C', 'A'])
})

test('manual release only clears the matching shared deadline, without issuing a request', async t => {
  const { run, calls, path, store, models, options, handlers, router } = await setup(t)
  store.edit(1, { ...group, name: 'Other' }, models)
  handlers.set('A', () => [busy])
  handlers.set('B', () => [limited])
  await run()
  options.model = store.state.groups[1].id
  await run()
  const before = new Store(path).state
  const key = routeKey(routes[0])
  const until = before.deadlines[key]
  assert.throws(() => store.release(routes[0], until - 1), InputError)
  assert.throws(() => store.release(routes[1], until), InputError)
  store.release(routes[0], until)
  assert.deepEqual(new Store(path).state, { ...before, deadlines: { [routeKey(routes[1])]: reset }, failures: { [routeKey(routes[1])]: 1 } })
  assert.equal((await router.snapshot()).status[key].error, undefined)
  assert.deepEqual(calls, ['A', 'B', 'C', 'C'])
  handlers.clear()
  await run()
  assert.deepEqual(calls, ['A', 'B', 'C', 'C', 'A'])
  assert.equal(store.state.stats[before.groups[0].id][key].errors, 1)
  assert.equal(store.state.stats[options.model][key].success, 1)
})

test('per-attempt counters survive history merging and exclude cancelled time', async t => {
  const { run, path, store, models, handlers, router, saved, time } = await setup(t)
  handlers.set('A', () => { time.now += 10; return [limited] })
  handlers.set('B', () => { time.now += 20; return [missing] })
  handlers.set('C', () => { time.now += 30; return success })
  await run()
  await run()
  assert.equal(store.state.events[0].count, 2)
  const controller = new AbortController()
  handlers.set('C', () => { time.now += 40; controller.abort(); return success })
  await run(controller.signal)
  const [a, b, c] = routes.map(routeKey)
  const stats = (await router.snapshot()).stats[saved.id]
  assert.deepEqual(stats, {
    [a]: { calls: 1, success: 0, limited: 1, errors: 0, aborted: 0, durationMs: 10 },
    [b]: { calls: 1, success: 0, limited: 0, errors: 1, aborted: 0, durationMs: 20 },
    [c]: { calls: 3, success: 2, limited: 0, errors: 0, aborted: 1, durationMs: 60,
      firstTokenCount: 2, firstTokenMs: 60, successMs: 60, timedSuccesses: 2, lastSuccessAt: time.now - 40, lastSuccessEffort: '' },
  })
  assert.deepEqual(new Store(path).state.stats[saved.id], stats)
  store.edit(1, { ...saved, routes: [routes[2]] }, models)
  assert.deepEqual(store.state.stats[saved.id], { [c]: stats[c] })
  store.edit(2, saved.id, models)
  assert.equal(store.state.stats[saved.id], undefined)
})

test('timings distinguish first meaningful output from total time across all periods', async t => {
  const { handlers, options, saved, router, time } = await setup(t)
  handlers.set('A', () => {
    time.now += 15
    return [{ type: 'block-start', index: 0, blockType: 'text' }, ...success]
  })
  const signal = new AbortController().signal
  for await (const chunk of router.stream({ ...options, sessionId: 'timing' as GenerateOptions['sessionId'],
    signal, toolHistory: { tools: [], updates: [] } })) {
    if (chunk.type === 'text-delta') time.now += 80
  }
  const snapshot = await router.snapshot()
  assert.equal(snapshot.events[0].firstTokenMs, 15)
  for (const period of [snapshot.stats, snapshot.today, snapshot.week]) {
    const s = period[saved.id][routeKey(routes[0])]
    assert.equal(s.firstTokenMs, 15)
    assert.equal(s.firstTokenCount, 1)
    assert.equal(s.successMs, 95)
    assert.equal(s.timedSuccesses, 1)
    assert.equal(s.lastSuccessAt, time.now)
  }
})

test('auxiliary calls do not leak partial blocks before switching', async t => {
  const { run, calls, handlers } = await setup(t)
  const start: StreamChunk = { type: 'block-start', index: 0, blockType: 'tool-call' }
  handlers.set('A', () => [start, limited])
  handlers.set('B', () => [start]) // missing finish
  assert.deepEqual(await run(), success)
  assert.deepEqual(calls, ['A', 'B', 'C'])
})

test('auth errors fail over but caller cancellation stops the chain immediately', async t => {
  const { run, calls, handlers, store } = await setup(t)
  const denied: StreamChunk = { type: 'finish', reason: { kind: 'error',
    failure: { code: 'AUTH', status: 401, message: 'not available' } } }
  handlers.set('A', () => [denied])
  assert.deepEqual(await run(), success)
  const controller = new AbortController()
  handlers.set('B', () => { controller.abort(); return [limited] })
  const [chunk] = await run(controller.signal)
  assert.ok(chunk.type === 'finish' && chunk.reason.kind === 'aborted')
  assert.deepEqual(calls, ['A', 'B', 'B'])
  assert.equal(store.state.deadlines[routeKey(routes[1])], undefined)
})

test('all invalid routes report the failure once with no infinite retries', async t => {
  const { run, calls, handlers } = await setup(t)
  for (const r of routes) handlers.set(r.provider, () => [missing])
  const result = await run()
  assert.equal(result.length, 1)
  const [end] = result
  assert.ok(end.type === 'finish' && end.reason.kind === 'error')
  assert.equal(end.reason.failure.code, 'INVALID_REQUEST')
  assert.match(end.reason.failure.message, /404/)
  const [paused] = await run()
  assert.ok(paused.type === 'finish' && paused.reason.kind === 'error')
  assert.equal(paused.reason.failure.code, 'ROUTER_PAUSED')
  assert.match(paused.reason.failure.message, /恢复/)
  assert.deepEqual(calls, ['A','B','C'])
})

test('agent stream switches at a new attempt, even if previous cooldown expires during retry', async t => {
  const { calls, ctx, handlers, options, router, time } = await setup(t, 'round-robin')
  const signal = new AbortController().signal
  const input: GenerateOptions = { ...options, sessionId: 'test' as GenerateOptions['sessionId'], signal,
    toolHistory: { tools: [], updates: [] } }
  const first: StreamChunk = { type: 'block-start', index: 0, blockType: 'text' }
  handlers.set('A', () => [first, { type: 'text-delta', index: 0, text: 'incomplete' }, missing])
  handlers.set('B', () => [first, success[0], limited])
  handlers.set('C', () => [first, success[0], missing])
  for (const expected of ['ROUTER_FAILOVER', 'ROUTER_FAILOVER', 'INVALID_REQUEST']) {
    const chunks = []
    const prepared = await ctx.llm.prepareCall({ provider: providerId, model: input.model }, signal)
    for await (const chunk of prepared.stream(input)) chunks.push(chunk)
    assert.deepEqual(chunks[0], first)
    const end = chunks.at(-1)
    assert.ok(end?.type === 'finish' && end.reason.kind === 'error')
    assert.equal(end.reason.failure.code, expected)
    assert.equal(router.canRetry(signal), expected === 'ROUTER_FAILOVER')
    assert.ok(!router.canRetry(new AbortController().signal))
    time.now += 120000
  }
  assert.deepEqual(calls, ['A', 'B', 'C'])
})

test('unexpected middleware throw and remote abort are not caller cancellation', async t => {
  const { ctx, run, handlers, calls, store } = await setup(t)
  ctx.on('llm/stream', (options, next) => {
    if (options.provider === 'A') throw new Error('middleware failed')
    return next()
  })
  handlers.set('B', () => [{ type: 'finish', reason: { kind: 'aborted',
    failure: { code: 'ABORTED', message: 'upstream closed stream' } } }])
  assert.deepEqual(await run(new AbortController().signal), success)
  assert.deepEqual(calls, ['B', 'C'])
  assert.equal(store.state.events[2].next?.provider, 'B')
})

test('ModelFlow migrates legacy profile once and preserves group ids, cursor and cooldown', async t => {
  const { path, store, models, handlers, run, saved, router } = await setup(t, 'round-robin')
  assert.deepEqual(router.providerInfo(), {id: 'dsh-model-flow', name: 'ModelFlow'})
  handlers.set('A', () => [limited])
  await run()
  const dir = dirname(path)
  const legacy = new Store(join(dir, 'dsh-model-router.json'))
  legacy.persist(store.state)
  const migrated = Store.forProfile(dir)
  assert.deepEqual(migrated.state, legacy.state)
  migrated.edit(1, { ...saved, name: 'renamed' }, models)
  assert.equal(Store.forProfile(dir).state.groups[0].name, 'renamed')
  assert.equal(new Store(join(dir, 'dsh-model-router.json')).state.groups[0].name, 'Flash')
})

test('parallel requests take separate round-robin slots; a restart preserves the cursor', async t => {
  const { run, calls, path, saved } = await setup(t, 'round-robin')
  await Promise.all([run(), run(), run(), run()])
  assert.deepEqual(calls, ['A', 'B', 'C', 'A'])
  assert.equal(new Store(path).state.cursors[saved.id], 1)
})

test('prepared requests cannot silently change destinations after an edit', async t => {
  const { ctx, options, saved, store, models, calls } = await setup(t)
  const prepared = await ctx.llm.prepareCall({ provider: options.provider, model: saved.id })
  store.edit(1, { ...saved, routes: [routes[2]] }, models)
  const chunks = []
  for await (const chunk of prepared.stream(options)) chunks.push(chunk)
  assert.deepEqual(calls, [])
  const [last] = chunks
  assert.ok(last.type === 'finish' && last.reason.kind === 'error')
  assert.equal(last.reason.failure.code, 'ROUTER_CHANGED')
})

test('legacy group flags are ignored, while disabled candidates remain disabled', async t => {
  const { store, saved, path, router, run, models, calls } = await setup(t)
  const old = { ...saved, enabled: false, routes: [{ ...routes[0], enabled: false }, routes[1]] }
  const { revision, events, deadlines, cursors } = store.state
  writeFileSync(path, JSON.stringify({ revision, events, deadlines, cursors, groups: [old] }))
  const restored = new Store(path)
  assert.deepEqual(restored.state.stats, {})
  assert.deepEqual(restored.state.scores, {})
  assert.deepEqual(restored.state.pauses, {})
  const loaded = restored.state.groups[0]
  assert.equal('enabled' in loaded, false)
  assert.equal(loaded.routes[0].enabled, false)
  assert.equal(loaded.routes[0].weight, 1)
  store.edit(1, old, models)
  assert.equal('enabled' in store.state.groups[0], false)
  assert.equal((await router.listModels())[0].id, saved.id)
  await run()
  assert.deepEqual(calls, ['B'])
})

test('group edits enforce revision, reject loops/duplicates, respect order and toggles', async t => {
  const { run, saved, calls, store, models, router } = await setup(t)
  for (const edit of [
    { routes: [] }, { routes: [routes[0], routes[0]] },
    { routes: [{ ...routes[0], provider: providerId }] }, { fallbackSeconds: 0 },
    { routes: [{ ...routes[0], model: 'unknown' }] },
  ]) assert.throws(() => store.edit(1, { ...saved, ...edit }, models), InputError)
  store.edit(1, { ...saved, routes: [{ ...routes[0], enabled: false }, routes[2], routes[1]] }, models)
  assert.throws(() => store.edit(1, saved, models), InputError)
  await run()
  assert.deepEqual(calls, ['C'])
  store.edit(2, { ...saved, routes: routes.map(r => ({ ...r, enabled: false })) }, models)
  assert.deepEqual(await router.listModels(), [])
  await run()
  assert.deepEqual(calls, ['C'])
  store.edit(3, saved.id, models)
  assert.equal((await router.snapshot()).groups.length, 0)
})

test('adaptive cooldown persists across restart, resets on success and can be disabled', async t => {
  const { store, time, path, handlers, run, options, ctx } = await setup(t)
  const key = routeKey(routes[0])
  handlers.set('A', () => [busy])
  await run()
  assert.equal(store.state.deadlines[key], time.now + 60_000)
  time.now += 60_000
  const disk = new Store(path)
  const router = new Router(ctx.llm, disk, () => time.now)
  const again = async () => { await expectSuccess(router.stream(options)) }
  await again()
  assert.equal(disk.state.deadlines[key], time.now + 300_000)
  time.now += 300_000
  handlers.clear()
  await again()
  assert.equal(disk.state.failures[key], undefined)
  handlers.set('A', () => [busy])
  disk.saveSettings(1, { ...disk.state.settings, adaptive: false })
  for (let n = 0; n < 2; n++) {
    await again()
    time.now += 60_000
    assert.equal(disk.state.deadlines[key], time.now)
  }
})

test('scoped rules change live scheduling, survive restarts and preserve failure categories', async t => {
  const { store, path, time, handlers, run, calls, router } = await setup(t)
  store.saveSettings(1, { ...store.state.settings, rules: [
    { provider: 'A', keyword: 'TEMPORARILY', action: 'pause' },
    { provider: '', keyword: 'temporarily', action: 'cooldown', seconds: 15 },
  ] })
  handlers.set('A', () => { time.now += 11; return [busy] })
  handlers.set('B', () => { time.now += 12; return [busy] })
  handlers.set('C', () => { time.now += 13; return success })
  await run()
  const [a, b] = routes.map(routeKey)
  const status = (await router.snapshot()).status
  assert.equal(status[a].pause?.reason, 'custom')
  assert.equal(status[b].until, time.now - 13 + 15000)
  const restored = new Store(path).state
  assert.deepEqual(restored.settings, store.state.settings)
  const first = restored.events[2]
  assert.equal(first.rule, 'TEMPORARILY')
  assert.equal(first.elapsedMs, 36)
  assert.deepEqual(first.trace?.map(step => [step.provider, step.kind, step.durationMs]),
    [['A','error',11], ['B','error',12], ['C','success',13]])
  handlers.clear()
  time.now += 15000
  await run()
  assert.equal(calls.join(''), 'ABCB')
})

test('usage snapshots count once including cache; daily windows expire independently of history', async t => {
  const { saved, store, run, router, path, time, handlers } = await setup(t)
  const key = routeKey(routes[0])
  handlers.set('A', () => [
    { type: 'usage', usage: { inputTokens: 2, outputTokens: 0 } },
    { type: 'usage', usage: { inputTokens: 5, cacheReadTokens: 7, cacheWriteTokens: 2, outputTokens: 8, reasoningTokens: 4 } },
    ...success,
  ])
  time.now = new Date(2026, 11, 20, 12).getTime()
  await run()
  time.now = new Date(2026, 11, 26, 12).getTime()
  await run()
  const { week, today } = await router.snapshot()
  assert.equal(today[saved.id][key].inputTokens, 14)
  assert.equal(today[saved.id][key].outputTokens, 8)
  assert.equal(week[saved.id][key].totalTokens, 44)
  assert.equal(new Store(path).state.stats[saved.id][key].calls, 2)
  time.now = new Date(2026, 11, 27, 12).getTime()
  assert.equal((await router.snapshot()).week[saved.id][key].totalTokens, 22)
  assert.deepEqual((await router.snapshot()).today, {})
  assert.throws(() => store.resetStats(0, saved.id), InputError)
  store.resetStats(1, saved.id)
  const state = new Store(path).state
  assert.deepEqual(state.stats, {})
  assert.equal(state.events[0].count, 2)
  assert.deepEqual((await router.snapshot()).week, {})
})

test('configuration imports append atomically, reject stale or invalid data, ignore IDs and extra fields', async t => {
  const { store, saved, models, path } = await setup(t)
  const settings = { adaptive: true, firstTokenSeconds: 10, rules: [
    { provider: '', keyword: 'budget', action: 'tomorrow' as const, time: '00:05' },
  ] }
  const other = { ...saved, name: 'Other', apiKey: 'not-imported' }
  const input = { version: 1 as const, groups: [other], settings, events: [{ secret: 'not-imported' }] }
  for (const bad of [
    { ...settings, firstTokenSeconds: 601 },
    { ...settings, idleSeconds: -1 },
    { ...settings, idleSeconds: 601 },
    { ...settings, idleSeconds: 1.1 },
    { ...settings, rules: [{ ...settings.rules[0], scope: 'global' as never }] },
    { ...settings, rules: [{ ...settings.rules[0], keyword: ' ' }] },
    { ...settings, rules: [{ ...settings.rules[0], keyword: 'Authorization: secret' }] },
    { ...settings, rules: [{ ...settings.rules[0], time: '24:00' }] },
  ]) assert.throws(() => store.saveSettings(1, bad), InputError)
  assert.throws(() => store.importConfig(1, { ...input, groups: [other, saved] }, models), InputError)
  assert.throws(() => store.importConfig(1, input, []), InputError)
  assert.equal(store.state.groups.length, 1)
  assert.equal(store.state.revision, 1)
  store.importConfig(1, input, models)
  assert.throws(() => store.saveSettings(1, settings), InputError)
  const state = new Store(path).state
  assert.notEqual(state.groups[1].id, saved.id)
  assert.deepEqual(state.groups[0], saved)
  assert.deepEqual(state.settings, settings)
  assert.ok(!JSON.stringify(state).includes('not-imported'))
})

test('batch tests exclude unavailable states and distinguish opt-in scopes', () => {
  const r = routes[0]
  assert.equal(candidateState(r, undefined, true, reset), '可用')
  assert.equal(candidateState(r, undefined, false, reset), '异常')
  assert.equal(candidateState({ ...r, enabled: false }, { active: 0, until: reset + 1 }, true, reset), '禁用')
  assert.equal(candidateState(r, { active: 0, pause: { id: '1', reason: 'quota' } }, true, reset), '暂停')
  assert.equal(candidateState(r, { active: 0, until: reset + 1 }, true, reset), '冷却')
  assert.equal(candidateState(r, { active: 0, until: reset }, true, reset), '可用')
  assert.equal(candidateState(r, { active: 1, until: reset }, true, reset), '验证中')
  assert.equal(candidateState({ ...r, maxConcurrency: 1 }, { active: 1 }, true, reset), '满载')
})

test('queued batch probes skip changed states and only send for the confirmed scope', async t => {
  const { store, router, handlers, run, calls, time, hidden } = await setup(t)
  const guard = { enabled: true, revision: 1, scope: '可用' } as const
  handlers.set('A', () => [limited])
  handlers.set('B', () => [missing])
  await run()
  handlers.clear()
  const before = structuredClone(store.state)
  for (const r of routes.slice(0, 2)) assert.equal((await router.probe(r, guard)).skipped, true)
  assert.equal((await router.probe(routes[2], { ...guard, enabled: false })).skipped, true)
  assert.equal((await router.probe(routes[2], { ...guard, revision: 0 })).skipped, true)
  assert.deepEqual(calls, ['A', 'B', 'C'])
  assert.ok((await router.probe(routes[2], guard)).ok)
  assert.ok((await router.probe(routes[2], { ...guard, enabled: false, scope: '禁用' })).ok)
  assert.ok((await router.probe(routes[1], { ...guard, scope: '暂停' })).ok)
  assert.ok((await router.probe(routes[0], { ...guard, scope: '冷却' })).ok)
  time.now = reset
  assert.equal((await router.probe(routes[0], { ...guard, scope: '冷却' })).skipped, true)
  hidden.add('C')
  await router.snapshot(true)
  assert.equal((await router.probe(routes[2], guard)).skipped, true)
  assert.deepEqual(calls, ['A', 'B', 'C', 'C', 'C', 'B', 'A'])
  assert.deepEqual(store.state, before)
})

test('latest success is per group and survives deleting calls but not resetting stats', async t => {
  const { store, router, run, saved, models, options, time } = await setup(t, 'round-robin')
  store.edit(1, { ...group, name: 'Other' }, models)
  const other = store.state.groups[1]
  const recent = (g: Group) => latestSuccess(g.routes, store.state.stats[g.id])
  assert.equal(recent(saved), undefined)
  await run()
  time.now++
  await run()
  const at = time.now
  time.now++
  await expectSuccess(router.stream({ ...options, model: other.id }))
  assert.equal(recent(other)?.route.provider, 'A')
  assert.equal(recent(saved)?.route.provider, 'B')
  store.deleteEvents(2, saved.id, store.state.events.filter(e => e.groupId === saved.id).map(e => e.id))
  assert.equal(recent(saved)?.at, at)
  assert.equal(recent(saved)?.route.provider, 'B')
  store.resetStats(2, saved.id)
  assert.equal(recent(saved), undefined)
  assert.equal(recent(other)?.at, time.now)
})

test('manual probes use only the exact catalog route and do not alter cooldown or statistics', async t => {
  const { store, router, handlers, run, calls } = await setup(t)
  handlers.set('A', () => [missing])
  await run()
  const before = structuredClone(store.state)
  await assert.rejects(() => router.probe({ provider: providerId, model }), InputError)
  await assert.rejects(() => router.probe({ provider: 'A', model: 'bogus' }), InputError)
  handlers.set('A', () => [{ type: 'text-delta', index: 0, text: 'OK' }, stop])
  assert.equal((await router.probe(routes[0])).ok, true)
  assert.deepEqual(calls, ['A','B','A'])
  assert.deepEqual(store.state, before)
})

test('a group may repeat its fifth cooldown, without overriding explicit pause rules', async t => {
  const { store, saved, time, handlers, run, path, models } = await setup(t)
  const key = routeKey(routes[0])
  const cooldown = { id: saved.id, fallbackSeconds: 1, cooldownSteps: [1, 2, 3, 4, 5], repeatLastCooldown: true }
  assert.throws(() => store.saveSettings(1, store.state.settings, { ...cooldown, repeatLastCooldown: 'yes' as unknown as boolean }), InputError)
  store.saveSettings(1, store.state.settings, cooldown)
  store.edit(2, { ...group, name: 'Other' }, models)
  const [one, two] = new Store(path).state.groups
  assert.equal(one.repeatLastCooldown, true)
  assert.equal(two.repeatLastCooldown, undefined)
  handlers.set('A', () => [busy])
  for (const seconds of [1, 2, 3, 4, 5, 5, 5]) {
    await run()
    time.now += seconds * 1000
    assert.equal(store.state.deadlines[key], time.now)
    assert.equal(store.state.pauses[key], undefined)
  }
  assert.equal(store.state.failures[key], 7)
  handlers.set('A', () => [missing])
  await run()
  assert.equal(store.state.pauses[key].reason, 'missing')
  store.release(routes[0], store.state.pauses[key].id)
  handlers.set('A', () => [busy])
  await run()
  assert.equal(store.state.deadlines[key], time.now + 1000)
  store.saveSettings(3, store.state.settings, { ...cooldown, repeatLastCooldown: false })
  assert.ok(!new Store(path).state.groups[0].repeatLastCooldown)
})

test('skip only this call does not advance or clear previous ladder steps, even at exhaustion', async t => {
  const { store, saved, time, handlers, calls, run, path } = await setup(t)
  const key = routeKey(routes[0])
  handlers.set('A', () => [busy])
  for (let i = 0; i < 5; i++) {
    await run()
    time.now = store.state.deadlines[key]
  }
  store.saveSettings(1, { ...store.state.settings, rules: [{ provider: 'A', keyword: 'model_not_found', action: 'skip' }] })
  handlers.set('A', () => [missing])
  for (let i = 0; i < 2; i++) {
    await run()
    assert.deepEqual(calls.slice(-2), ['A', 'B'])
    assert.equal(store.state.deadlines[key], time.now)
    assert.equal(store.state.pauses[key], undefined)
    assert.equal(store.state.failures[key], 5)
  }
  assert.equal(store.state.stats[saved.id][key].calls, 7)
  assert.equal(new Store(path).state.events.find(e => e.provider === 'A')?.skipOnce, true)
  handlers.clear()
  await run()
  assert.equal(calls.at(-1), 'A')
  assert.equal(store.state.failures[key], undefined)
})

test('default cooldown ladder waits 1/5/10/30/60 minutes, pauses after six and restarts on manual recovery', async t => {
  const { store, router, handlers, run, calls, path, time } = await setup(t)
  handlers.set('A', () => [busy])
  const key = routeKey(routes[0])
  for (const minutes of [1, 5, 10, 30, 60]) {
    await run()
    const until = time.now + minutes * 60000
    assert.equal(store.state.deadlines[key], until)
    time.now = until - 1
    const count = calls.length
    await run()
    assert.deepEqual(calls.slice(count), ['B'])
    time.now = until
  }
  await run()
  const paused = (await router.snapshot()).status[key]
  assert.equal(paused.failures, 6)
  assert.equal(paused.pause?.reason, 'exhausted')
  assert.equal(paused.until, undefined)
  assert.equal(new Store(path).state.pauses[key].id, paused.pause!.id)
  time.now += 86_400_000
  await run()
  assert.equal(calls.filter(p => p === 'A').length, 6)
  store.release(routes[0], paused.pause!.id)
  await run()
  assert.equal(store.state.deadlines[key], time.now + 60_000)
  assert.equal(store.state.failures[key], 1)
})

test('custom steps are validated, persisted, and never replace an explicit upstream reset', async t => {
  const { store, saved, path, models, time, run, handlers } = await setup(t)
  for (const steps of [[1], [0,2,3,4,5], [1,4,3,4,5], [1,2,3,4,86401], [1,2,3.5,4,5]])
    assert.throws(() => store.edit(1, { ...saved, cooldownSteps: steps }, models), InputError)
  const cooldownSteps = [2, 4, 6, 8, 10]
  store.edit(1, { ...saved, fallbackSeconds: 2, cooldownSteps }, models)
  assert.deepEqual(new Store(path).state.groups[0].cooldownSteps, cooldownSteps)
  const key = routeKey(routes[0])
  handlers.set('A', () => [limited])
  await run()
  assert.equal(store.state.deadlines[key], reset)
  time.now = reset
  handlers.set('A', () => [busy])
  await run()
  assert.equal(store.state.deadlines[key], reset + 4000)
})

test('first output timeout falls through to a healthy candidate and keeps the caller signal alive', async t => {
  const { store, handlers, run, calls } = await setup(t)
  store.saveSettings(1, { ...store.state.settings, firstTokenSeconds: 1 })
  const controller = new AbortController()
  handlers.set('A', () => new Promise(() => {}))
  assert.deepEqual(await run(controller.signal), success)
  assert.deepEqual(calls, ['A','B'])
  assert.equal(controller.signal.aborted, false)
  assert.equal(store.state.events[1].code, 'FIRST_TOKEN_TIMEOUT')
  assert.deepEqual(store.state.events[1].trace?.map(s => s.kind), ['error','success'])
})

test('empty successful responses fail over; reasoning and tool output are not empty', async t => {
  const { run, store, router, handlers, calls } = await setup(t)
  handlers.set('A', () => [
    { type: 'usage', usage: { inputTokens: 7, outputTokens: 0 } },
    { type: 'text-delta', index: 0, text: '   ' }, stop,
  ])
  handlers.set('B', () => [{ type: 'block-start', blockType: 'text', index: 0 }, stop])
  const reasoning: StreamChunk = { type: 'reasoning-delta', index: 0, text: 'reason' }
  handlers.set('C', () => [reasoning, stop])
  assert.deepEqual(await run(), [reasoning, stop])
  assert.deepEqual(calls, ['A', 'B', 'C'])
  assert.deepEqual(store.state.events.slice(1).map(e => e.code), ['EMPTY_RESPONSE', 'EMPTY_RESPONSE'])
  assert.equal((await router.probe(routes[0])).ok, false)
  const tool: StreamChunk = { type: 'tool-call-delta', index: 0, name: 'demo', id: 'call' as never, argumentsDelta: '{}' }
  handlers.set('C', () => [tool, { type: 'finish', reason: { kind: 'tool-calls' } }])
  assert.deepEqual((await run())[0], tool)
})

function barrier() {
  let open!: () => void
  const wait = new Promise<void>(resolve => { open = resolve })
  return { wait, open }
}

for (const scope of [undefined, '单项', '可用'] as const) {
  test((scope ?? 'legacy') + ' probes share capacity with live calls and release it after errors', async t => {
    const { store, models, saved, router, run, calls, handlers } = await setup(t)
    const a = { ...routes[0], maxConcurrency: 1 }
    store.edit(1, { ...saved, routes: [a, routes[1]] }, models)
    const guard = scope && { scope, enabled: true, maxConcurrency: 1, revision: 2 }
    const started = barrier(), release = barrier()
    handlers.set('A', async () => {
      if (calls.length === 1) { started.open(); await release.wait }
      return [busy]
    })
    const probe = router.probe(a, guard)
    await started.wait
    try {
      const s = await router.snapshot()
      assert.equal(s.status[routeKey(a)].active, 1)
      assert.equal(s.preview[saved.id].provider, 'B')
      assert.ok((await router.probe(a, guard)).skipped)
      assert.deepEqual(await run(), success)
      assert.deepEqual(calls, ['A', 'B'])
    } finally {
      release.open()
      await probe
    }
    assert.equal((await router.snapshot()).status[routeKey(a)].active, 0)
    assert.equal(store.state.stats[saved.id][routeKey(a)], undefined)
    assert.equal(store.state.deadlines[routeKey(a)], undefined)
    assert.equal(store.state.events.length, 1)
    handlers.clear()
    assert.ok((await router.probe(a, guard)).ok)
    assert.equal((await router.snapshot()).status[routeKey(a)].active, 0)
  })
}

test('a live call also blocks single probes on a full candidate', async t => {
  const { store, models, saved, router, run, handlers, calls } = await setup(t)
  store.edit(1, { ...saved, routes: [{ ...routes[0], maxConcurrency: 1 }] }, models)
  const ready = barrier(), gate = barrier()
  handlers.set('A', async () => {
    if (calls.length === 1) { ready.open(); await gate.wait }
    return success
  })
  const running = run()
  await ready.wait
  try {
    assert.ok((await router.probe(routes[0])).skipped)
    assert.deepEqual(calls, ['A'])
  } finally { gate.open(); await running }
})

test('disabled routes in another group cannot probe during recovery verification', async t => {
  const { store, models, router, handlers, time, run, calls } = await setup(t)
  const disabled = { ...routes[0], enabled: false }
  store.edit(1, { ...group, name: 'Other', routes: [disabled, routes[1]] }, models)
  handlers.set('A', () => [limited])
  await run()
  time.now = reset
  const ready = barrier(), gate = barrier()
  handlers.set('A', async () => {
    if (calls.length === 3) { ready.open(); await gate.wait }
    return success
  })
  const running = run()
  await ready.wait
  const guard = { enabled: false, revision: 2, scope: '禁用' as const }
  try {
    const status = (await router.snapshot()).status[routeKey(disabled)]
    assert.equal(candidateState(disabled, status, true, time.now), '验证中')
    assert.ok((await router.probe(disabled, guard)).skipped)
    assert.ok((await router.probe(disabled)).skipped)
    assert.deepEqual(calls, ['A', 'B', 'A'])
  } finally { gate.open(); await running }
  assert.ok((await router.probe(disabled, guard)).ok)
})

test('only the last reference drops local cooldown, even across removal and re-add', async t => {
  const { store, saved, models, run, handlers, router } = await setup(t)
  const key = routeKey(routes[0])
  store.edit(1, { ...group, name: 'Other', routes: [{ ...routes[0], enabled: false }, routes[2]] }, models)
  handlers.set('A', () => [busy])
  await run()
  store.edit(2, saved.id, models)
  assert.ok(store.state.deadlines[key])
  store.edit(3, { ...store.state.groups[0], routes: [routes[2]] }, models)
  assert.equal(store.state.deadlines[key], undefined)
  assert.equal(store.state.failures[key], undefined)
  store.edit(4, group, models)
  assert.equal((await router.snapshot()).preview[store.state.groups[1].id].provider, 'A')
})

test('only an actual provider reset survives deletion, history clearing and re-import before expiry', async t => {
  const { store, saved, models, run, handlers, time, path } = await setup(t)
  const key = routeKey(routes[0])
  const ready = barrier(), gate = barrier()
  let attempt = 0
  handlers.set('A', async () => {
    if (++attempt === 1) { ready.open(); await gate.wait; return [limited] }
    return [busy]
  })
  const first = run()
  await ready.wait
  await run()
  gate.open()
  await first
  assert.equal(store.state.deadlines[key], time.now + 60000)
  store.deleteEvents(1, saved.id, store.state.events.map(e => e.id))
  store.edit(1, saved.id, models)
  const disk = new Store(path, () => time.now)
  disk.importConfig(2, { version: 1, settings: disk.state.settings, groups: [group] }, models)
  assert.equal(disk.state.deadlines[key], reset)
  disk.edit(3, disk.state.groups[0].id, models)
  time.now = reset
  disk.edit(4, group, models)
  assert.equal(disk.state.deadlines[key], undefined)
})

test('legacy cooldown migration keeps matching limits but not ordinary errors or released limits', async t => {
  const { store, models, handlers, run, path, saved, time } = await setup(t)
  handlers.set('A', () => [limited])
  handlers.set('B', () => [busy])
  await run()
  const { providerDeadlines: _, ...legacy } = store.state
  writeFileSync(path, JSON.stringify(legacy))
  const restored = new Store(path, () => time.now)
  restored.edit(1, saved.id, models)
  assert.deepEqual(restored.state.deadlines, { [routeKey(routes[0])]: reset })
  restored.edit(2, group, models)
  restored.release(routes[0], reset)
  const again = new Store(path, () => time.now)
  assert.deepEqual(again.state.providerDeadlines, {})
  assert.deepEqual(again.state.deadlines, {})
})

test('a late local failure cannot recreate dropped state after deleting a group', async t => {
  const { store, saved, models, run, handlers } = await setup(t)
  const ready = barrier(), gate = barrier()
  handlers.set('A', async () => { ready.open(); await gate.wait; return [busy] })
  const running = run()
  await ready.wait
  store.edit(1, saved.id, models)
  gate.open()
  await running
  assert.deepEqual(store.state.failures, {})
  assert.deepEqual(store.state.deadlines, {})
})

test('six concurrent outages produce six records but advance only one cooldown step', async t => {
  const { run, handlers, store, time, saved, calls } = await setup(t)
  const ready = barrier()
  handlers.set('A', async () => {
    if (calls.length === 6) ready.open()
    await ready.wait
    return [busy]
  })
  await Promise.all(Array.from({ length: 6 }, () => run()))
  const key = routeKey(routes[0])
  assert.equal(store.state.failures[key], 1)
  assert.equal(store.state.pauses[key], undefined)
  assert.equal(store.state.deadlines[key], time.now + 60_000)
  assert.equal(store.state.stats[saved.id][key].errors, 6)
  assert.equal(calls.filter(p => p === 'B').length, 6)
  time.now += 60_000
  await run()
  assert.equal(store.state.failures[key], 2)
  assert.equal(store.state.deadlines[key], time.now + 300_000)
})

test('late errors cannot re-pause a recovered route or overwrite more recent health', async t => {
  const { run, store, handlers, calls, saved } = await setup(t)
  const gate = barrier(), ready = barrier()
  const key = routeKey(routes[0])
  handlers.set('A', async () => {
    if (calls.length === 1) { ready.open(); await gate.wait }
    return [missing]
  })
  const slow = run()
  await ready.wait
  await run()
  store.batchRelease([{ ...routes[0], expected: store.state.pauses[key].id }])
  gate.open()
  await slow
  assert.equal(store.state.pauses[key], undefined)
  assert.equal(store.state.failures[key], undefined)
  assert.deepEqual(calls, ['A', 'A', 'B', 'B'])
  assert.equal(store.state.stats[saved.id][key].errors, 2)
})

test('concurrency limits apply to dispatch and preview; full slots do not count as failures', async t => {
  const { run, store, handlers, saved, models, router, calls } = await setup(t)
  store.edit(1, { ...saved, routes: routes.slice(0, 2).map(r => ({ ...r, maxConcurrency: 1 })) }, models)
  const a = barrier(), b = barrier(), gate = barrier()
  handlers.set('A', async () => { a.open(); await gate.wait; return success })
  handlers.set('B', async () => { b.open(); await gate.wait; return success })
  const first = run()
  await a.wait
  try {
    assert.equal((await router.snapshot()).preview[saved.id]?.provider, 'B')
    const second = run()
    await b.wait
    assert.equal((await router.snapshot()).preview[saved.id], undefined)
    const [end] = await run()
    assert.ok(end.type === 'finish' && end.reason.kind === 'error' && end.reason.failure.code === 'ROUTER_BUSY')
    assert.deepEqual(store.state.events, [])
    assert.deepEqual(store.state.failures, {})
    gate.open()
    await second
  } finally { gate.open(); await first }
  assert.deepEqual(calls, ['A','B'])
  assert.equal((await router.snapshot()).preview[saved.id].provider, 'A')
})

test('group order changes persist without modifying the route plan or progress', async t => {
  const { store, models, saved, router, path } = await setup(t, 'round-robin')
  store.edit(1, { ...group, name: 'Other', routes: [{ ...routes[1], maxConcurrency: 2 }] }, models)
  const other = store.state.groups[1]
  store.state.cursors[saved.id] = 1
  const ids = [other.id, saved.id]
  for (const bad of [[saved.id], [saved.id, saved.id], [saved.id, 'unknown']])
    assert.throws(() => store.reorder(2, bad), InputError)
  assert.throws(() => store.reorder(1, ids), InputError)
  for (const n of [0, -1, 101, 1.5]) assert.throws(() => store.edit(2,
    { ...other, routes: [{ ...routes[1], maxConcurrency: n }] }, models), InputError)
  store.reorder(2, ids)
  assert.deepEqual((await router.listModels()).map(g => g.id), ids)
  const reloaded = new Store(path).state
  assert.equal(reloaded.groups[0].routes[0].maxConcurrency, 2)
  assert.equal(reloaded.cursors[saved.id], 1)
  assert.equal(reloaded.revision, 3)
})

test('an overlapping hard failure can still pause a temporarily cooling route', async t => {
  const { handlers, run, calls, store } = await setup(t)
  const gate = barrier(), ready = barrier()
  const key = routeKey(routes[0])
  handlers.set('A', async () => {
    if (calls.length === 1) { ready.open(); await gate.wait; return [missing] }
    return [busy]
  })
  const delayed = run()
  await ready.wait
  await run()
  assert.ok(store.state.deadlines[key])
  gate.open()
  await delayed
  assert.equal(store.state.pauses[key]?.reason, 'missing')
  assert.equal(store.state.failures[key], 1)
  assert.equal(store.state.deadlines[key], undefined)
})

test('manual release fences a slow error even when another request has since failed', async t => {
  const { handlers, time, calls, store, run } = await setup(t)
  const gate = barrier(), ready = barrier()
  const key = routeKey(routes[0])
  handlers.set('A', async () => {
    if (calls.length === 1) { ready.open(); await gate.wait; return [missing] }
    return [busy]
  })
  const delayed = run()
  await ready.wait
  await run()
  store.release(routes[0], store.state.deadlines[key])
  time.now += 1000
  await run()
  gate.open()
  await delayed
  assert.equal(store.state.pauses[key], undefined)
  assert.equal(store.state.failures[key], 1)
  assert.equal(store.state.deadlines[key], time.now + 60000)
  assert.deepEqual(calls, ['A','A','B','A','B','B'])
})

test('an empty agent attempt does not expose stray starts before handing off', async t => {
  const { handlers, ctx, options, calls } = await setup(t)
  handlers.set('A', () => [{ type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: ' ' }, stop])
  await expectSuccess(ctx.llm.stream({ ...options, sessionId: 'empty' as GenerateOptions['sessionId'],
    signal: new AbortController().signal, toolHistory: { tools: [], updates: [] } }))
  assert.deepEqual(calls, ['A','B'])
})

test('deleting a snapshot of calls preserves other groups, new rows and all scheduling state', async t => {
  const { store, saved, models, path, router, handlers, options, run } = await setup(t)
  const other = { ...group, name: 'Other' }
  store.edit(1, other, models)
  const otherId = store.state.groups[1].id
  handlers.set('A', () => [limited])
  handlers.set('B', () => [missing])
  await run()
  const [successRow, errorRow, limitRow] = store.state.events
  assert.equal(new Set(store.state.events.map(e => e.id)).size, 3)
  await expectSuccess(router.stream({ ...options, model: otherId }))
  const before = structuredClone(store.state)
  const expected = before.events.filter(e => e.groupId !== saved.id)
  assert.equal(expected.length, 1)
  assert.throws(() => store.deleteEvents(2, saved.id, [successRow.id, expected[0].id]), InputError)
  assert.throws(() => store.deleteEvents(2, saved.id, [limitRow.id, limitRow.id]), InputError)
  assert.throws(() => store.deleteEvents(2, saved.id, []), InputError)
  assert.throws(() => store.deleteEvents(1, saved.id, [errorRow.id]), InputError)
  assert.deepEqual(store.state, before)
  store.deleteEvents(2, saved.id, [errorRow.id])
  assert.deepEqual(store.state, { ...before, events: [...expected, successRow, limitRow] })
  store.deleteEvents(2, saved.id, [successRow.id, limitRow.id])
  assert.deepEqual(new Store(path).state, { ...before, events: expected })
})

test('a merged row gets a fresh id even at the same timestamp; stale deletion is atomic', async t => {
  const { store, saved, path, handlers, run } = await setup(t)
  handlers.set('A', () => [busy])
  await run()
  const ids = store.state.events.map(e => e.id)
  await run()
  const [newest] = store.state.events
  assert.equal(newest.count, 2)
  assert.notEqual(newest.id, ids[0])
  const before = structuredClone(store.state)
  assert.throws(() => store.deleteEvents(1, saved.id, ids), InputError)
  assert.deepEqual(store.state, before)
  assert.deepEqual(new Store(path).state, before)
  store.deleteEvents(1, saved.id, [newest.id])
  assert.deepEqual(store.state.events, before.events.slice(1))
  assert.deepEqual(store.state.stats, before.stats)
})

test('legacy records without IDs can be individually deleted after upgrade', async t => {
  const { store, saved, path } = await setup(t)
  const row = { ...routes[0], groupId: saved.id, kind: 'success', at: 1 }
  writeFileSync(path, JSON.stringify({ ...store.state, events: [row, row] }))
  const restored = new Store(path)
  const [a, b] = restored.state.events
  assert.ok(a.id && b.id && a.id !== b.id)
  restored.deleteEvents(1, saved.id, [a.id])
  assert.deepEqual(new Store(path).state.events, [b])
})
