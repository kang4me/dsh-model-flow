import { randomUUID } from 'node:crypto'
import type { GenerateOptions, LlmFailure, LlmAdapter, LlmResolvedModelInfo, LlmRuntime, StreamChunk } from '@deepseek-ai/dsh-llm'
import { candidateState, providerId, routeKey, stepsFor, type Attempt, type Candidate, type Efforts, type EventRow, type Group, type Model, type ProbeGuard, type ProbeResult, type Route, type Snapshot, type Status } from './shared.js'
import { appendEvent, errorDetail } from './history.js'
import { failurePlan, matchRule } from './cooldown.js'
import { InputError, sameRouting, type Store } from './store.js'
import { countAttempt, recentStats } from './stats.js'
import { isOutput, probeModel, streamWithTimeout } from './stream.js'

type Runtime = Pick<LlmRuntime, 'listModels' | 'listProviders' | 'resolveModelInfo' | 'stream'>
type Catalog = { models: Model[]; unavailable: string[]; retryAt: number }
type Usage = Extract<StreamChunk, { type: 'usage' }>['usage']
type ResolvedEfforts = NonNullable<LlmResolvedModelInfo['reasoning']>['efforts']
type Flight = { count: number; failure?: { at: number; prior: number; version: number } }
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
  private retryTimer?: ReturnType<typeof setTimeout>
  private active = new Map<string, Flight>()
  // Test requests consume capacity but never join a real call's failure wave.
  private probes = new Map<string, number>()
  private pending = new WeakMap<AbortSignal, { group: Group; tried: Set<string>; next: Route; trace: Attempt[] }>()

  canRetry(signal: AbortSignal) {
    return !signal.aborted && this.pending.has(signal)
  }

  constructor(private llm: Runtime, private store: Store, private now = Date.now) {}

  invalidate() {
    clearTimeout(this.retryTimer)
    this.catalog = undefined
  }

  private async discover(previous?: Catalog): Promise<Catalog> {
    const providers = this.llm.listProviders().filter(p => p.id !== providerId &&
      (!previous || previous.unavailable.includes(p.id)))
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
    const models = previous ? previous.models.concat(rows.flat()) : rows.flat()
    return { models, unavailable, retryAt: unavailable.length ? this.now() + 60_000 : Infinity }
  }

  private refreshCatalog(previous?: Catalog) {
    this.invalidate()
    const pending = this.catalog = this.discover(previous)
    pending.then(result => {
      if (this.catalog !== pending || !result.unavailable.length) return
      // Only retry failed catalog reads. Never send a generation request to test availability.
      this.retryTimer = setTimeout(() => this.refreshCatalog(result), 60_000)
      this.retryTimer.unref?.()
    }, () => { if (this.catalog === pending) this.invalidate() })
    return pending
  }

  private async directory() {
    const pending = this.catalog ?? this.refreshCatalog()
    const catalog = await pending
    // If a sleeping host missed the timer, let the first reader start the shared retry.
    if (this.now() < catalog.retryAt) return catalog
    if (this.catalog === pending) return this.refreshCatalog(catalog)
    return this.catalog ?? catalog
  }

  async efforts(routes: Route[]): Promise<Efforts> {
    if (!Array.isArray(routes) || routes.some(r => typeof r?.provider !== 'string' || typeof r.model !== 'string'))
      throw new InputError('候选模型无效')
    const keys = new Set(routes.map(routeKey))
    const selected = (await this.directory()).models.filter(m => keys.has(routeKey(m)))
    const result: Efforts = {}
    await Promise.all(selected.map(async route => {
      const info = await this.llm.resolveModelInfo(route.provider, route.model).catch(() => undefined)
      const choices = info?.reasoning?.efforts
      if (choices?.length) result[routeKey(route)] = choices.map(({ id, name }) => ({ id, name }))
    }))
    return result
  }

  private inFlight(key: string) {
    return (this.active.get(key)?.count ?? 0) + (this.probes.get(key) ?? 0)
  }

  async probe(route: Route, guard?: ProbeGuard): Promise<ProbeResult> {
    const model = (await this.directory()).models.find(m => m.provider === route?.provider && m.model === route?.model)
    if (!model) {
      if (guard) return { ok: false, skipped: true, durationMs: 0, message: '目录缺失，跳过' }
      throw new InputError('该模型不在当前目录中')
    }
    const key = routeKey(model)
    const { deadlines, pauses, revision, groups, settings } = this.store.state
    const status = { active: this.inFlight(key), pause: pauses[key], until: deadlines[key] }
    const state = candidateState(guard ?? { enabled: true }, status, true, this.now())
    const skip = (message: string) => ({ ok: false, skipped: true, durationMs: 0, message })
    if (state === '验证中') return skip('正在验证恢复，跳过测试')
    // Older single-probe clients have no group context. Respect any matching full slot.
    if (state === '满载' || (!guard && groups.some(g => g.routes.some(r => routeKey(r) === key && this.full(r)))))
      return skip('已达并发上限，跳过测试')
    if (guard && (revision !== guard.revision || (guard.scope !== '单项' && state !== guard.scope)))
      return skip('状态已变，跳过')

    this.probes.set(key, (this.probes.get(key) ?? 0) + 1)
    try {
      return await probeModel(this.llm, model, settings.firstTokenSeconds)
    } finally {
      const remaining = this.probes.get(key)! - 1
      if (remaining) this.probes.set(key, remaining)
      else this.probes.delete(key)
    }
  }

  async snapshot(refresh = false): Promise<Snapshot> {
    if (refresh) this.invalidate()
    const { models, unavailable } = await this.directory()
    const { groups, revision, events, deadlines, pauses, stats, settings, failures } = this.store.state
    const status: Record<string, Status> = {}
    for (const route of groups.flatMap(g => g.routes)) {
      const k = routeKey(route)
      const last = events.find(e => routeKey(e) === k && e.kind !== 'aborted')
      status[k] = { active: this.inFlight(k), until: deadlines[k], pause: pauses[k], failures: failures[k],
        error: deadlines[k] && last?.kind === 'error' ? last.code : undefined }
    }
    const ids = new Set(models.map(routeKey))
    const preview: Record<string, Route> = {}
    for (const group of groups) {
      const candidates = group.routes.filter(r => r.enabled && ids.has(routeKey(r)))
      const next = this.choose(group, candidates, new Set(), false)
      if (next) preview[group.id] = next
    }
    return { models, unavailable, groups, revision, events, status, preview, stats, settings, ...recentStats(this.store.state, this.now()) }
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

  async resolveModel(provider: string, id: string, signal?: AbortSignal,
    choices?: Map<string, ResolvedEfforts>): Promise<LlmResolvedModelInfo> {
    const group = this.store.state.groups.find(g => g.id === id)
    const result: LlmResolvedModelInfo = { provider, id, name: group?.name ?? id }
    if (!group) return result
    // Pausing and resuming a route must not invalidate the session's chosen effort.
    const routes = await this.candidates(group)
    signal?.throwIfAborted()
    const infos = await Promise.all(routes.map(r =>
      this.llm.resolveModelInfo(r.provider, r.model, signal).catch(() => undefined)))
    signal?.throwIfAborted()
    if (choices) routes.forEach((route, i) => choices.set(routeKey(route), infos[i]?.reasoning?.efforts ?? []))
    // Only expose controls shared by every possible destination.
    const active = infos.filter((_, i) => !this.store.state.pauses[routeKey(routes[i])])
    const windows = active.flatMap(i => i?.context ? [i.context.contextWindow] : [])
    if (windows.length) result.context = { contextWindow: Math.min(...windows) }
    const efforts = infos[0]?.reasoning?.efforts.filter(e =>
      infos.every(i => i?.reasoning?.efforts.some(other => other.id === e.id)))
    if (efforts?.length) result.reasoning = { efforts }
    if (active.some(i => i?.inputModalities && !i.inputModalities.includes('image'))) result.inputModalities = ['text']
    return result
  }

  async prepareCall(provider: string, id: string, signal?: AbortSignal) {
    const group = this.store.state.groups.find(g => g.id === id)
    const choices = new Map<string, ResolvedEfforts>()
    const model = await this.resolveModel(provider, id, signal, choices)
    return { model, stream: (options: GenerateOptions) => this.dispatch(options, group, choices) }
  }

  private full(route: Candidate) {
    return !!route.maxConcurrency && this.inFlight(routeKey(route)) >= route.maxConcurrency
  }

  private available(route: Candidate) {
    const key = routeKey(route)
    if (this.store.state.pauses[key] || this.full(route)) return false
    const until = this.store.state.deadlines[key]
    // Only one real request probes a route whose cooldown has just expired.
    return !until || (until <= this.now() && !this.inFlight(key))
  }

  private choose(group: Group, routes: Candidate[], tried: Set<string>, advance = true) {
    const { cursors, scores } = this.store.state
    // Equal weights use the same cursor, including when a cooling route rejoins.
    if (group.strategy === 'weighted-round-robin' && routes.some(r => r.weight !== routes[0].weight)) {
      const eligible = routes.filter(r => !tried.has(routeKey(r)) && this.available(r))
      // Start a new smooth cycle when eligibility changes; no catch-up bursts after cooldown.
      const previous = scores[group.id] ?? {}
      const resume = Object.keys(previous).length === eligible.length && eligible.every(r => routeKey(r) in previous)
      const current: Record<string, number> = resume ? { ...previous } : {}
      if (!eligible.length) return
      if (advance) scores[group.id] = current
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
      if (rotate && advance) cursors[group.id] = (i + 1) % routes.length
      return identity(routes[i])
    }
  }

  private exhausted(routes: Candidate[], last?: LlmFailure) {
    if (routes.some(r => this.full(r) && !this.store.state.pauses[routeKey(r)] &&
      !(this.store.state.deadlines[routeKey(r)] > this.now())))
      return failure('ROUTER_BUSY', '模型调度：可用候选均已达到并发上限，请稍后重试')
    const times = routes.map(r => this.store.state.deadlines[routeKey(r)]).filter(t => t > this.now())
    if (times.length) {
      const earliest = Math.min(...times)
      const time = new Date(earliest).toLocaleString('zh-CN', { hour12: false })
      const detail = last ? '，最后错误：' + errorLabel(last) : ''
      return failure(last?.code ?? 'ROUTER_COOLDOWN', '模型调度：暂无可用模型' + detail + '，最早恢复时间 ' + time)
    }
    if (routes.some(r => this.store.state.pauses[routeKey(r)])) {
      const detail = last ? '，最后错误：' + errorLabel(last) : ''
      return failure(last?.code ?? 'ROUTER_PAUSED', '模型调度：候选已暂停' + detail + '，请检查调用记录，修复后在「模型调度」中手动恢复')
    }
    if (last) return failure(last.code, '模型调度：本次没有其他可用候选，最后错误：' + errorLabel(last))
    return failure('ROUTER_UNAVAILABLE', '模型调度：没有可用模型，请检查模型目录、启用状态或稍后重试')
  }

  private record(event: EventRow, elapsed: number, usage?: Usage) {
    const state = this.store.state
    const group = state.groups.find(g => g.id === event.groupId)
    if (group) appendEvent(state.events, event)
    const key = routeKey(event)
    if (group?.routes.some(r => routeKey(r) === key)) countAttempt(state, event, elapsed, usage)
    // A disk error must not turn a successful tool call into a replayable failure.
    try { this.store.persist() }
    catch { console.warn('[dsh-model-flow] 无法保存调度记录与冷却状态，请检查配置目录写权限') }
  }

  stream(options: GenerateOptions) {
    return this.dispatch(options, this.store.state.groups.find(g => g.id === options.model))
  }

  private async *dispatch(options: GenerateOptions, group?: Group, choices?: Map<string, ResolvedEfforts>): AsyncGenerator<StreamChunk> {
    if (!group) return yield failure('ROUTER_UNAVAILABLE', '调度组不存在')
    const routes = await this.candidates(group)
    if (options.signal?.aborted) return yield cancelled()
    // Keep the group captured at preparation; edits to unrelated groups are harmless.
    if (!this.store.state.groups.some(g => sameRouting(group, g))) return yield failure('ROUTER_CHANGED', '调度配置已更新，请重新提交')
    // Agent attempts have a turn signal and tool history. Only these can safely
    // restart after a partial stream. Direct/auxiliary calls stage one attempt.
    const signal = options.sessionId && options.toolHistory && !options.purpose ? options.signal : undefined
    const retry = signal && this.pending.get(signal)
    if (signal) this.pending.delete(signal)
    if (retry && !sameRouting(retry.group, group)) return yield failure('ROUTER_CHANGED', '调度配置已更新，请重新提交')
    const trace = retry?.trace ?? []
    const tried = retry?.tried ?? new Set<string>()
    let route = retry && routes.some(r => routeKey(r) === routeKey(retry.next) && this.available(r))
      ? retry.next : this.choose(group, routes, tried)

    while (route) {
      const key = routeKey(route)
      tried.add(key)
      const version = this.store.recoveryVersion()
      const flight: Flight = this.active.get(key) ?? { count: 0 }
      flight.count++
      this.active.set(key, flight)
      const started = this.now()
      const { firstTokenSeconds, idleSeconds } = this.store.state.settings
      let firstTokenMs: number | undefined
      let reasoningEffort = ''
      let usage: Usage | undefined
      let emitted = false
      const buffered: StreamChunk[] = []
      let finish: Finish = failure('ROUTER_EMPTY', '模型未返回结束标记')
      try {
        const input = { ...options, ...route }
        const override = routes.find(r => routeKey(r) === key)?.reasoningEffort
        if (override || options.reasoningEffort) {
          // Effort IDs are opaque and local to a provider/model, never the previous attempt.
          const advertised = choices?.get(key) ?? (await this.llm.resolveModelInfo(route.provider, route.model, options.signal)
            .catch(() => undefined))?.reasoning?.efforts
          const selected = advertised?.find(e => e.id === override) ?? advertised?.find(e => e.id === options.reasoningEffort)
          if (selected) input.reasoningEffort = selected.id
          else delete input.reasoningEffort
        }
        reasoningEffort = input.reasoningEffort ?? ''
        const stream = firstTokenSeconds || idleSeconds
          ? streamWithTimeout(this.llm, input, firstTokenSeconds, idleSeconds) : this.llm.stream(input)
        for await (const chunk of stream) {
          if (options.signal?.aborted) break
          if (firstTokenMs === undefined && isOutput(chunk)) firstTokenMs = Math.max(0, this.now() - started)
          if (chunk.type === 'usage') usage = chunk.usage
          if (chunk.type === 'finish') { finish = chunk; break }
          // Do not commit usage, empty block starts or whitespace from a rejected attempt.
          if (!signal || firstTokenMs === undefined) {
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
        if (--flight.count === 0) this.active.delete(key)
      }

      const { deadlines, providerDeadlines, pauses, groups, settings, failures, events } = this.store.state
      const at = this.now()
      const timing = { reasoningEffort, ...(firstTokenMs !== undefined && { firstTokenMs }) }
      const event: EventRow = { id: randomUUID(), groupId: group.id, ...route, ...timing, at, kind: 'success' }
      if (firstTokenMs === undefined && finish.reason.kind !== 'error' && finish.reason.kind !== 'aborted')
        finish = failure('EMPTY_RESPONSE', '模型已结束响应，但未返回有效内容')
      const recovered = this.store.wasRecovered(key, version)
      const reason = finish.reason
      if (options.signal?.aborted) {
        event.kind = 'aborted'
        finish = cancelled()
      } else if (reason.kind === 'error' || reason.kind === 'aborted') {
        event.code = errorLabel(reason.failure)
        event.detail = errorDetail(reason.failure.message) || event.code
        const rule = matchRule(settings.rules, route.provider, [event.code, reason.failure.code, reason.failure.message, event.detail].join('\n'))
        if (rule) event.rule = rule.keyword
        // Overlapping requests share the first failure's cooldown step, not its statistics.
        const wave = flight.failure && !this.store.wasRecovered(key, flight.failure.version) ? flight.failure : undefined
        const prior = settings.adaptive ? wave?.prior ?? failures[key] ?? 0 : 0
        const steps = stepsFor(group)
        const seconds = settings.adaptive ? steps[Math.min(prior, steps.length - 1)] : group.fallbackSeconds
        const decision = failurePlan(reason.failure, at, wave ? 0 : seconds, rule)
        event.kind = decision.kind
        if (rule?.scope === 'provider') event.providerScope = true
        if (decision.skipOnce) {
          // The tried set follows this request across partial-stream retries, never across calls.
          event.skipOnce = true
          if (event.providerScope) {
            for (const r of group.routes) if (r.provider === route.provider) tried.add(routeKey(r))
          }
        } else if (!recovered) {
          const targets = new Set<string>()
          for (const g of groups) for (const r of g.routes) {
            if (r.provider === route.provider && (event.providerScope || r.model === route.model)) targets.add(routeKey(r))
          }
          if (!wave && targets.has(key)) {
            flight.failure = { prior, at, version }
            if (settings.adaptive) failures[key] = prior + 1
          }
          for (const target of targets) {
            if (this.store.wasRecovered(target, version) || pauses[target]) continue
            // Only the model that actually failed can exhaust its own ladder.
            const policy = target === key && prior >= steps.length && !group.repeatLastCooldown
              ? 'exhausted' : decision.policy
            if (typeof policy === 'string') {
              pauses[target] = { reason: policy, id: randomUUID() }
              delete deadlines[target]
              delete providerDeadlines[target]
            } else {
              const until = policy ?? (wave?.at ?? at) + seconds * 1000
              deadlines[target] = Math.max(until, deadlines[target] ?? 0)
              if (decision.providerReset) providerDeadlines[target] = Math.max(until, providerDeadlines[target] ?? 0)
            }
          }
          if (pauses[key]) event.pause = pauses[key].reason
          else if (deadlines[key]) event.until = deadlines[key]
        }
        if (groups.some(g => sameRouting(group, g))) {
          event.next = this.choose(group, routes, tried)
          if (!event.next) finish = this.exhausted(routes, reason.failure)
        } else finish = failure('ROUTER_CHANGED', '调度配置已更新，请重新提交')
      } else if (!recovered && !pauses[key] && !(deadlines[key] > at)) {
        delete deadlines[key]
        delete providerDeadlines[key]
        delete failures[key]
      }

      // The same chain continues across Harness retries, not across separate requests.
      const elapsed = Math.max(0, at - started)
      const attempt: Attempt = { ...route, ...timing, kind: event.kind, durationMs: elapsed }
      if (event.code) attempt.code = event.code
      trace.push(attempt)
      if (event.code) event.trace = trace
      if (event.trace || trace.length > 1) {
        const total = trace.reduce((sum, step) => sum + step.durationMs, 0)
        if (event.trace) event.elapsedMs = total
        for (const previous of events) if (previous.trace === trace) previous.elapsedMs = total
      }
      this.record(event, elapsed, usage)
      if (!event.next) {
        if (event.kind === 'success') yield* buffered
        yield finish
        return
      }
      if (emitted && signal) {
        // The loop settles the failed stream as assistant/attempt (no tools run)
        // before agent/request-finish re-enters the same step on the next route.
        this.pending.set(signal, { group, tried, next: event.next, trace })
        yield failure('ROUTER_FAILOVER', '模型输出中断，正在切换到下一个候选模型')
        return
      }
      route = event.next
    }
    yield this.exhausted(routes)
  }
}
