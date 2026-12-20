import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, ReasoningEffortId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Router } from '../src/router.js'
import { providerId, routeKey, type Group } from '../src/shared.js'
import { InputError, Store } from '../src/store.js'

const route = (provider: string) => ({ provider, model: 'flash', enabled: true })
const group: Group = { id: '', name: 'Chat', strategy: 'priority', fallbackSeconds: 60,
  routes: [{ ...route('A'), reasoningEffort: 'a-deep' }, route('B')] }

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mf-effort-'))
  const path = join(dir, 'state.json')
  const store = new Store(path)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true, maxRetries: 5 }) })
  const calls: [string, string | undefined][] = []
  const supported: Record<string, string[]> = { A: ['medium', 'a-deep'], B: ['low', 'medium'] }
  class Upstream extends LlmAdapter {
    async listModels(provider: string) {
      if (provider === 'offline') throw new Error('catalog offline')
      return [{ provider, id: 'flash', name: 'Flash' }]
    }
    async resolveModel(provider: string, id: string) {
      if (provider === 'broken') throw new Error('metadata unavailable')
      const efforts = supported[provider]?.map(name => ({ id: ReasoningEffortId(name), name }))
      return { provider, id, name: 'Flash', reasoning: efforts ? { efforts } : undefined }
    }
    async *stream({ provider, reasoningEffort }: GenerateOptions): AsyncGenerator<StreamChunk> {
      calls.push([provider, reasoningEffort])
      if (provider === 'A') yield { type: 'finish', reason: { kind: 'error', failure: { code: 'SERVER', message: 'busy' } } }
      else {
        yield { type: 'text-delta', index: 0, text: 'OK' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
  }
  ctx.llm.registerAdapter(['A', 'B', 'plain', 'broken', 'offline'], new Upstream())
  const router = new Router(ctx.llm, store)
  ctx.llm.registerAdapter([providerId], router)
  const { models } = await router.snapshot()
  store.edit(0, group, models)
  const saved = store.state.groups[0]
  const run = async (effort?: string) => {
    const chunks = []
    for await (const chunk of ctx.llm.stream({ provider: providerId, model: saved.id, messages: [],
      reasoningEffort: effort ? ReasoningEffortId(effort) : undefined })) chunks.push(chunk)
    assert.deepEqual(chunks, [{ type: 'text-delta', index: 0, text: 'OK' }, { type: 'finish', reason: { kind: 'stop' } }])
  }
  return { run, router, store, saved, models, path, calls, supported }
}

test('capabilities are exact per provider; bad metadata never hides other candidates', async t => {
  const { router, calls } = await setup(t)
  const result = await router.efforts(['A', 'B', 'plain', 'broken', 'offline'].map(route))
  assert.deepEqual(result[routeKey(route('A'))].map(e => e.id), ['medium', 'a-deep'])
  assert.deepEqual(result[routeKey(route('B'))].map(e => e.id), ['low', 'medium'])
  for (const p of ['plain', 'broken', 'offline']) assert.deepEqual(result[routeKey(route(p))] ?? [], [])
  assert.deepEqual(calls, [])
})

test('pausing and resuming a candidate keeps session choices valid', async t => {
  const { router, store, saved } = await setup(t)
  const levels = async () => (await router.resolveModel(providerId, saved.id)).reasoning?.efforts.map(e => e.id)
  store.state.pauses[routeKey(route('B'))] = { reason: 'quota', id: 'paused' }
  assert.deepEqual(await levels(), ['medium'])
  store.release(route('B'), 'paused')
  assert.deepEqual(await levels(), ['medium'])
})

test('a candidate override never leaks to the next provider on failover', async t => {
  const { run, calls, path, store, models } = await setup(t)
  await run('medium')
  assert.deepEqual(calls, [['A', 'a-deep'], ['B', 'medium']])
  const saved = new Store(path).state.groups[0]
  assert.equal(saved.routes[0].reasoningEffort, 'a-deep')
  assert.deepEqual(store.state.events[1].trace?.map(s => s.reasoningEffort), ['a-deep', 'medium'])
  assert.equal(store.state.stats[saved.id][routeKey(route('B'))].lastSuccessEffort, 'medium')
  store.importConfig(1, { version: 1, groups: [{ ...saved, name: 'Copy' }], settings: store.state.settings }, models)
  assert.deepEqual(store.state.groups[1].routes, saved.routes)
})

test('a retired effort falls back to the supported session level or adapter default', async t => {
  const { run, calls, supported } = await setup(t)
  supported.A = ['medium']
  await run('medium')
  assert.deepEqual(calls, [['A', 'medium'], ['B', 'medium']])
  const plain = await setup(t)
  delete plain.supported.A
  await plain.run()
  assert.deepEqual(plain.calls, [['A', undefined], ['B', undefined]])
})

test('settings and one group cooldown commit together, without resetting rotation', async t => {
  const { store, models, saved, path } = await setup(t)
  store.edit(1, { ...group, name: 'Other', strategy: 'round-robin' }, models)
  const other = store.state.groups[1]
  store.state.cursors[other.id] = 1
  const settings = { ...store.state.settings, firstTokenSeconds: 15 }
  const cooldown = { id: other.id, fallbackSeconds: 10, cooldownSteps: [10, 20, 30, 40, 50] }
  store.saveSettings(2, settings, cooldown)
  const committed = new Store(path).state
  assert.equal(committed.revision, 3)
  assert.deepEqual(committed.settings, settings)
  assert.deepEqual(committed.groups, [saved, { ...other, ...cooldown }])
  assert.equal(committed.cursors[other.id], 1)
  const invalid = { ...settings, firstTokenSeconds: 20 }
  assert.throws(() => store.saveSettings(2, invalid, cooldown), InputError)
  assert.throws(() => store.saveSettings(3, invalid, { ...cooldown, id: 'gone' }), InputError)
  assert.throws(() => store.saveSettings(3, invalid, { ...cooldown, cooldownSteps: [0] }), InputError)
  assert.deepEqual(store.state, committed)
  assert.deepEqual(new Store(path).state, committed)
})
