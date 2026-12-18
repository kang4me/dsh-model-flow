export const providerId = 'dsh-model-flow'
export const endpoint = '/api/dsh-model-flow/state'
export type Route = { provider: string; model: string }
export type Candidate = Route & { enabled: boolean }
export type Model = Route & { name: string; providerName: string }
export type Group = {
  id: string
  name: string
  strategy: 'priority' | 'round-robin'
  fallbackSeconds: number
  routes: Candidate[]
}
export type Status = { active: number; until?: number; error?: string }
export type EventRow = Route & {
  groupId: string
  at: number
  kind: 'success' | 'limit' | 'error' | 'aborted'
  code?: string
  detail?: string
  count?: number
  until?: number
  next?: Route
}
export type Snapshot = {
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
  remove(id: string, revision: number): Promise<Snapshot>
}

export function routeKey(route: Route): string {
  return JSON.stringify([route.provider, route.model])
}
