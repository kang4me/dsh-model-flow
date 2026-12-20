import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Router } from '../src/router.js'
import { providerId, routeKey, type Group, type Rule } from '../src/shared.js'
import { InputError, Store } from '../src/store.js'

const routes = ['A', 'B', 'C'].map((provider, i) => ({ provider, model: 'flash', weight: [5, 3, 2][i], enabled: true }))
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const success: StreamChunk[] = [{ type: 'text-delta', index: 0, text: 'OK' }, stop]
const busy: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'busy' } } }

async function setup(t: TestContext, strategy: Group['strategy'] = 'priority') {
  const dir = mkdtempSync(join(tmpdir(), 'mf-stability-'))
  const path = join(dir, 'state.json')
  const store = new Store(path)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const calls: string[] = []
  const reads: string[] = []
  const upstream = { now: 1800000000000, offline: false, first: (): StreamChunk[] => success }
  class Adapter extends LlmAdapter {
    async listModels(provider: string) {
      reads.push(provider)
      if (provider === 'A' && upstream.offline) throw new Error('offline')
      const ids = provider === 'A' ? ['flash', 'pro', 'mini'] : ['flash']
      return ids.map(id => ({ provider, id, name: id }))
    }
    async *stream({ provider, model }: GenerateOptions) {
      calls.push(provider)
      yield* provider === 'A' && model === 'flash' ? upstream.first() : success
    }
  }
  ctx.llm.registerAdapter(['A', 'B', 'C'], new Adapter())
  const router = new Router(ctx.llm, store, () => upstream.now)
  ctx.llm.registerAdapter([providerId], router)
  const { models } = await router.snapshot()
  store.edit(0, { id: '', name: 'Chat', strategy, fallbackSeconds: 60, routes }, models)
  const id = store.state.groups[0].id
  const edit = (patch: Partial<Group>) => store.edit(store.state.revision, { ...store.state.groups[0], ...patch }, models)
  const preview = async () => (await router.snapshot()).preview[id]?.provider
  const prepare = () => ctx.llm.prepareCall({ provider: providerId, model: id })
  const run = async (prepared?: Awaited<ReturnType<typeof prepare>>, extra?: Partial<GenerateOptions>) => {
    const chunks = []
    for await (const chunk of (prepared ?? await prepare()).stream({ provider: providerId, model: id, messages: [], ...extra }))
      chunks.push(chunk)
    return chunks.at(-1)
  }
  return { store, path, models, calls, reads, upstream, router, edit, preview, prepare, run }
}

for (const strategy of ['round-robin', 'weighted-round-robin'] as const) {
  test(strategy + ': preview and metadata edits preserve progress; reordering resets it', async t => {
    const { store, calls, run, edit, preview } = await setup(t, strategy)
    await run()
    const { cursors, scores } = structuredClone(store.state)
    assert.equal(await preview(), 'B')
    assert.equal(await preview(), 'B')
    edit({ name: 'Renamed' })
    edit({ routes: routes.map(r => ({ ...r, reasoningEffort: 'low' })) })
    assert.deepEqual(store.state.cursors, cursors)
    assert.deepEqual(store.state.scores, scores)
    await run()
    assert.deepEqual(calls, ['A', 'B'])
    edit({ routes: [...routes].reverse() })
    assert.equal(await preview(), strategy === 'round-robin' ? 'C' : 'A')
    await run()
    assert.equal(calls[2], strategy === 'round-robin' ? 'C' : 'A')
  })
}

test('priority previews skip cooling and paused routes without making requests', async t => {
  const { store, upstream, calls, preview, run } = await setup(t)
  store.state.deadlines[routeKey(routes[0])] = upstream.now + 1000
  store.state.pauses[routeKey(routes[1])] = { id: 'paused', reason: 'quota' }
  assert.equal(await preview(), 'C')
  assert.deepEqual(calls, [])
  await run()
  upstream.now += 1000
  assert.equal(await preview(), 'A')
  await run()
  assert.deepEqual(calls, ['C', 'A'])
})

test('metadata edits after preparation and during a failed request keep failover intact', async t => {
  const { calls, upstream, prepare, run, edit } = await setup(t)
  const prepared = await prepare()
  edit({ name: 'Renamed' })
  upstream.first = () => {
    edit({ routes: routes.map(r => ({ ...r, reasoningEffort: 'low' })) })
    return [busy]
  }
  assert.deepEqual(await run(prepared), stop)
  assert.deepEqual(calls, ['A', 'B'])
})

test('a partial stream retry allows a rename but never redirects to changed targets', async t => {
  for (const changed of [false, true]) {
    const { calls, upstream, run, edit } = await setup(t)
    const turn = { signal: new AbortController().signal, sessionId: 'session' as GenerateOptions['sessionId'],
      toolHistory: { tools: [], updates: [] } }
    upstream.first = () => [{ type: 'block-start', index: 0, blockType: 'text' }, success[0], busy]
    const first = await run(undefined, turn)
    assert.ok(first?.type === 'finish' && first.reason.kind === 'error' && first.reason.failure.code === 'ROUTER_FAILOVER')
    edit(changed ? { routes: [routes[2]] } : { name: 'Renamed' })
    const end = await run(undefined, turn)
    if (changed) assert.ok(end?.type === 'finish' && end.reason.kind === 'error' && end.reason.failure.code === 'ROUTER_CHANGED')
    else assert.deepEqual(end, stop)
    assert.deepEqual(calls, changed ? ['A'] : ['A', 'B'])
  }
})

test('only failed catalogs are retried after 60 seconds; concurrent refreshes coalesce', async t => {
  const { upstream, reads, router, preview } = await setup(t)
  upstream.offline = true
  assert.deepEqual((await router.snapshot(true)).unavailable, ['A'])
  reads.length = 0
  upstream.offline = false
  upstream.now += 59999
  assert.equal(await preview(), 'B')
  assert.deepEqual(reads, [])
  upstream.now++
  assert.deepEqual(await Promise.all([preview(), preview()]), ['A', 'A'])
  upstream.now += 60000
  assert.deepEqual((await router.snapshot()).unavailable, [])
  assert.deepEqual(reads, ['A'])
})

test('catalog retries run without opening the panel and stop on recovery or invalidation', async t => {
  const { upstream, reads, calls, router } = await setup(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  upstream.offline = true
  await router.snapshot(true)
  reads.length = 0
  upstream.offline = false
  t.mock.timers.tick(60_000)
  assert.deepEqual(reads, ['A'])
  assert.deepEqual((await router.snapshot()).unavailable, [])
  t.mock.timers.tick(60_000)
  assert.deepEqual(reads, ['A'])
  upstream.offline = true
  await router.snapshot(true)
  reads.length = 0
  router.invalidate()
  t.mock.timers.tick(60_000)
  assert.deepEqual(reads, [])
  assert.deepEqual(calls, [])
})

const pro = { ...routes[0], model: 'pro' }
const mini = { ...routes[0], model: 'mini' }

async function account(t: TestContext, rule: Pick<Rule, 'scope' | 'action' | 'seconds'>) {
  const fixture = await setup(t)
  const { edit, store, models, upstream } = fixture
  edit({ routes: [routes[0], pro, routes[1]] })
  store.edit(store.state.revision, { ...store.state.groups[0], id: '', name: 'Other', routes: [mini, routes[2]] }, models)
  store.saveSettings(store.state.revision, { ...store.state.settings, rules: [{ provider: 'A', keyword: 'busy', ...rule }] })
  upstream.first = () => [busy]
  return fixture
}

for (const scope of ['model', 'provider'] as const) {
  test('skip once applies only to the current request and ' + scope + ' scope', async t => {
    const { run, calls, store, router } = await account(t, { scope, action: 'skip' })
    const [main, other] = store.state.groups
    for (let i = 0; i < 2; i++) {
      assert.deepEqual(await run(), stop)
      assert.deepEqual(calls.slice(-2), ['A', scope === 'provider' ? 'B' : 'A'])
    }
    const snapshot = await router.snapshot()
    assert.equal(snapshot.preview[main.id].model, 'flash')
    assert.equal(snapshot.preview[other.id].model, 'mini')
    assert.equal(snapshot.events[1].skipOnce, true)
    assert.equal(snapshot.stats[main.id][routeKey(routes[0])].calls, 2)
    assert.deepEqual(store.state.failures, {})
    assert.deepEqual(store.state.deadlines, {})
    assert.deepEqual(store.state.pauses, {})
  })
}

test('the default model scope leaves the next model on the same provider eligible', async t => {
  const { run, calls, store, router } = await account(t, { action: 'pause' })
  assert.deepEqual(await run(), stop)
  assert.deepEqual(calls, ['A', 'A'])
  assert.equal(store.state.events[0].model, 'pro')
  assert.deepEqual(Object.keys(store.state.pauses), [routeKey(routes[0])])
  assert.equal((await router.snapshot()).preview[store.state.groups[1].id].model, 'mini')
})

for (const action of ['pause', 'cooldown'] as const) {
  test('provider ' + action + ' skips same-account routes across groups without counting them', async t => {
    const { run, calls, store, router, upstream } = await account(t, { scope: 'provider', action, seconds: 90 })
    const [main, other] = store.state.groups
    assert.deepEqual(await run(), stop)
    assert.deepEqual(calls, ['A', 'B'])
    const snapshot = await router.snapshot()
    assert.equal(snapshot.preview[main.id].provider, 'B')
    assert.equal(snapshot.preview[other.id].provider, 'C')
    assert.equal(snapshot.events[1].providerScope, true)
    assert.deepEqual(store.state.failures, { [routeKey(routes[0])]: 1 })
    assert.equal(snapshot.stats[main.id][routeKey(pro)], undefined)
    assert.equal(snapshot.stats[other.id], undefined)
    for (const route of [routes[0], pro, mini]) {
      const status = snapshot.status[routeKey(route)]
      if (action === 'pause') assert.ok(status.pause)
      else assert.equal(status.until, upstream.now + 90000)
    }
    if (action === 'cooldown') {
      upstream.now += 90000
      assert.equal((await router.snapshot()).preview[other.id].model, 'mini')
    }
  })
}

test('batch release rejects a stale second ID atomically and persists only selected releases', async t => {
  const { run, calls, store, path } = await account(t, { scope: 'provider', action: 'pause' })
  await run()
  const before = new Store(path).state
  const selected = [routes[0], mini].map(({ provider, model }) =>
    ({ provider, model, expected: before.pauses[routeKey({ provider, model })].id }))
  assert.throws(() => store.batchRelease([selected[0], { ...selected[1], expected: 'expired' }]), InputError)
  assert.deepEqual(store.state.pauses, before.pauses)
  assert.deepEqual(store.state.failures, before.failures)
  assert.deepEqual(new Store(path).state, before)
  store.batchRelease(selected)
  const after = new Store(path).state
  assert.deepEqual(after.pauses, { [routeKey(pro)]: before.pauses[routeKey(pro)] })
  assert.deepEqual(after.failures, {})
  assert.deepEqual(after.stats, before.stats)
  assert.deepEqual(calls, ['A', 'B'])
})
