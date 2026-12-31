import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { apply, inject, name } from '../src/index.js'
import { endpoint, providerId } from '../src/shared.js'

const model = 'model-flow-finish-test'
const block: StreamChunk = { type: 'block-start', index: 0, blockType: 'text' }
const stop: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }

function finishError(code: string, status: number, message: string): StreamChunk {
  return { type: 'finish', reason: { kind: 'error', failure: { code, status, message } } }
}

type ApiRoute = { path: string; fetch(request: Request): Promise<Response> }
type Action = { kind: string } | undefined

async function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-mf-finish-'))
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const routes: ApiRoute[] = []
  ctx.provide('profileContext', { dir })
  ctx.provide('connection', {
    fetch: {
      register(route: ApiRoute) {
        routes.push(route)
        return async () => {}
      },
    },
  })
  t.after(async () => { await ctx.fiber.dispose(); rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })

  const calls: string[] = []
  const handlers = new Map<string, () => StreamChunk[]>()
  class Upstream extends LlmAdapter {
    async listModels(provider: string) { return [{ provider, id: model, name: 'Flash' }] }
    async *stream(options: GenerateOptions) {
      calls.push(options.provider)
      yield* (handlers.get(options.provider)?.() ?? [{ type: 'text-delta', index: 0, text: 'OK' }, stop])
    }
  }
  ctx.llm.registerAdapter(['A', 'B', 'C'], new Upstream())
  await ctx.plugin({ name, inject, apply: c => apply(c as unknown as Parameters<typeof apply>[0]) })
  for (let i = 0; i < 50 && !routes.length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(routes.length, 1)
  assert.equal(routes[0].path, endpoint)

  const api = async (body: object) => routes[0].fetch(new Request('http://localhost' + endpoint, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  }))
  const created = await api({
    action: 'save', revision: 0,
    group: {
      id: '', name: '续切组', strategy: 'priority', fallbackSeconds: 60,
      routes: ['A', 'B', 'C'].map(provider => ({ provider, model, enabled: true })),
    },
  })
  assert.equal(created.status, 200)
  const groupId = (await created.json()).groups[0].id as string

  // Mirrors Cordis dispatch.waterfall('agent/request-finish', payload, next) in dsh-agent-loop.
  const finishWaterfall = (payload: {
    config: { provider: string; model?: string }
    reason: { kind: string; failure?: { code: string; message: string } }
    signal: AbortSignal
  }, next: () => Promise<Action | string> = () => Promise.resolve(undefined)): Promise<Action | string> => {
    const waterfall = (ctx as unknown as {
      waterfall(name: string, payload: unknown, next: () => Promise<unknown>): Promise<Action | string>
    }).waterfall.bind(ctx)
    return waterfall('agent/request-finish', payload, next)
  }

  const turnRequest = (groupId: string, signal: AbortSignal): GenerateOptions => ({
    provider: providerId, model: groupId, messages: [],
    sessionId: 'session-finish-test' as GenerateOptions['sessionId'],
    toolHistory: { tools: [], updates: [] } as unknown as GenerateOptions['toolHistory'],
    signal,
  })
  return { ctx, handlers, calls, api, groupId, finishWaterfall, turnRequest }
}

test('agent/request-finish waterfall drives partial-stream handoff A -> B -> C on the same turn signal', async t => {
  const { ctx, handlers, calls, groupId, finishWaterfall, turnRequest } = await setup(t)
  // A streams some text and then breaks; B fails before first token; C succeeds.
  handlers.set('A', () => [block, { type: 'text-delta', index: 0, text: 'A 的半截输出' },
    finishError('SERVER', 503, '503 upstream connection reset')])
  handlers.set('B', () => [finishError('INVALID_REQUEST', 404, '404 model_not_found')])
  handlers.set('C', () => [block, { type: 'text-delta', index: 0, text: 'C 完整回复' }, stop])

  const signal = new AbortController().signal
  const request = turnRequest(groupId, signal)
  const partialTexts: string[] = []
  let completedText = ''
  let sawRetry = false

  for (let round = 0; round < 4; round++) {
    const prepared = await ctx.llm.prepareCall({ provider: providerId, model: groupId }, signal)
    const chunks: StreamChunk[] = []
    for await (const chunk of prepared.stream(request)) chunks.push(chunk)
    const last = chunks.at(-1)
    assert.ok(last?.type === 'finish')
    const action = await finishWaterfall({
      config: { provider: providerId, model: groupId }, reason: last.reason, signal,
    })
    if (action && typeof action === 'object' && action.kind === 'retry') {
      sawRetry = true
      assert.ok(last.reason.kind === 'error' && last.reason.failure.code === 'ROUTER_FAILOVER')
      partialTexts.push(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''))
      continue
    }
    assert.equal(action, undefined)
    assert.equal(last.reason.kind, 'stop')
    completedText = chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
    break
  }

  assert.equal(sawRetry, true)
  assert.deepEqual(partialTexts, ['A 的半截输出'])
  assert.equal(completedText, 'C 完整回复')
  // A is never retried; B's 404 is skipped inside the retried attempt without a second hook round.
  assert.deepEqual(calls, ['A', 'B', 'C'])
})

test('agent/request-finish passes through successes, other providers and aborted turn signals', async t => {
  const { ctx, handlers, groupId, finishWaterfall, turnRequest } = await setup(t)
  handlers.set('A', () => [block, { type: 'text-delta', index: 0, text: '部分' },
    finishError('SERVER', 503, '503 boom')])

  // Produce a genuine pending partial-stream handoff, then cancel the turn before the loop asks.
  const controller = new AbortController()
  const signal = controller.signal
  const request = turnRequest(groupId, signal)
  const prepared = await ctx.llm.prepareCall({ provider: providerId, model: groupId }, signal)
  const first: StreamChunk[] = []
  for await (const chunk of prepared.stream(request)) first.push(chunk)
  const lastFirst = first.at(-1)
  assert.ok(lastFirst?.type === 'finish' && lastFirst.reason.kind === 'error' &&
    lastFirst.reason.failure.code === 'ROUTER_FAILOVER')

  const nextSentinel = () => Promise.resolve('NEXT')
  controller.abort()
  const afterAbort = await finishWaterfall({
    config: { provider: providerId, model: groupId },
    reason: { kind: 'error', failure: { code: 'ROUTER_FAILOVER', message: 'failover' } },
    signal,
  }, nextSentinel)
  assert.equal(afterAbort, 'NEXT')

  assert.equal(await finishWaterfall({
    config: { provider: providerId, model: groupId }, reason: { kind: 'stop' }, signal: new AbortController().signal,
  }, nextSentinel), 'NEXT')
  assert.equal(await finishWaterfall({
    config: { provider: 'some-other-adapter', model: groupId },
    reason: { kind: 'error', failure: { code: 'ROUTER_FAILOVER', message: 'foreign' } },
    signal: new AbortController().signal,
  }, nextSentinel), 'NEXT')
  assert.equal(await finishWaterfall({
    config: { provider: providerId, model: groupId },
    reason: { kind: 'error', failure: { code: 'ROUTER_COOLDOWN', message: 'no pending' } },
    signal: new AbortController().signal,
  }, nextSentinel), 'NEXT')
})

test('unexpected API exceptions log the server-side stack while returning a redacted 500', async t => {
  const { ctx, api } = await setup(t)
  const spy = t.mock.method(console, 'error', () => {})
  const original = ctx.llm.listProviders.bind(ctx.llm)
  ctx.llm.listProviders = () => { throw new Error('simulated internal failure with secret-token') }
  try {
    const res = await api({ action: 'read', refresh: true })
    assert.equal(res.status, 500)
    const body = await res.json()
    assert.equal(body.error, '调度数据读写失败，请检查配置目录')
    assert.ok(!body.error.includes('secret-token'))
    assert.equal(spy.mock.callCount(), 1)
  } finally {
    ctx.llm.listProviders = original
    spy.mock.restore()
  }
})
