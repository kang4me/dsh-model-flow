import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { providerId, routeKey, type Group, type Model, type EventRow, type Route, type Snapshot, type Pause } from './shared.js'

export type State = {
  groups: Group[]
  revision: number
  events: EventRow[]
  deadlines: Record<string, number>
  pauses: Record<string, Pause>
  cursors: Record<string, number>
  scores: Record<string, Record<string, number>>
  stats: Snapshot['stats']
}

export class InputError extends Error {}

function normalize(input: Group): Group {
  if (typeof input?.id !== 'string' || typeof input.name !== 'string' || !input.name.trim()
    || input.name.trim().length > 64
    || !['priority', 'round-robin', 'weighted-round-robin'].includes(input.strategy)) throw new InputError('调度组名称或策略无效')
  if (!Number.isInteger(input.fallbackSeconds) || input.fallbackSeconds < 1 || input.fallbackSeconds > 86400)
    throw new InputError('默认冷却时间须为 1 至 86400 秒的整数')
  if (!Array.isArray(input.routes) || !input.routes.length) throw new InputError('请至少添加一个模型')
  const seen = new Set<string>()
  const routes = input.routes.map(r => {
    if (typeof r?.provider !== 'string' || !r.provider || r.provider === providerId ||
      typeof r.model !== 'string' || !r.model || typeof r.enabled !== 'boolean')
      throw new InputError('模型信息无效，不能嵌套调度组')
    if (r.weight !== undefined && (!Number.isInteger(r.weight) || r.weight < 1 || r.weight > 100))
      throw new InputError('模型权重须为 1 至 100 的整数')
    if (seen.has(routeKey(r))) throw new InputError('同一平台的相同模型不能重复添加')
    seen.add(routeKey(r))
    return { provider: r.provider, model: r.model, enabled: r.enabled, weight: r.weight ?? 1 }
  })
  return { id: input.id, name: input.name.trim(),
    strategy: input.strategy, fallbackSeconds: input.fallbackSeconds, routes }
}

export class Store {
  state: State = { groups: [], revision: 0, events: [], deadlines: {}, pauses: {}, cursors: {}, scores: {}, stats: {} }

  static forProfile(dir: string) {
    const file = join(dir, providerId + '.json')
    const store = new Store(file)
    const legacy = join(dir, 'dsh-model-router.json')
    if (!existsSync(file) && existsSync(legacy)) {
      // Import once; never overwrite a ModelFlow profile or change the old file.
      store.persist(new Store(legacy).state)
    }
    return store
  }

  constructor(private file: string) {
    if (!existsSync(file)) return
    const data: State = JSON.parse(readFileSync(file, 'utf8'))
    if (!Number.isSafeInteger(data.revision) || !Array.isArray(data.events) || !data.deadlines || !data.cursors)
      throw new Error('模型调度文件无效，请检查 ' + file)
    this.state = { ...this.state, ...data, groups: data.groups.map(normalize) }
  }

  // Synchronous commit serializes edits and stream settlements within one Harness host.
  persist(next = this.state) {
    mkdirSync(dirname(this.file), { recursive: true })
    const temp = this.file + '.' + randomUUID() + '.tmp'
    try {
      writeFileSync(temp, JSON.stringify(next), { mode: 0o600 })
      if (existsSync(this.file)) copyFileSync(this.file, this.file + '.bak')
      renameSync(temp, this.file)
      this.state = next
    } finally {
      rmSync(temp, { force: true })
    }
  }

  release(route: Route, expected: number | string) {
    if (typeof route?.provider !== 'string' || typeof route.model !== 'string'
      || (typeof expected !== 'string' && !Number.isFinite(expected))) throw new InputError('无效的恢复请求')
    const key = routeKey(route)
    const { groups, deadlines, pauses } = this.state
    if (!groups.some(g => g.routes.some(r => routeKey(r) === key)) || (pauses[key]?.id ?? deadlines[key]) !== expected)
      throw new InputError('调度状态已更新，请确认最新状态后重试')
    // A stale click must not release a newer pause or invalidate an open group editor.
    const next = { ...this.state, deadlines: { ...deadlines }, pauses: { ...pauses } }
    delete next.deadlines[key]
    delete next.pauses[key]
    this.persist(next)
  }

  edit(revision: number, change: Group | string, models: Model[]) {
    const state = this.state
    if (revision !== state.revision) throw new InputError('调度组已被修改，请取消编辑后重试')
    const groups = state.groups.slice()
    const remove = typeof change === 'string'
    const id = remove ? change : change?.id
    const index = groups.findIndex(g => g.id === id)
    if (index < 0 && (remove || id !== '')) throw new InputError('调度组不存在')
    if (remove) {
      groups.splice(index, 1)
    } else {
      const group = normalize(change)
      if (groups.some(g => g.id !== id && g.name === group.name)) throw new InputError('调度组名称已存在')
      const allowed = new Set([...models, ...(groups[index]?.routes ?? [])].map(routeKey))
      if (group.routes.some(r => !allowed.has(routeKey(r)))) throw new InputError('模型不在当前目录中，请重新打开「添加模型」')
      if (!id) group.id = randomUUID()
      groups[index < 0 ? groups.length : index] = group
    }
    const cursors = { ...state.cursors }
    const scores = { ...state.scores }
    const stats = { ...state.stats }
    delete cursors[id]
    delete scores[id]
    if (remove) delete stats[id]
    else if (stats[id]) {
      const keep = new Set(groups[index].routes.map(routeKey))
      stats[id] = Object.fromEntries(Object.entries(stats[id]).filter(([key]) => keep.has(key)))
    }
    const events = remove ? state.events.filter(e => e.groupId !== id) : state.events
    const keys = new Set(groups.flatMap(g => g.routes.map(routeKey)))
    const pauses = Object.fromEntries(Object.entries(state.pauses).filter(([key]) => keys.has(key)))
    this.persist({ ...state, revision: revision + 1, groups, cursors, scores, stats, events, pauses })
  }
}
