import type { GenerateOptions, LlmFailure, LlmAdapter, LlmResolvedModelInfo, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { providerId, routeKey, type EventRow, type Group, type Model, type Route, type Snapshot, type Status } from './shared.js'
import { appendEvent, errorDetail } from './history.js'
import { cooldownUntil } from './cooldown.js'
import type { Store } from './store.js'

type Runtime = Pick<LlmRuntime, 'listModels' | 'listProviders' | 'resolveModelInfo' | 'stream'>
type Catalog = { models: Model[]; unavailable: string[] }
type Finish = Extract<StreamChunk, { type: 'finish' }>

function failure(code: string, message: string): Finish {
  return { type: 'finish', reason: { kind: 'error', failure: { code, message } } }
}

function cancelled(): Finish {
  return { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: '请求已取消' } } }
}

// Keep only a short, non-sensitive label in the persisted event history.
function errorLabel(error: LlmFailure) {
  const status = error.status ?? /^(?:HTTP\s+)?([45]\d\d)\b/i.exec(error.message)?.[1]
  const code = /\bmodel_not_found\b/i.test(error.message) ? 'MODEL_NOT_FOUND'
    : /^[\w.-]{1,48}$/.test(error.code) ? error.code : 'ERROR'
  if (!status) return code
  return Number(status) === 429 ? 'HTTP 429' : 'HTTP ' + status + ' · ' + code
}

function identity({ provider, model }: Route): Route {
  return { provider, model }
}

export class Router implements LlmAdapter {
  private catalog?: Promise<Catalog>
  private active = new Map<string, number>()
  private pending = new WeakMap<AbortSignal, { group: Group; tried: Set<string>; next: Route }>()

  canRetry(signal: AbortSignal) {
    return !signal.aborted && this.pending.has(signal)
  }

  constructor(private llm: Runtime, private store: Store, private now = Date.now) {}

  invalidate() { this.catalog = undefined }

  private async discover(): Promise<Catalog> {
    const providers = this.llm.listProviders().filter(p => p.id !== providerId)
    const unavailable: string[] = []
    const rows = await Promise.all(providers.map(async p => {
      try {
        const entries = await this.llm.listModels(p.id)
        return entries.map(m => ({ provider: p.id, providerName: p.name, model: m.id, name: m.name }))
      } catch {
        unavailable.push(p.id)
        return []
      }
    }))
    return { models: rows.flat(), unavailable }
  }

  private directory() {
    return this.catalog ??= this.discover()
  }

  async snapshot(refresh = false): Promise<Snapshot> {
    if (refresh) this.invalidate()
    const catalog = await this.directory()
    const { groups, revision, events, deadlines } = this.store.state
    const status: Record<string, Status> = {}
    for (const route of groups.flatMap(g => g.routes)) {
      const k = routeKey(route)
      const last = events.find(e => routeKey(e) === k && e.kind !== 'aborted')
      status[k] = { active: this.active.get(k) ?? 0, until: deadlines[k],
        error: last?.kind === 'error' ? last.code : undefined }
    }
    return { ...catalog, groups, revision, events, status }
  }

  providerInfo() { return { id: providerId, name: 'ModelFlow' } }

  // The router handles retries; do not let llm-retry restart an exhausted chain.
  providerRetryPolicy() {
    return { mode: 'normal' as const, maxRetries: 0, retryableCodes: ['RATE_LIMIT'],
      initialDelayMs: 500, maxDelayMs: 10000, jitterRatio: 0 }
  }

  imageRequestPricing() { return undefined }

  imageRequestTarget(_provider: string, _model: string, image: Parameters<LlmAdapter['imageRequestTarget']>[2]) {
    return { width: image.width, height: image.height, maxImageBytes: image.bytes, imageTargetBytes: image.bytes }
  }

  async listModels() {
    return this.store.state.groups.filter(g => g.routes.some(r => r.enabled))
      .map(g => ({ provider: providerId, id: g.id, name: g.name,
        description: g.strategy === 'priority' ? '优先级 · 自动回切' : '轮询 · 跳过冷却模型' }))
  }

  private async candidates(group: Group) {
    const ids = new Set((await this.directory()).models.map(routeKey))
    return group.routes.filter(r => r.enabled && ids.has(routeKey(r)))
  }

  async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const group = this.store.state.groups.find(g => g.id === id)
    const result: LlmResolvedModelInfo = { provider, id, name: group?.name ?? id }
    if (!group) return result
    const routes = await this.candidates(group)
    signal?.throwIfAborted()
    const infos = await Promise.all(routes.map(r =>
      this.llm.resolveModelInfo(r.provider, r.model, signal).catch(() => undefined)))
    signal?.throwIfAborted()
    // Only expose controls shared by every possible destination.
    const windows = infos.flatMap(i => i?.context ? [i.context.contextWindow] : [])
    if (windows.length) result.context = { contextWindow: Math.min(...windows) }
    const efforts = infos[0]?.reasoning?.efforts.filter(e =>
      infos.every(i => i?.reasoning?.efforts.some(other => other.id === e.id)))
    if (efforts?.length) result.reasoning = { efforts }
    if (infos.some(i => i?.inputModalities && !i.inputModalities.includes('image'))) result.inputModalities = ['text']
    return result
  }

  async prepareCall(provider: string, id: string, signal?: AbortSignal) {
    const group = this.store.state.groups.find(g => g.id === id)
    const model = await this.resolveModel(provider, id, signal)
    return { model, stream: (options: GenerateOptions) => this.dispatch(options, group) }
  }

  private available(route: Route) {
    const key = routeKey(route)
    const until = this.store.state.deadlines[key]
    // Only one real request probes a route whose cooldown has just expired.
    return !until || (until <= this.now() && !this.active.has(key))
  }

  private choose(group: Group, routes: Route[], tried: Set<string>) {
    const { cursors } = this.store.state
    const rotate = group.strategy === 'round-robin'
    const start = rotate ? cursors[group.id] ?? 0 : 0
    for (let n = 0; n < routes.length; n++) {
      const i = (start + n) % routes.length
      if (tried.has(routeKey(routes[i])) || !this.available(routes[i])) continue
      if (rotate) cursors[group.id] = (i + 1) % routes.length
      return identity(routes[i])
    }
  }

  private exhausted(routes: Route[], last?: LlmFailure) {
    const times = routes.map(r => this.store.state.deadlines[routeKey(r)]).filter(t => t > this.now())
    if (times.length) {
      const earliest = Math.min(...times)
      const time = new Date(earliest).toLocaleString('zh-CN', { hour12: false })
      const detail = last ? '，最后错误：' + errorLabel(last) : ''
      return failure(last?.code ?? 'ROUTER_COOLDOWN', '模型调度：暂无可用模型' + detail + '，最早恢复时间 ' + time)
    }
    return failure('ROUTER_UNAVAILABLE', '模型调度：没有可用模型，请检查模型目录、启用状态或稍后重试')
  }

  private record(event: EventRow) {
    const state = this.store.state
    if (state.groups.some(g => g.id === event.groupId)) appendEvent(state.events, event)
    // A disk error must not turn a successful tool call into a replayable failure.
    try { this.store.persist() }
    catch { console.warn('[dsh-model-flow] 无法保存调度记录与冷却状态，请检查配置目录写权限') }
  }

  stream(options: GenerateOptions) {
    return this.dispatch(options, this.store.state.groups.find(g => g.id === options.model))
  }

  private async *dispatch(options: GenerateOptions, group?: Group): AsyncGenerator<StreamChunk> {
    if (!group) return yield failure('ROUTER_UNAVAILABLE', '调度组不存在')
    const routes = await this.candidates(group)
    if (options.signal?.aborted) return yield cancelled()
    // Keep the group captured at preparation; edits to unrelated groups are harmless.
    if (!this.store.state.groups.includes(group)) return yield failure('ROUTER_CHANGED', '调度配置已更新，请重新提交')
    // Agent attempts have a turn signal and tool history. Only these can safely
    // restart after a partial stream. Direct/auxiliary calls stage one attempt.
    const signal = options.sessionId && options.toolHistory && !options.purpose ? options.signal : undefined
    const retry = signal && this.pending.get(signal)
    if (signal) this.pending.delete(signal)
    if (retry && retry.group !== group) return yield failure('ROUTER_CHANGED', '调度配置已更新，请重新提交')
    const tried = retry?.tried ?? new Set<string>()
    let route = retry && routes.some(r => routeKey(r) === routeKey(retry.next)) && this.available(retry.next)
      ? retry.next : this.choose(group, routes, tried)

    while (route) {
      const key = routeKey(route)
      tried.add(key)
      this.active.set(key, (this.active.get(key) ?? 0) + 1)
      let emitted = false
      const buffered: StreamChunk[] = []
      let finish: Finish = failure('ROUTER_EMPTY', '模型未返回结束标记')
      try {
        for await (const chunk of this.llm.stream({ ...options, ...route })) {
          if (options.signal?.aborted) break
          if (chunk.type === 'finish') { finish = chunk; break }
          // pi-ai may emit usage before a 404/429. Never expose rejected attempts.
          if (!signal || (!emitted && chunk.type === 'usage')) {
            buffered.push(chunk)
            continue
          }
          if (!emitted) yield* buffered.splice(0)
          emitted = true
          yield chunk
        }
      } catch (err) {
        // Harness normally converts adapter failures into finish chunks, but
        // middleware and iterator teardown may still throw.
        const error = err as Partial<LlmFailure> | undefined
        finish = failure(typeof error?.code === 'string' ? error.code : 'TRANSPORT',
          typeof error?.message === 'string' ? error.message : '上游调用异常')
      } finally {
        const count = this.active.get(key)! - 1
        if (count) this.active.set(key, count)
        else this.active.delete(key)
      }

      const { deadlines, groups } = this.store.state
      const at = this.now()
      const event: EventRow = { groupId: group.id, ...route, at, kind: 'success' }
      const reason = finish.reason
      if (options.signal?.aborted) {
        event.kind = 'aborted'
        finish = cancelled()
      } else if (reason.kind === 'error' || reason.kind === 'aborted') {
        const until = cooldownUntil(reason.failure, at, group.fallbackSeconds)
        event.code = errorLabel(reason.failure)
        event.detail = errorDetail(reason.failure.message) || event.code
        event.kind = until ? 'limit' : 'error'
        event.until = deadlines[key] = Math.max(until ?? at + group.fallbackSeconds * 1000, deadlines[key] ?? 0)
        if (groups.includes(group)) event.next = this.choose(group, routes, tried)
        if (!event.next) finish = this.exhausted(routes, reason.failure)
      } else if (deadlines[key] <= at) delete deadlines[key]

      this.record(event)
      if (!event.next) {
        if (event.kind === 'success') yield* buffered
        yield finish
        return
      }
      if (emitted && signal) {
        // The loop settles the failed stream as assistant/attempt (no tools run)
        // before agent/request-error re-enters the same step on the next route.
        this.pending.set(signal, { group, tried, next: event.next })
        yield failure('ROUTER_FAILOVER', '模型输出中断，正在切换到下一个候选模型')
        return
      }
      route = event.next
    }
    yield this.exhausted(routes)
  }
}
