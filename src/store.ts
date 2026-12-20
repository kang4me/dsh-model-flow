import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { providerId, routeKey, validSteps, type Group, type Model, type EventRow, type Route, type Pause, type Rule, type SettingsConfig, type FlowConfig, type GroupCooldown, type PausedRoute } from './shared.js'
import { filterStats, type Counters } from './stats.js'
import { errorDetail } from './history.js'

export type State = Counters & {
  groups: Group[]
  revision: number
  events: EventRow[]
  deadlines: Record<string, number>
  providerDeadlines: Record<string, number>
  pauses: Record<string, Pause>
  cursors: Record<string, number>
  scores: Record<string, Record<string, number>>
  failures: Record<string, number>
  settings: SettingsConfig
}

export class InputError extends Error {}

function normalizeSettings(input: SettingsConfig): SettingsConfig {
  if (typeof input?.adaptive !== 'boolean' || !Number.isInteger(input.firstTokenSeconds)
    || input.firstTokenSeconds < 0 || input.firstTokenSeconds > 600)
    throw new InputError('首次响应超时须为 0 至 600 的整数秒')
  const { idleSeconds } = input
  if (idleSeconds !== undefined && (!Number.isInteger(idleSeconds) || idleSeconds < 0 || idleSeconds > 600))
    throw new InputError('流式空闲超时须为 0 至 600 的整数秒')
  if (!Array.isArray(input.rules) || input.rules.length > 50) throw new InputError('最多保存 50 条规则')
  const rules = input.rules.map((r, index): Rule => {
    const label = '第 ' + (index + 1) + ' 条规则：'
    if (typeof r?.keyword !== 'string' || !r.keyword.trim() || r.keyword.trim().length > 100
      || typeof r.provider !== 'string' || r.provider.length > 256 || r.provider === providerId)
      throw new InputError(label + '请检查厂商和关键词（1–100 字）')
    const keyword = r.keyword.trim()
    if (errorDetail(keyword) !== keyword || keyword.includes('[已隐藏]') || keyword.includes('[链接已隐藏]'))
      throw new InputError(label + '请使用不含凭据、网址和报文的关键词')
    if (r.scope !== undefined && r.scope !== 'model' && r.scope !== 'provider')
      throw new InputError(label + '作用范围无效')
    const rule = { provider: r.provider.trim(), keyword, action: r.action,
      ...(r.scope !== undefined && { scope: r.scope }) }
    if (r.action === 'pause' || r.action === 'skip') return rule
    if (r.action === 'cooldown' && typeof r.seconds === 'number' && Number.isInteger(r.seconds)
      && r.seconds >= 1 && r.seconds <= 86400) return { ...rule, seconds: r.seconds }
    if (r.action === 'tomorrow' && typeof r.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(r.time))
      return { ...rule, time: r.time }
    throw new InputError(label + '请检查动作、冷却秒数或次日时间')
  })
  return { adaptive: input.adaptive, firstTokenSeconds: input.firstTokenSeconds, ...(idleSeconds !== undefined && { idleSeconds }), rules }
}

function normalize(input: Group): Group {
  if (typeof input?.id !== 'string' || typeof input.name !== 'string' || !input.name.trim()
    || input.name.trim().length > 64
    || !['priority', 'round-robin', 'weighted-round-robin'].includes(input.strategy)) throw new InputError('调度组名称或策略无效')
  if (!Number.isInteger(input.fallbackSeconds) || input.fallbackSeconds < 1 || input.fallbackSeconds > 86400)
    throw new InputError('默认冷却时间须为 1 至 86400 秒的整数')
  if (input.repeatLastCooldown !== undefined && typeof input.repeatLastCooldown !== 'boolean')
    throw new InputError('冷却阶梯结束方式无效')
  if (input.cooldownSteps !== undefined && !validSteps(input.cooldownSteps))
    throw new InputError('请设置 5 档冷却时间，每档 1 至 86400 秒，不能比前一档短')
  if (!Array.isArray(input.routes) || !input.routes.length) throw new InputError('请至少添加一个模型')
  const seen = new Set<string>()
  const routes = input.routes.map(r => {
    if (typeof r?.provider !== 'string' || !r.provider || r.provider === providerId ||
      typeof r.model !== 'string' || !r.model || typeof r.enabled !== 'boolean')
      throw new InputError('模型信息无效，不能嵌套调度组')
    if (r.weight !== undefined && (!Number.isInteger(r.weight) || r.weight < 1 || r.weight > 100))
      throw new InputError('模型权重须为 1 至 100 的整数')
    if (r.maxConcurrency !== undefined &&
      (!Number.isInteger(r.maxConcurrency) || r.maxConcurrency < 1 || r.maxConcurrency > 100))
      throw new InputError('并发限制须为 1 至 100 的整数，留空表示不限')
    if (r.reasoningEffort !== undefined && (typeof r.reasoningEffort !== 'string' || !r.reasoningEffort.trim()))
      throw new InputError('思考强度无效')
    if (seen.has(routeKey(r))) throw new InputError('同一平台的相同模型不能重复添加')
    seen.add(routeKey(r))
    return { provider: r.provider, model: r.model, enabled: r.enabled, weight: r.weight ?? 1,
      ...(r.maxConcurrency !== undefined && { maxConcurrency: r.maxConcurrency }),
      ...(r.reasoningEffort && { reasoningEffort: r.reasoningEffort }) }
  })
  return { id: input.id, name: input.name.trim(),
    strategy: input.strategy, fallbackSeconds: input.fallbackSeconds, routes,
    ...(input.repeatLastCooldown && { repeatLastCooldown: true }),
    ...(input.cooldownSteps && { cooldownSteps: [...input.cooldownSteps] }) }
}

// In-flight calls keep their prepared options; only a changed routing plan invalidates them.
export function sameRouting(a: Group, b?: Group) {
  return !!b && a.id === b.id && a.strategy === b.strategy && a.routes.length === b.routes.length &&
    a.routes.every((r, i) => {
      const other = b.routes[i]
      return r.provider === other.provider && r.model === other.model && r.enabled === other.enabled &&
        (a.strategy !== 'weighted-round-robin' || (r.weight ?? 1) === (other.weight ?? 1))
    })
}

export class Store {
  // In-flight calls do not survive a restart, so these generations stay in memory.
  private recovery = 0
  private recoveredAt = new Map<string, number>()

  recoveryVersion() { return this.recovery }

  wasRecovered(key: string, since: number) {
    return (this.recoveredAt.get(key) ?? 0) > since
  }

  state: State = {
    groups: [], revision: 0, events: [], deadlines: {}, providerDeadlines: {}, pauses: {}, cursors: {}, scores: {},
    stats: {}, daily: {}, failures: {}, settings: { adaptive: true, firstTokenSeconds: 0, rules: [] },
  }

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

  constructor(private file: string, private now = Date.now) {
    if (!existsSync(file)) return
    const data: State = JSON.parse(readFileSync(file, 'utf8'))
    if (!Number.isSafeInteger(data.revision) || !Array.isArray(data.events) || !data.deadlines || !data.cursors)
      throw new Error('模型调度文件无效，请检查 ' + file)
    // Older profiles had no row identifiers. Identical timestamps are not unique.
    for (const event of data.events) event.id ??= randomUUID()
    this.state = { ...this.state, ...data, groups: data.groups.map(normalize),
      settings: normalizeSettings(data.settings ?? this.state.settings) }
    // Legacy files only recorded the effective deadline. Keep matching rate-limit evidence.
    if (data.providerDeadlines === undefined) {
      for (const event of data.events) {
        const key = routeKey(event)
        if (event.kind === 'limit' && event.until && event.until === data.deadlines[key])
          this.state.providerDeadlines[key] = event.until
      }
    }
    Object.assign(this.state, this.routeState(this.state.groups))
  }

  private routeState(groups: Group[]) {
    const previous = new Set(this.state.groups.flatMap(g => g.routes.map(routeKey)))
    const keys = new Set(groups.flatMap(g => g.routes.map(routeKey)))
    const now = this.now()
    const deadlines: State['deadlines'] = {}
    const providerDeadlines: State['providerDeadlines'] = {}
    for (const [key, until] of Object.entries(this.state.deadlines)) {
      const upstream = this.state.providerDeadlines[key]
      // Referenced routes need expired deadlines for single-flight verification.
      // After the last reference, retain only unexpired upstream instructions.
      const linked = previous.has(key) && keys.has(key)
      if (linked) deadlines[key] = until
      else if (upstream > now) deadlines[key] = upstream
      if (upstream && (linked || upstream > now)) providerDeadlines[key] = upstream
    }
    const pauses = Object.fromEntries(Object.entries(this.state.pauses).filter(([key]) => keys.has(key)))
    const failures = Object.fromEntries(Object.entries(this.state.failures).filter(([key]) => keys.has(key)))
    return { deadlines, providerDeadlines, pauses, failures }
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

  private checkRevision(revision: number) {
    if (revision !== this.state.revision) throw new InputError('配置已被修改，请重新打开后重试')
  }

  saveSettings(revision: number, input: SettingsConfig, cooldown?: GroupCooldown) {
    this.checkRevision(revision)
    const settings = normalizeSettings(input)
    const failures = settings.adaptive ? this.state.failures : {}
    const groups = this.state.groups.slice()
    if (cooldown !== undefined) {
      const index = groups.findIndex(g => g.id === cooldown?.id)
      if (index < 0) throw new InputError('调度组不存在')
      const current = groups[index]
      groups[index] = normalize({ ...current, fallbackSeconds: cooldown.fallbackSeconds,
        repeatLastCooldown: cooldown.repeatLastCooldown === undefined ? current.repeatLastCooldown : cooldown.repeatLastCooldown,
        cooldownSteps: cooldown.cooldownSteps === undefined ? current.cooldownSteps : cooldown.cooldownSteps })
    }
    this.persist({ ...this.state, revision: revision + 1, settings, groups, failures })
  }

  importConfig(revision: number, input: FlowConfig, models: Model[]) {
    this.checkRevision(revision)
    if (input?.version !== 1 || !Array.isArray(input.groups)) throw new InputError('无法识别的 ModelFlow 配置')
    const settings = normalizeSettings(input.settings)
    const groups = this.state.groups.slice()
    const names = new Set(groups.map(g => g.name))
    const allowed = new Set(models.map(routeKey))
    for (const item of input.groups) {
      const group = normalize({ ...item, id: randomUUID() })
      if (names.has(group.name)) throw new InputError('调度组重名：' + group.name + '，请更名后再导入')
      if (group.routes.some(r => !allowed.has(routeKey(r))))
        throw new InputError('「' + group.name + '」含当前目录没有的模型，请先在 Harness 中配置')
      names.add(group.name)
      groups.push(group)
    }
    // Never accept external IDs, credentials, counters, history or runtime state.
    const routes = this.routeState(groups)
    this.persist({ ...this.state, ...routes, revision: revision + 1, settings, groups,
      failures: settings.adaptive ? routes.failures : {} })
  }

  deleteEvents(revision: number, groupId: string, ids: string[]) {
    this.checkRevision(revision)
    if (!this.state.groups.some(g => g.id === groupId)) throw new InputError('调度组不存在')
    if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== 'string' || !id))
      throw new InputError('请选择要删除的记录')
    // History changes independently of configuration. Never delete a row merged after confirmation opened.
    const selected = new Set(ids)
    const events = this.state.events.filter(e => e.groupId !== groupId || !selected.has(e.id))
    if (selected.size !== ids.length || this.state.events.length - events.length !== ids.length)
      throw new InputError('记录已更新，本次未删除。请关闭后重新选择。')
    this.persist({ ...this.state, events })
  }

  resetStats(revision: number, id: string) {
    this.checkRevision(revision)
    if (!this.state.groups.some(g => g.id === id)) throw new InputError('调度组不存在')
    this.persist({ ...this.state, ...filterStats(this.state, id) })
  }

  release(route: Route, expected: number | string) {
    this.releaseChecked([{ ...route, expected }])
  }

  batchRelease(items: PausedRoute[]) {
    if (!Array.isArray(items) || !items.length || items.some(item => typeof item?.expected !== 'string'))
      throw new InputError('请选择已暂停的模型')
    this.releaseChecked(items)
  }

  private releaseChecked(items: (Route & { expected: number | string })[]) {
    const { groups, deadlines, pauses, failures } = this.state
    const configured = new Set(groups.flatMap(g => g.routes.map(routeKey)))
    const next = { ...this.state, deadlines: { ...deadlines }, providerDeadlines: { ...this.state.providerDeadlines },
      pauses: { ...pauses }, failures: { ...failures } }
    for (const item of items) {
      if (typeof item.provider !== 'string' || typeof item.model !== 'string'
        || (typeof item.expected !== 'string' && !Number.isFinite(item.expected))) throw new InputError('无效的恢复请求')
      const key = routeKey(item)
      if (!configured.has(key) || (next.pauses[key]?.id ?? next.deadlines[key]) !== item.expected)
        throw new InputError('调度状态已更新，请确认最新状态后重试')
      delete next.deadlines[key]
      delete next.providerDeadlines[key]
      delete next.pauses[key]
      delete next.failures[key]
    }
    this.persist(next)
    const version = ++this.recovery
    for (const item of items) this.recoveredAt.set(routeKey(item), version)
  }

  reorder(revision: number, ids: string[]) {
    this.checkRevision(revision)
    const byId = new Map(this.state.groups.map(group => [group.id, group]))
    if (!Array.isArray(ids) || ids.length !== byId.size || new Set(ids).size !== byId.size ||
      ids.some(id => !byId.has(id))) throw new InputError('调度组顺序无效，请重新选择')
    this.persist({ ...this.state, revision: revision + 1, groups: ids.map(id => byId.get(id)!) })
  }

  edit(revision: number, change: Group | string, models: Model[]) {
    const state = this.state
    this.checkRevision(revision)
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
    if (remove || (index >= 0 && !sameRouting(state.groups[index], groups[index]))) {
      delete cursors[id]
      delete scores[id]
    }
    const keep = remove || index < 0 ? undefined : new Set(groups[index].routes.map(routeKey))
    const counters = filterStats(state, id, keep)
    const events = remove ? state.events.filter(e => e.groupId !== id) : state.events
    this.persist({ ...state, ...counters, ...this.routeState(groups), revision: revision + 1, groups, cursors, scores, events })
  }
}
