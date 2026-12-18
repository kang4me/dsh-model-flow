import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type StreamChunk, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { Router } from '../src/router.js'
import { Store, InputError } from '../src/store.js'
import { type Group, providerId, routeKey } from '../src/shared.js'

const model = 'deepseek-v4.1-flash-1214'
const routes = ['A', 'B', 'C'].map(provider => ({ provider, model, enabled: true }))
const group: Group = { id: '', name: 'Flash', strategy: 'priority', routes, fallbackSeconds: 60 }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const limited: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: {
  code: 'RATE_LIMIT', status: 429, message: '429: {"code":"loomy_quota","reset_at":1797474644229}',
} } }
const reset = 1797474644229

async function setup(t: TestContext, strategy: Group['strategy'] = 'priority') {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mr-test-'))
  const path = join(dir, 'state.json')
  const store = new Store(path)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
  const calls: string[] = []
  const time = { now: reset - 12345 }
  const handlers = new Map<string, () => Promise<StreamChunk[]> | StreamChunk[]>()
  class Upstream extends LlmAdapter {
    async listModels(provider: string) {
      if (provider === 'broken') throw new Error('offline')
      return [{ provider, id: model, name: 'Flash' }]
    }
    async *stream(options: GenerateOptions) {
      calls.push(options.provider)
      assert.equal(options.model, model)
      yield* await (handlers.get(options.provider)?.() ?? [stop])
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
  return { calls, time, handlers, router, run, store, saved, path, ctx, options, models }
}

test('real Harness registry: catalog isolation, per-platform 429, precise failback and disk reload', async t => {
  const { calls, run, time, handlers, router, path, ctx, saved } = await setup(t)
  assert.equal((await router.snapshot()).models.length, 3)
  assert.deepEqual((await router.snapshot()).unavailable, ['broken'])
  assert.equal((await ctx.llm.listModels(providerId))[0].id, saved.id)
  assert.equal(ctx.llm.providerRetryPolicy(providerId).mode, 'normal')
  handlers.set('A', () => [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }, limited])
  assert.deepEqual(await run(), [stop])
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

test('round robin skips a busy route and resumes it in turn', async t => {
  const { run, calls, handlers, time } = await setup(t, 'round-robin')
  handlers.set('B', () => [limited])
  for (let i = 0; i < 4; i++) await run()
  assert.deepEqual(calls, ['A', 'B', 'C', 'A', 'C'])
  time.now = reset
  handlers.clear()
  await run()
  await run()
  assert.deepEqual(calls.slice(-2), ['A', 'B'])
})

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
    release = () => done([stop])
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

for (const policy of ['priority', 'round-robin'] as const) {
  test(policy + ': gateway 404 then server failure continue to C, not a second user request', async t => {
    const { run, calls, handlers, store, time, router } = await setup(t, policy)
    handlers.set('A', () => [{ type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } }, missing])
    handlers.set('B', () => { throw new Error('gateway failed') })
    assert.deepEqual(await run(), [stop])
    assert.deepEqual(calls, ['A', 'B', 'C'])
    const { events } = store.state
    assert.equal(events[2].kind, 'error')
    assert.match(events[2].code!, /404.*MODEL_NOT_FOUND/)
    assert.equal(events[2].next?.provider, 'B')
    assert.equal(events[1].next?.provider, 'C')
    assert.equal((await router.snapshot()).status[routeKey(routes[0])].until, time.now + 60000)
    await run()
    assert.equal(calls.join(''), 'ABCC')
    handlers.clear()
    time.now += 60000
    await run()
    assert.equal(calls.join(''), 'ABCCA')
  })
}

test('auxiliary calls do not leak partial blocks before switching', async t => {
  const { run, calls, handlers } = await setup(t)
  const start: StreamChunk = { type: 'block-start', index: 0, blockType: 'tool-call' }
  handlers.set('A', () => [start, limited])
  handlers.set('B', () => [start]) // missing finish
  assert.deepEqual(await run(), [stop])
  assert.deepEqual(calls, ['A', 'B', 'C'])
})

test('auth errors fail over but caller cancellation stops the chain immediately', async t => {
  const { run, calls, handlers, store } = await setup(t)
  const denied: StreamChunk = { type: 'finish', reason: { kind: 'error',
    failure: { code: 'AUTH', status: 401, message: 'not available' } } }
  handlers.set('A', () => [denied])
  assert.deepEqual(await run(), [stop])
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
  await run()
  assert.deepEqual(calls, ['A','B','C'])
})

test('agent stream switches at a new attempt, even if previous cooldown expires during retry', async t => {
  const { calls, ctx, handlers, options, router, time } = await setup(t, 'round-robin')
  const signal = new AbortController().signal
  const input: GenerateOptions = { ...options, sessionId: 'test' as GenerateOptions['sessionId'], signal,
    toolHistory: { tools: [], updates: [] } }
  const first: StreamChunk = { type: 'block-start', index: 0, blockType: 'text' }
  handlers.set('A', () => [first, { type: 'text-delta', index: 0, text: 'incomplete' }, missing])
  handlers.set('B', () => [first, limited])
  handlers.set('C', () => [first, missing])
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
  assert.deepEqual(await run(new AbortController().signal), [stop])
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
  store.persist({ ...store.state, groups: [old] })
  const loaded = new Store(path).state.groups[0]
  assert.equal('enabled' in loaded, false)
  assert.equal(loaded.routes[0].enabled, false)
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
