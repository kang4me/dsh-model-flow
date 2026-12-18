import { randomUUID } from 'node:crypto'
import type { GenerateOptions, LlmFailure, LlmAdapter, LlmResolvedModelInfo, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { providerId, routeKey, type Candidate, type EventRow, type Group, type Model, type Route, type Snapshot, type Status } from './shared.js'
import { appendEvent, errorDetail } from './history.js'
import { retryPolicy } from './cooldown.js'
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
    const { groups, revision, events, deadlines, pauses, stats } = this.store.state
    const status: Record<string, Status> = {}
    for (const route of groups.flatMap(g => g.routes)) {
      const k = routeKey(route)
      const last = events.find(e => routeKey(e) === k && e.kind !== 'aborted')
      status[k] = { active: this.active.get(k) ?? 0, until: deadlines[k], pause: pauses[k],
        error: deadlines[k] && last?.kind === 'error' ? last.code : undefined }
    }
    return { ...catalog, groups, revision, events, status, stats }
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
        description: g.strategy === 'priority' ? '优先级 · 自动回切'
          : g.strategy === 'weighted-round-robin' ? '轮询 · 自定义权重' : '轮询 · 跳过冷却模型' }))
  }

  private async candidates(group: Group) {
    const ids = new Set((await this.directory()).models.map(routeKey))
    return group.routes.filter(r => r.enabled && ids.has(routeKey(r)))
  }

  async resolveModel(provider: string, id: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const group = this.store.state.groups.find(g => g.id === id)
    const result: LlmResolvedModelInfo = { provider, id, name: group?.name ?? id }
    if (!group) return result
    const routes = (await this.candidates(group)).filter(r => !this.store.state.pauses[routeKey(r)])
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
    if (this.store.state.pauses[key]) return false
    const until = this.store.state.deadlines[key]
    // Only one real request probes a route whose cooldown has just expired.
    return !until || (until <= this.now() && !this.active.has(key))
  }

  private choose(group: Group, routes: Candidate[], tried: Set<string>) {
    const { cursors, scores } = this.store.state
    // Equal weights use the same cursor, including when a cooling route rejoins.
    if (group.strategy === 'weighted-round-robin' && routes.some(r => r.weight !== routes[0].weight)) {
      const eligible = routes.filter(r => !tried.has(routeKey(r)) && this.available(r))
      // Start a new smooth cycle when eligibility changes; no catch-up bursts after cooldown.
      const previous = scores[group.id] ?? {}
      const resume = Object.keys(previous).length === eligible.length && eligible.every(r => routeKey(r) in previous)
      const current: Record<string, number> = resume ? previous : {}
      scores[group.id] = current
      if (!eligible.length) return
      let best = eligible[0]
      let total = 0
      for (const route of eligible) {
        const key = routeKey(route)
        const weight = route.weight ?? 1
        total += weight
        current[key] = (current[key] ?? 0) + weight
        if (current[key] > current[routeKey(best)]) best = route
      }
      current[routeKey(best)] -= total
      return identity(best)
    }
    const rotate = group.strategy !== 'priority'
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
    if (routes.some(r => this.store.state.pauses[routeKey(r)])) {
      const detail = last ? '，最后错误：' + errorLabel(last) : ''
      return failure(last?.code ?? 'ROUTER_PAUSED', '模型调度：候选已暂停' + detail + '，请检查额度或模型 ID，修复后在「模型调度」中手动恢复')
    }
    return failure('ROUTER_UNAVAILABLE', '模型调度：没有可用模型，请检查模型目录、启用状态或稍后重试')
  }

  private record(event: EventRow, elapsed: number) {
    const state = this.store.state
    const group = state.groups.find(g => g.id === event.groupId)
    if (group) appendEvent(state.events, event)
    const key = routeKey(event)
    if (group?.routes.some(r => routeKey(r) === key)) {
      const stats = state.stats[event.groupId] ??= {}
      const row = stats[key] ??= { calls: 0, success: 0, limited: 0, errors: 0, aborted: 0, durationMs: 0 }
      row.calls++
      if (event.kind === 'aborted') row.aborted++
      else {
        row.durationMs += Math.max(0, elapsed)
        if (event.kind === 'success') row.success++
        else if (event.kind === 'limit') row.limited++
        else row.errors++
      }
    }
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
      const started = this.now()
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

      const { deadlines, pauses, groups } = this.store.state
      const at = this.now()
      const event: EventRow = { groupId: group.id, ...route, at, kind: 'success' }
      const reason = finish.reason
      if (options.signal?.aborted) {
        event.kind = 'aborted'
        finish = cancelled()
      } else if (reason.kind === 'error' || reason.kind === 'aborted') {
        const policy = retryPolicy(reason.failure, at, group.fallbackSeconds)
        event.code = errorLabel(reason.failure)
        event.detail = errorDetail(reason.failure.message) || event.code
        event.kind = policy === undefined || policy === 'missing' ? 'error' : 'limit'
        if (typeof policy === 'string') {
          event.pause = policy
          if (groups.some(g => g.routes.some(r => routeKey(r) === key))) {
            pauses[key] = { reason: policy, id: randomUUID() }
            delete deadlines[key]
          }
        } else if (!pauses[key]) {
          event.until = deadlines[key] = Math.max(policy ?? at + group.fallbackSeconds * 1000, deadlines[key] ?? 0)
        }
        if (groups.includes(group)) event.next = this.choose(group, routes, tried)
        if (!event.next) finish = this.exhausted(routes, reason.failure)
      } else if (deadlines[key] <= at) delete deadlines[key]

      this.record(event, at - started)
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
