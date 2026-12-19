import { test } from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import type { GenerateOptions, StreamChunk, ToolCallId } from '@deepseek-ai/dsh-llm'
import { probeModel, streamWithTimeout } from '../src/stream.js'

const options: GenerateOptions = { provider: 'A', model: 'flash', messages: [] }
const finish: StreamChunk = { type: 'finish', reason: { kind: 'stop' } }
const delta: StreamChunk = { type: 'text-delta', index: 0, text: 'OK' }

async function collect(stream: AsyncIterable<StreamChunk>) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return chunks
}

test('metadata and empty chunks do not stop the deadline, even when next and return hang', { timeout: 1000 }, async () => {
  const parent = new AbortController()
  const prelude: StreamChunk[] = [
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text: '' },
  ]
  let signal: AbortSignal | undefined
  let closed = false
  const upstream = { stream(input: GenerateOptions) {
    signal = input.signal
    let i = 0
    return { [Symbol.asyncIterator]: () => ({
      next: async () => i < prelude.length ? { done: false as const, value: prelude[i++] } : new Promise<never>(() => {}),
      return: () => { closed = true; return new Promise<never>(() => {}) },
    }) }
  } }
  const chunks = await collect(streamWithTimeout(upstream, { ...options, signal: parent.signal }, 0.01))
  const end = chunks.pop()
  assert.deepEqual(chunks, prelude)
  assert.ok(end?.type === 'finish' && end.reason.kind === 'error')
  assert.equal(end.reason.failure.code, 'FIRST_TOKEN_TIMEOUT')
  assert.ok(closed && signal?.aborted && !parent.signal.aborted)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
})

test('first real text, reasoning, or tool output cancels the timer, not the response', async () => {
  const outputs: StreamChunk[] = [delta, { type: 'reasoning-delta', index: 0, text: 'ok' },
    { type: 'tool-call-delta', id: 'test' as ToolCallId, index: 0, name: 'demo', argumentsDelta: '' },
    { type: 'block-end', index: 0, block: { type: 'text', text: 'OK' } }]
  await Promise.all(outputs.map(async first => {
    const upstream = { async *stream() { yield first; await delay(30); yield finish } }
    assert.deepEqual(await collect(streamWithTimeout(upstream, options, 0.01)), [first, finish])
  }))
})

test('idle timeout starts after the first output and ignores whitespace and metadata', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const usage: StreamChunk = { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } }
  const chunks: StreamChunk[] = [usage, delta, { type: 'reasoning-delta', index: 0, text: 'ok' },
    { type: 'tool-call-delta', index: 1, id: 'test' as ToolCallId, argumentsDelta: '{}' },
    usage, { type: 'text-delta', index: 0, text: ' ' }]
  const upstream = { async *stream() { yield* chunks; yield finish } }
  const stream = streamWithTimeout(upstream, options, 0, 1)
  const gaps = [0, 2000, 800, 800, 400, 400]
  for (const [i, gap] of gaps.entries()) {
    t.mock.timers.tick(gap)
    assert.deepEqual((await stream.next()).value, chunks[i])
  }
  t.mock.timers.tick(201)
  const end = (await stream.next()).value
  assert.ok(end?.type === 'finish' && end.reason.kind === 'error')
  assert.equal(end.reason.failure.code, 'STREAM_IDLE_TIMEOUT')
  assert.ok((await stream.next()).done)
})

test('idle timeout supersedes the first deadline and aborts a stalled stream', { timeout: 1000 }, async () => {
  const parent = new AbortController()
  let signal: AbortSignal | undefined
  const upstream = { async *stream(input: GenerateOptions) {
    signal = input.signal
    yield delta
    await new Promise<never>(() => {})
  } }
  const chunks = await collect(streamWithTimeout(upstream, { ...options, signal: parent.signal }, 0.2, 0.01))
  const end = chunks.pop()
  assert.deepEqual(chunks, [delta])
  assert.ok(end?.type === 'finish' && end.reason.kind === 'error')
  assert.equal(end.reason.failure.code, 'STREAM_IDLE_TIMEOUT')
  assert.ok(signal?.aborted && !parent.signal.aborted)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
})

test('caller cancellation releases a stalled attempt even when the timeout is disabled', { timeout: 1000 }, async () => {
  const parent = new AbortController()
  let calls = 0
  const upstream = { async *stream() { calls++; await new Promise<never>(() => {}) } }
  const input = { ...options, signal: parent.signal }
  const result = collect(streamWithTimeout(upstream, input, 0))
  parent.abort()
  for (const [end] of [await result, await collect(streamWithTimeout(upstream, input, 30))])
    assert.ok(end.type === 'finish' && end.reason.kind === 'aborted')
  assert.equal(calls, 1)
  assert.equal(getEventListeners(parent.signal, 'abort').length, 0)
})

test('probe sends only a small standalone prompt, validates completion, and redacts failures', { timeout: 1000 }, async () => {
  const requests: GenerateOptions[] = []
  const upstream = { async *stream(input: GenerateOptions) { requests.push(input); yield delta; yield finish } }
  const route = { ...options, sessionId: 'private', apiKey: 'private' }
  assert.equal((await probeModel(upstream, route, 0)).ok, true)
  assert.equal(requests.length, 1)
  assert.deepEqual(Object.keys(requests[0]).sort(), ['maxTokens', 'messages', 'model', 'provider', 'signal'])
  assert.equal(requests[0].messages.length, 1)
  assert.equal(requests[0].maxTokens, 8)
  const stalled = { async *stream() { yield delta; await new Promise<never>(() => {}) } }
  assert.equal((await probeModel(stalled, route, 0.01)).ok, false)
  assert.equal((await probeModel({ async *stream() { yield finish } }, route, 1)).ok, false)
  const failed = await probeModel({ stream() { throw new Error('错误: Bearer private-secret') } }, route, 1)
  assert.equal(failed.ok, false)
  assert.doesNotMatch(failed.message, /private-secret/)
})
