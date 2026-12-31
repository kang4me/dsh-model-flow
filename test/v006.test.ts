import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { Router } from '../src/router.js'
import { Store } from '../src/store.js'
import { defaultSteps, providerId, routeKey, stepsFor, type Candidate, type Group,
  type ProbeGuard, type ProbeResult, type ProbeScope, type Route } from '../src/shared.js'
import { ProbeEpoch, copyGroupDraft, newGroupDraft, readyStatusText, runBatchProbes, runSingleProbe } from '../src/panelState.js'

const model = 'model-flow-test'
const routeA: Candidate = { provider: 'A', model, enabled: true }
const routeB: Candidate = { provider: 'B', model, enabled: true }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const success: StreamChunk[] = [{ type: 'text-delta', index: 0, text: 'OK' }, stop]
const busy: StreamChunk = { type: 'finish', reason: { kind: 'error', failure: {
  code: 'SERVER', status: 503, message: '503: service temporarily unavailable',
} } }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

async function harness(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mf-006-'))
  const path = join(dir, 'state.json')
  const time = { now: 1_800_000_000_000 }
  const store = new Store(path, () => time.now)
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
  const calls: string[] = []
  const handlers = new Map<string, () => StreamChunk[]>()
  class Upstream extends LlmAdapter {
    async listModels(provider: string) { return [{ provider, id: model, name: 'Flash' }] }
    async *stream(options: GenerateOptions) {
      calls.push(options.provider)
      yield* (handlers.get(options.provider)?.() ?? success)
    }
  }
  ctx.llm.registerAdapter(['A', 'B'], new Upstream())
  const router = new Router(ctx.llm, store, () => time.now)
  ctx.llm.registerAdapter([providerId], router)
  const { models } = await router.snapshot()
  const run = async (groupId: string) => {
    const out: StreamChunk[] = []
    for await (const chunk of ctx.llm.stream({ provider: providerId, model: groupId, messages: [] } as GenerateOptions)) out.push(chunk)
    return out
  }
  return { store, router, handlers, calls, time, models, run }
}

test('v0.0.6: 新建组草稿只含默认冷却，复制组保留冷却且不共享数组引用', () => {
  const oldGroup: Group = {
    id: 'g-old', name: '原组', strategy: 'priority', fallbackSeconds: 1,
    cooldownSteps: [1, 1, 1, 1, 1], repeatLastCooldown: true, routes: [routeA],
  }
  const draft = newGroupDraft()
  assert.equal('cooldownSteps' in draft, false)
  assert.equal('repeatLastCooldown' in draft, false)
  assert.equal(draft.fallbackSeconds, defaultSteps[0])
  assert.deepEqual(stepsFor(draft), defaultSteps)
  assert.deepEqual(draft.routes, [])

  const copy = copyGroupDraft(oldGroup, [oldGroup])
  assert.equal(copy.id, '')
  assert.equal(copy.name, '原组 副本')
  assert.deepEqual(copy.cooldownSteps, [1, 1, 1, 1, 1])
  assert.equal(copy.repeatLastCooldown, true)
  copy.cooldownSteps![0] = 99
  copy.routes[0].weight = 7
  assert.equal(oldGroup.cooldownSteps![0], 1)
  assert.equal(oldGroup.routes[0].weight, undefined)
  assert.equal(copyGroupDraft(oldGroup, [oldGroup, copy]).name, '原组 副本 2')
})

test('v0.0.6 复现: 原组五档 1 秒且重复末档时，新建组连续失败 6 次仍自动暂停', async t => {
  const { store, handlers, calls, time, models, run } = await harness(t)
  store.edit(0, { ...newGroupDraft(), name: '原组', routes: [routeA] }, models)
  const first = store.state.groups[0]
  store.saveSettings(1, store.state.settings, {
    id: first.id, fallbackSeconds: 1, cooldownSteps: [1, 1, 1, 1, 1], repeatLastCooldown: true,
  })

  // Mirrors Panel startNew(): replace the whole draft rather than merging over the old group.
  const draft = { ...newGroupDraft(), name: '新组', routes: [routeB] }
  store.edit(2, draft, models)
  const second = store.state.groups[1]
  assert.equal(second.cooldownSteps, undefined)
  assert.equal(second.repeatLastCooldown, undefined)
  assert.deepEqual(stepsFor(second), defaultSteps)
  assert.deepEqual(store.state.groups[0].cooldownSteps, [1, 1, 1, 1, 1])

  handlers.set('B', () => [busy])
  const key = routeKey(routeB)
  for (const seconds of defaultSteps) {
    const before = time.now
    await run(second.id)
    assert.equal(store.state.deadlines[key], before + seconds * 1000)
    assert.equal(store.state.pauses[key], undefined)
    time.now = store.state.deadlines[key]
  }
  await run(second.id)
  assert.equal(store.state.failures[key], 6)
  assert.equal(store.state.pauses[key]?.reason, 'exhausted')
  assert.equal(store.state.deadlines[key], undefined)
  time.now += 60_000
  await run(second.id)
  assert.equal(calls.filter(p => p === 'B').length, 6)
})

test('v0.0.6: 并发上限下冷却结束同时显示待验证、并发数与连续失败次数', () => {
  const expired = 1_800_000_000_000
  const status = { active: 0, until: expired - 1000, failures: 4 }
  assert.deepEqual(readyStatusText(status, true, 2), {
    tone: 'warn', text: '待验证 · 下一位 · 0/2', detail: '连续失败 4 次',
  })
  assert.deepEqual(readyStatusText(status, false, 2), {
    tone: 'warn', text: '待验证 · 0/2', detail: '连续失败 4 次',
  })
  assert.deepEqual(readyStatusText({ ...status, active: 1, failures: 0 }, false, 2), {
    tone: 'warn', text: '待验证 · 1/2',
  })
  assert.deepEqual(readyStatusText({ active: 1, until: expired - 1000, failures: 2 }, true, 2), {
    tone: 'warn', text: '待验证 · 下一位 · 1/2', detail: '连续失败 2 次',
  })
  assert.deepEqual(readyStatusText({ active: 0, failures: 2 }, true, 2), { tone: 'ok', text: '下一位 · 0/2' })
  assert.deepEqual(readyStatusText(status, true), { tone: 'warn', text: '待验证 · 下一位', detail: '连续失败 4 次' })
  assert.deepEqual(readyStatusText({ active: 3, failures: 2 }, true), { tone: 'active', text: '使用中 × 3 · 下一位' })
})

test('v0.0.6: 单项失败与批量成功互不残留，切组和迟到响应不覆盖当前提示', async () => {
  const epoch = new ProbeEpoch()
  let banner: { key: string; text?: string; ok?: boolean } | undefined
  const currentBanner = () => banner
  let rows: Record<string, { text: string; ok?: boolean }> = {}
  const key = routeKey(routeA)
  const slow = deferred<ProbeResult>()
  let calls = 0
  const probe = () => ++calls === 1 ? slow.promise : Promise.resolve({ ok: true, durationMs: 5, message: '测试成功' })

  // Single failure is still in flight when batch test starts.
  const pending = runSingleProbe(epoch, epoch.next(), routeA, { scope: '单项', enabled: true, revision: 1 }, probe, b => { banner = b })
  epoch.invalidate()
  banner = undefined // Panel clears stale single-probe banner when batch starts.
  slow.resolve({ ok: false, durationMs: 12, message: '模型限流' })
  await pending
  assert.equal(banner, undefined)

  // Batch fails first; closing batch and running a successful single probe shows only the new success.
  const batchEpoch = new ProbeEpoch()
  await runBatchProbes([{ route: routeA, scope: '可用' }], batchEpoch, batchEpoch.next(), 1,
    async () => ({ ok: false, durationMs: 9, message: '测试失败' }),
    (k, row) => { rows[k] = row }, () => { rows = {} })
  assert.equal(rows[key].ok, false)
  rows = {} // Fresh TestAll mount starts with empty rows.
  await runSingleProbe(epoch, epoch.next(), routeA, { scope: '单项', enabled: true, revision: 1 }, probe, b => { banner = b })
  assert.deepEqual(banner, { key, ok: true, text: '测试成功 · 5 ms' })

  // Switching groups invalidates a pending single probe so it cannot appear in another group.
  const late = deferred<ProbeResult>()
  const switchPending = runSingleProbe(epoch, epoch.next(), routeA, { scope: '单项', enabled: true, revision: 1 },
    () => late.promise, b => { banner = b })
  banner = undefined
  epoch.invalidate()
  late.resolve({ ok: false, durationMs: 3, message: '迟到的失败' })
  await switchPending
  assert.equal(banner, undefined)

  // A newer probe on the same route wins even if an older one rejects later.
  const older = deferred<ProbeResult>()
  const oldRun = runSingleProbe(epoch, epoch.next(), routeA, { scope: '单项', enabled: true, revision: 1 },
    () => older.promise, b => { banner = b })
  await runSingleProbe(epoch, epoch.next(), routeA, { scope: '单项', enabled: true, revision: 1 }, probe, b => { banner = b })
  older.reject(new Error('旧请求异常'))
  await oldRun
  assert.equal(currentBanner()?.ok, true)
})

test('v0.0.6: 批量测试取消/关闭后忽略在途结果并停止派发后续候选', async () => {
  const epoch = new ProbeEpoch()
  const token = epoch.next()
  const gates = new Map<string, ReturnType<typeof deferred<ProbeResult>>>()
  const started: string[] = []
  const updates: string[] = []
  const routes: Candidate[] = ['A', 'B', 'C', 'D'].map(provider => ({ provider, model, enabled: true }))
  const probe = (route: Route, _guard: ProbeGuard) => {
    started.push(route.provider)
    const gate = deferred<ProbeResult>()
    gates.set(route.provider, gate)
    return gate.promise
  }
  const done = runBatchProbes(routes.map(route => ({ route, scope: '可用' as ProbeScope })), epoch, token, 1, probe,
    key => { updates.push(key) }, () => {}, 2)
  await Promise.resolve()
  assert.deepEqual(started, ['A', 'B'])
  epoch.invalidate() // Component unmount / close cleanup.
  const countAtClose = updates.length
  gates.get('A')!.resolve({ ok: true, durationMs: 1, message: '测试成功' })
  gates.get('B')!.resolve({ ok: false, durationMs: 1, message: '失败' })
  await done
  assert.deepEqual(started, ['A', 'B'])
  assert.equal(updates.length, countAtClose)
})

test('v0.0.6: 批量测试限制并发为 2，并在重跑时清空旧失败结果', async () => {
  const routes: Candidate[] = ['A', 'B', 'C', 'D'].map(provider => ({ provider, model, enabled: true }))
  const epoch = new ProbeEpoch()
  let active = 0
  let maxActive = 0
  let rows: Record<string, { text: string; ok?: boolean }> = { ['stale']: { text: '测试失败', ok: false } }
  const failFirst = async (route: Route): Promise<ProbeResult> => {
    active++
    maxActive = Math.max(maxActive, active)
    await new Promise(resolve => setTimeout(resolve, 10))
    active--
    return { ok: false, durationMs: 10, message: route.provider + ' 失败' }
  }
  await runBatchProbes(routes.map(route => ({ route, scope: '可用' as ProbeScope })), epoch, epoch.next(), 7, failFirst,
    (key, row) => { rows[key] = row }, () => { rows = {} })
  assert.equal(maxActive, 2)
  assert.equal(Object.keys(rows).length, 4)

  // Second run resets rows before dispatch and overwrites with fresh success.
  const token = epoch.next()
  await runBatchProbes(routes.map(route => ({ route, scope: '可用' as ProbeScope })), epoch, token, 8,
    async route => ({ ok: true, durationMs: 2, message: route.provider + ' OK' }),
    (key, row) => { rows[key] = row }, () => { rows = {} })
  assert.equal(Object.keys(rows).length, 4)
  assert.equal(Object.values(rows).every(r => r.ok === true), true)
})
