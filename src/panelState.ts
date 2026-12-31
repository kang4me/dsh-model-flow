import { defaultSteps, routeKey, type Candidate, type Group, type ProbeGuard, type ProbeResult,
  type ProbeScope, type Route, type Status } from './shared.js'

// A new group always starts from defaults; duplicating a group is a separate action.
export function newGroupDraft(): Group {
  return { id: '', name: '', strategy: 'priority', fallbackSeconds: defaultSteps[0], routes: [] }
}

export function copyGroupDraft(group: Group, groups: Group[]): Group {
  const prefix = group.name.slice(0, 54).trimEnd() + ' 副本'
  let name = prefix
  for (let i = 2; groups.some(g => g.name === name); i++) name = prefix + ' ' + i
  return {
    ...group,
    id: '',
    name,
    routes: group.routes.map(route => ({ ...route })),
    ...(group.cooldownSteps ? { cooldownSteps: [...group.cooldownSteps] } : {}),
  }
}

export type ReadyStatusText = { text: string; detail?: string; tone: 'ok' | 'warn' | 'active' }

// Called once a route is neither paused, actively cooling, disabled, missing nor full.
export function readyStatusText(status: Status | undefined, next: boolean, cap?: number): ReadyStatusText {
  const active = status?.active ?? 0
  const until = status?.until
  const detail = status?.failures ? '连续失败 ' + status.failures + ' 次' : undefined
  const capSuffix = cap ? ` · ${active}/${cap}` : ''
  if (until && (!active || cap)) {
    return { tone: 'warn', text: '待验证' + (next ? ' · 下一位' : '') + capSuffix, ...(detail && { detail }) }
  }
  if (active) {
    return { tone: 'active', text: cap ? '使用中' + capSuffix : `使用中 × ${active}` + (next ? ' · 下一位' : '') }
  }
  return { tone: 'ok', text: (next ? '下一位' : '可用') + capSuffix }
}

// Bumping the epoch invalidates every outstanding request, including late responses.
export class ProbeEpoch {
  private value = 0
  next() { return ++this.value }
  invalidate() { this.value++ }
  current(token: number) { return token === this.value }
}

export type ProbeBanner = { key: string; text?: string; ok?: boolean }

export async function runSingleProbe(
  epoch: ProbeEpoch, token: number, route: Route & Pick<Candidate, 'enabled' | 'maxConcurrency'>,
  guard: ProbeGuard, probe: (route: Route, guard: ProbeGuard) => Promise<ProbeResult>,
  apply: (banner: ProbeBanner) => void,
) {
  const { provider, model } = route
  const key = routeKey(route)
  apply({ key })
  try {
    const result = await probe({ provider, model }, guard)
    if (!epoch.current(token)) return
    const message = result.ok ? '测试成功' : result.message
    apply({ key, ok: result.ok, text: result.skipped ? message : message + ' · ' + result.durationMs + ' ms' })
  } catch (err) {
    if (epoch.current(token)) apply({ key, ok: false, text: String(err) })
  }
}

export type BatchRow = { text: string; ok?: boolean; skipped?: boolean }

export async function runBatchProbes(
  targets: { route: Candidate; scope: ProbeScope }[], epoch: ProbeEpoch, token: number, revision: number,
  probe: (route: Route, guard: ProbeGuard) => Promise<ProbeResult>,
  setRow: (key: string, row: BatchRow) => void, clearRows: () => void, concurrency = 2,
) {
  clearRows()
  let index = 0
  async function worker() {
    while (epoch.current(token) && index < targets.length) {
      const { route, scope } = targets[index++]
      const { provider, model, enabled, maxConcurrency } = route
      const key = routeKey(route)
      if (!epoch.current(token)) break
      setRow(key, { text: '测试中…' })
      try {
        const { ok, durationMs, message, skipped } = await probe({ provider, model }, { scope, revision, enabled, maxConcurrency })
        if (!epoch.current(token)) return
        const text = skipped ? message : message + ' · ' + durationMs + ' ms'
        setRow(key, { ok, skipped, text })
      } catch (err) {
        if (!epoch.current(token)) return
        setRow(key, { ok: false, text: String(err) })
      }
    }
  }
  const count = Math.min(Math.max(1, concurrency), targets.length)
  await Promise.all(Array.from({ length: count }, () => worker()))
}
