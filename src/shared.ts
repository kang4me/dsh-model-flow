export const providerId = 'dsh-model-flow'
export const endpoint = '/api/dsh-model-flow/state'
export type Route = { provider: string; model: string }
export type Candidate = Route & { enabled: boolean; weight?: number; maxConcurrency?: number; reasoningEffort?: string }
export type Effort = { id: string; name: string }
export type Efforts = Record<string, Effort[]>
export type Model = Route & { name: string; providerName: string }
export type Group = {
  id: string
  name: string
  strategy: 'priority' | 'round-robin' | 'weighted-round-robin'
  fallbackSeconds: number
  cooldownSteps?: number[]
  repeatLastCooldown?: boolean
  routes: Candidate[]
}
export type GroupCooldown = Pick<Group, 'id' | 'fallbackSeconds' | 'cooldownSteps' | 'repeatLastCooldown'>
export const defaultSteps = [60, 300, 600, 1800, 3600]

export function stepsFor(group: Group): number[] {
  return group.cooldownSteps ?? defaultSteps.map((seconds, i) =>
    i === 0 ? group.fallbackSeconds : Math.max(group.fallbackSeconds, seconds))
}

export function validSteps(steps: number[]) {
  return Array.isArray(steps) && steps.length === defaultSteps.length &&
    steps.every((s, i) => Number.isInteger(s) && s >= 1 && s <= 86400 && (!i || s >= steps[i - 1]))
}

export type Rule = {
  provider: string
  keyword: string
  scope?: 'model' | 'provider'
  action: 'pause' | 'cooldown' | 'tomorrow' | 'skip'
  seconds?: number
  time?: string
}
export const ruleTemplates: (Rule & { name: string })[] = [
  { name: '429 · 模型繁忙', provider: '', keyword: '模型服务当前繁忙', action: 'cooldown', seconds: 120 },
  { name: '503 · 账号受限', provider: '', keyword: '被限制器拦下', action: 'pause' },
  { name: '404 · 网关关闭模型', provider: '', keyword: '模型已在网关中关闭', action: 'pause' },
  { name: '模型 ID 不存在', provider: '', keyword: '目录里相近的模型', action: 'pause' },
]
export type SettingsConfig = { adaptive: boolean; firstTokenSeconds: number; idleSeconds?: number; rules: Rule[] }
export type FlowConfig = { version: 1; groups: Group[]; settings: SettingsConfig }
export type ProbeResult = { ok: boolean; skipped?: boolean; durationMs: number; message: string }
export const pauseLabels = { exhausted: '连续失败 6 次', custom: '规则暂停', quota: '额度耗尽', restricted: '账号受限', missing: '模型不存在' } as const
export type PauseReason = keyof typeof pauseLabels
export type Pause = { id: string; reason: PauseReason }
export type PausedRoute = Route & { expected: string }
export type Status = { active: number; until?: number; error?: string; pause?: Pause; failures?: number }
type Timing = { firstTokenMs?: number; reasoningEffort?: string }
export type Attempt = Route & Timing & { kind: 'success' | 'limit' | 'error' | 'aborted'; durationMs: number; code?: string }
export type EventRow = Route & Timing & {
  id: string
  providerScope?: boolean
  skipOnce?: boolean
  groupId: string
  at: number
  kind: Attempt['kind']
  rule?: string
  elapsedMs?: number
  trace?: Attempt[]
  code?: string
  detail?: string
  count?: number
  until?: number
  pause?: PauseReason
  next?: Route
}
export type RouteStats = {
  calls: number
  success: number
  limited: number
  errors: number
  aborted: number
  durationMs: number
  firstTokenMs?: number
  firstTokenCount?: number
  successMs?: number
  timedSuccesses?: number
  lastSuccessAt?: number
  lastSuccessEffort?: string
  inputTokens?: number
  outputTokens?: number
  totalTokens?: number
}
export function addStats(target: RouteStats, delta: RouteStats) {
  target.calls += delta.calls
  target.success += delta.success
  target.limited += delta.limited
  target.errors += delta.errors
  target.aborted += delta.aborted
  target.durationMs += delta.durationMs
  if (delta.lastSuccessAt !== undefined && delta.lastSuccessAt >= (target.lastSuccessAt ?? 0)) {
    target.lastSuccessAt = delta.lastSuccessAt
    target.lastSuccessEffort = delta.lastSuccessEffort
  }
  for (const k of ['firstTokenMs', 'firstTokenCount', 'successMs', 'timedSuccesses', 'inputTokens', 'outputTokens', 'totalTokens'] as const)
    if (delta[k] !== undefined) target[k] = (target[k] ?? 0) + delta[k]
  return target
}

export type Stats = Record<string, Record<string, RouteStats>>
export type Snapshot = {
  settings: SettingsConfig
  stats: Stats
  today: Stats
  week: Stats
  groups: Group[]
  models: Model[]
  status: Record<string, Status>
  preview: Record<string, Route>
  events: EventRow[]
  revision: number
  unavailable: string[]
}
export interface RouterApi {
  saveSettings(settings: SettingsConfig, revision: number, cooldown?: GroupCooldown): Promise<Snapshot>
  importConfig(config: FlowConfig, revision: number): Promise<Snapshot>
  deleteEvents(groupId: string, ids: string[], revision: number): Promise<Snapshot>
  resetStats(groupId: string, revision: number): Promise<Snapshot>
  efforts(routes: Route[]): Promise<Efforts>
  probe(route: Route, guard?: ProbeGuard): Promise<ProbeResult>
  read(refresh: boolean): Promise<Snapshot>
  reorder(ids: string[], revision: number): Promise<Snapshot>
  save(group: Group, revision: number): Promise<Snapshot>
  batchRelease(items: PausedRoute[]): Promise<Snapshot>
  release(route: Route, expected: number | string): Promise<Snapshot>
  remove(id: string, revision: number): Promise<Snapshot>
}

export function routeKey(route: Route): string {
  return JSON.stringify([route.provider, route.model])
}

// Keep health counts, the test scope and the last check before a probe in sync.
export const probeScopes = ['可用', '冷却', '暂停', '禁用'] as const
export type ProbeScope = typeof probeScopes[number]
export type ProbeGuard = Pick<Candidate, 'enabled' | 'maxConcurrency'> & { scope: ProbeScope | '单项'; revision: number }

export function candidateState(route: Pick<Candidate, 'enabled' | 'maxConcurrency'>, status: Status | undefined,
  known: boolean, now: number) {
  if (!known) return '异常'
  const active = status?.active ?? 0
  if (route.maxConcurrency && active >= route.maxConcurrency) return '满载'
  // A shared recovery check takes precedence over this group's local switch.
  if (status?.until && status.until <= now && active) return '验证中'
  if (!route.enabled) return '禁用'
  if (status?.pause) return '暂停'
  if (status?.until && status.until > now) return '冷却'
  return '可用'
}

export function latestSuccess(routes: Route[], stats?: Record<string, RouteStats>) {
  let latest: { route: Route; at: number } | undefined
  for (const route of routes) {
    const at = stats?.[routeKey(route)]?.lastSuccessAt
    if (at !== undefined && (!latest || at > latest.at)) latest = { route, at }
  }
  return latest
}
