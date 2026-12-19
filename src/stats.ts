import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { addStats, routeKey, type EventRow, type RouteStats, type Stats } from './shared.js'

type Usage = Extract<StreamChunk, { type: 'usage' }>['usage']
export type Counters = { stats: Stats; daily: Record<string, Stats> }

// Local calendar days, not rolling 24-hour intervals (also works across DST).
function day(at: number, offset = 0) {
  const d = new Date(at)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + offset).getTime()
}

function increment(stats: Stats, id: string, key: string, delta: RouteStats) {
  const group = stats[id] ??= {}
  if (group[key]) addStats(group[key], delta)
  else group[key] = { ...delta }
}

export function countAttempt(state: Counters, event: EventRow, elapsed: number, usage?: Usage) {
  const delta: RouteStats = {
    calls: 1, success: Number(event.kind === 'success'), limited: Number(event.kind === 'limit'),
    errors: Number(event.kind === 'error'), aborted: Number(event.kind === 'aborted'),
    durationMs: event.kind === 'aborted' ? 0 : elapsed,
  }
  if (event.kind !== 'aborted' && event.firstTokenMs !== undefined) {
    delta.firstTokenMs = event.firstTokenMs
    delta.firstTokenCount = 1
  }
  if (event.kind === 'success') {
    delta.successMs = elapsed
    delta.timedSuccesses = 1
    delta.lastSuccessAt = event.at
    delta.lastSuccessEffort = event.reasoningEffort ?? ''
  }
  if (usage) {
    // Harness reports cache reads/writes separately from uncached input.
    delta.inputTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)
    delta.outputTokens = usage.outputTokens
    delta.totalTokens = usage.totalTokens ?? delta.inputTokens + delta.outputTokens
  }
  const key = routeKey(event)
  const start = day(event.at, -6)
  for (const date of Object.keys(state.daily)) if (Number(date) < start) delete state.daily[date]
  increment(state.stats, event.groupId, key, delta)
  increment(state.daily[day(event.at)] ??= {}, event.groupId, key, delta)
}

export function recentStats({ daily }: Counters, now: number) {
  const week: Stats = {}
  for (let i = 0; i < 7; i++) {
    for (const [id, group] of Object.entries(daily[day(now, -i)] ?? {}))
      for (const [key, row] of Object.entries(group)) increment(week, id, key, row)
  }
  return { today: daily[day(now)] ?? {}, week }
}

// Only remove counters for the edited group. Keep other groups' history intact.
export function filterStats({ stats, daily }: Counters, id: string, keep?: Set<string>): Counters {
  function filter(values: Stats) {
    if (!values[id]) return values
    const next = { ...values }
    if (keep) next[id] = Object.fromEntries(Object.entries(values[id]).filter(([key]) => keep.has(key)))
    else delete next[id]
    return next
  }
  return { stats: filter(stats), daily: Object.fromEntries(Object.entries(daily).map(([date, values]) => [date, filter(values)])) }
}
