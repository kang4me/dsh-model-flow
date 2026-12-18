export const providerId = 'dsh-model-flow'
export const endpoint = '/api/dsh-model-flow/state'
export type Route = { provider: string; model: string }
export type Candidate = Route & { enabled: boolean; weight?: number }
export type Model = Route & { name: string; providerName: string }
export type Group = {
  id: string
  name: string
  strategy: 'priority' | 'round-robin' | 'weighted-round-robin'
  fallbackSeconds: number
  routes: Candidate[]
}
export const pauseLabels = { quota: '额度耗尽', restricted: '账号受限', missing: '模型不存在' } as const
export type PauseReason = keyof typeof pauseLabels
export type Pause = { id: string; reason: PauseReason }
export type Status = { active: number; until?: number; error?: string; pause?: Pause }
export type EventRow = Route & {
  groupId: string
  at: number
  kind: 'success' | 'limit' | 'error' | 'aborted'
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
}
export type Snapshot = {
  stats: Record<string, Record<string, RouteStats>>
  groups: Group[]
  models: Model[]
  status: Record<string, Status>
  events: EventRow[]
  revision: number
  unavailable: string[]
}
export interface RouterApi {
  read(refresh: boolean): Promise<Snapshot>
  save(group: Group, revision: number): Promise<Snapshot>
  release(route: Route, expected: number | string): Promise<Snapshot>
  remove(id: string, revision: number): Promise<Snapshot>
}

export function routeKey(route: Route): string {
  return JSON.stringify([route.provider, route.model])
}
