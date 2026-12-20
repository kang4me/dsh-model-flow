import type { GenerateOptions, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { errorDetail } from './history.js'
import type { ProbeResult, Route } from './shared.js'

type Runtime = Pick<LlmRuntime, 'stream'>

export function isOutput(chunk: StreamChunk) {
  switch (chunk.type) {
    case 'text-delta':
    case 'reasoning-delta': return !!chunk.text.trim()
    case 'tool-call-delta': return !!(chunk.name?.trim() || chunk.argumentsDelta.trim())
    case 'block-end': return !('text' in chunk.block) || !!chunk.block.text.trim()
    default: return false
  }
}

export async function* streamWithTimeout(llm: Runtime, options: GenerateOptions, seconds: number,
  idleSeconds = 0, probe = false): AsyncGenerator<StreamChunk> {
  const controller = new AbortController()
  let wake: (() => void) | undefined
  const interrupt = () => { wake?.(); controller.abort() }
  const parent = options.signal
  parent?.addEventListener('abort', interrupt, { once: true })
  let timer = seconds > 0 ? setTimeout(interrupt, seconds * 1000) : undefined
  let reader: AsyncIterator<StreamChunk> | undefined
  let finished = false
  let received = false
  try {
    if (!parent?.aborted) reader = llm.stream({ ...options, signal: controller.signal })[Symbol.asyncIterator]()
    while (reader && !controller.signal.aborted) {
      // Some adapters ignore the signal. Unblock next() independently of their cleanup.
      const interrupted = new Promise<void>(resolve => { wake = resolve })
      const item = await Promise.race([interrupted, reader.next()])
      if (!item || controller.signal.aborted) break
      if (item.done) { reader = undefined; return }
      const chunk = item.value
      finished = chunk.type === 'finish'
      if (finished) clearTimeout(timer)
      else if (!probe && (timer || idleSeconds > 0) && isOutput(chunk)) {
        clearTimeout(timer)
        received = true
        timer = idleSeconds > 0 ? setTimeout(interrupt, idleSeconds * 1000) : undefined
      }
      yield chunk
      if (finished) return
    }
  } finally {
    clearTimeout(timer)
    parent?.removeEventListener('abort', interrupt)
    if (reader && !finished) controller.abort()
    // An uncooperative return() must not delay the next route or replay a completed call.
    if (reader?.return) void Promise.resolve().then(() => reader?.return?.()).catch(() => {})
  }
  if (parent?.aborted) {
    yield { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } } }
  } else {
    const failure = received
      ? { code: 'STREAM_IDLE_TIMEOUT', message: '流式输出超时（连续 ' + idleSeconds + ' 秒没有有效输出）' }
      : { code: 'FIRST_TOKEN_TIMEOUT', message: probe ? '模型测试超时' : '首次响应超时（' + seconds + ' 秒）' }
    yield { type: 'finish', reason: { kind: 'error', failure } }
  }
}

export async function probeModel(llm: Runtime, { provider, model }: Route, seconds: number): Promise<ProbeResult> {
  const start = Date.now()
  const result = (ok: boolean, message: string) => ({ ok, durationMs: Math.max(0, Date.now() - start), message })
  const options: GenerateOptions = {
    provider, model, maxTokens: 8,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply OK' }] }],
  }
  try {
    let output = false
    for await (const chunk of streamWithTimeout(llm, options, seconds || 30, 0, true)) {
      if (chunk.type === 'finish') {
        const reason = chunk.reason
        if (reason.kind === 'aborted' || reason.kind === 'error')
          return result(false, errorDetail(reason.failure.message) || '测试失败')
        return output ? result(true, '调用成功') : result(false, '未返回有效内容')
      }
      if (isOutput(chunk)) output = true
    }
    return result(false, '未返回结束标记')
  } catch (err) {
    return result(false, err instanceof Error && errorDetail(err.message) || '测试失败')
  }
}
