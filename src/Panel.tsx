import { useEffect, useRef, useState } from 'react'
import { GroupName } from './GroupName.js'
import { Settings } from './Settings.js'
import { BatchRelease } from './BatchRelease.js'
import { effortName, EffortSelect, useEfforts } from './Effort.js'
import { useRouteDrag } from './useRouteDrag.js'
import { addStats, defaultSteps, pauseLabels, routeKey,
  type EventRow, type Candidate, type Group, type Model, type Route, type RouteStats, type RouterApi, type Snapshot, type Status } from './shared.js'
import './panel.css'

const blank: Group = { id: '', name: '', strategy: 'priority', fallbackSeconds: defaultSteps[0], routes: [] }
const outcomes = { success: '调用成功', limit: '限流', error: '调用失败', aborted: '已取消' }
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const label = (r: Route) => r.provider + ' / ' + r.model

const invalidWeight = (n = 1) => !Number.isInteger(n) || n < 1 || n > 100

function countdown(ms: number) {
  const s = Math.ceil(ms / 1000)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':')
}

function State({ status, enabled, missing, next, release }: {
  next: boolean
  status?: Status; enabled: boolean; missing?: string; release: (expected: number | string) => void
}) {
  const [now, setNow] = useState(Date.now)
  const until = status?.until
  useEffect(() => {
    if (!until) return
    setNow(Date.now())
    if (until <= Date.now()) return
    const timer = setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= until) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [until])
  const failures = status?.failures ? '连续失败 ' + status.failures + ' 次' : ''
  const pause = status?.pause
  if (pause) return <>
    <span className="mf-warn">{pauseLabels[pause.reason]}
      <small>{!enabled ? '已禁用' : missing || '已暂停'}</small>
    </span>
    <button className="mf-release" title="修复后恢复所有组中此厂商和模型的调度，不会立即发送请求"
      onClick={() => release(pause.id)}>恢复调度</button>
  </>
  if (until && until > now) return <>
    <span className="mf-warn" title={new Date(until).toLocaleString('zh-CN')}>
      冷却 {countdown(until - now)}
      <small title={status?.error}>{!enabled ? '已禁用' : missing || failures || status?.error || clock.format(until) + ' 恢复'}</small>
    </span>
    <button className="mf-release" title="解除所有组中此厂商和模型的本地冷却，不保证下次调用成功"
      onClick={() => release(until)}>解除冷却</button>
  </>
  if (!enabled) return <span>已禁用</span>
  if (missing) return <span className="mf-warn">{missing}</span>
  if (status?.active) return <span className="mf-active">使用中 × {status.active}{next && ' · 下一位'}</span>
  if (until) return <span className="mf-warn">待验证{next && ' · 下一位'}{failures && <small>{failures}</small>}</span>
  return <span className="mf-ok">{next ? '下一位' : '可用'}</span>
}

function Identity({ route, model }: { route: Route; model?: Model }) {
  const provider = model?.providerName || route.provider
  return <div className="mf-id" title={label(route)}>
    <strong>{provider}{provider !== route.provider && <small> · {route.provider}</small>}</strong>
    <span title={model?.name}>{route.model}</span>
  </div>
}

function Picker({ models, routes, add, refresh, loading }: {
  models: Model[]; routes: Candidate[]; add: (items: Candidate[]) => void; refresh: () => void; loading: string
}) {
  const [query, setQuery] = useState('')
  const [open, setOpen] = useState(false)
  const anchor = useRef<HTMLDivElement>(null)
  const trigger = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    function outside(e: Event) {
      if (anchor.current && !e.composedPath().includes(anchor.current)) setOpen(false)
    }
    function escape(e: KeyboardEvent) {
      if (e.key !== 'Escape') return
      e.stopPropagation()
      setOpen(false)
      trigger.current?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusin', outside, true)
    document.addEventListener('keydown', escape, true)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusin', outside, true)
      document.removeEventListener('keydown', escape, true)
    }
  }, [open])

  const terms = query.toLowerCase().trim().split(/\s+/)
  const selected = new Set(routes.map(routeKey))
  const vendors = new Map<string, Model[]>()
  const seen = new Set<string>()
  if (open && !loading) for (const m of models) {
    const text = [m.provider, m.providerName, m.model, m.name].join(' ').toLowerCase()
    if (!terms.every(term => text.includes(term))) continue
    if (seen.has(routeKey(m))) continue
    seen.add(routeKey(m))
    const list = vendors.get(m.provider)
    if (list) list.push(m)
    else vendors.set(m.provider, [m])
  }
  return <div className="mf-add" ref={anchor}>
    <button ref={trigger} aria-expanded={open} aria-haspopup="dialog"
      onClick={() => { if (!open) refresh(); setQuery(''); setOpen(!open) }}>＋ 添加模型</button>
    {open && <div className="mf-picker" role="dialog" aria-label="添加模型">
      <input autoFocus type="search" aria-label="搜索模型" placeholder="搜索厂商或模型"
        value={query} onChange={e => setQuery(e.target.value)} />
      <div className="mf-options">
        {!vendors.size && <p role="status">{loading || (models.length ? '没有匹配的模型' : '请先在 Harness 中配置模型。')}</p>}
        {Array.from(vendors, ([provider, entries]) => {
          const name = entries[0].providerName || provider
          const remaining = entries.filter(m => !selected.has(routeKey(m)))
          const addModels = (items: Model[]) => add(items.map(m => ({ provider, model: m.model, enabled: true })))
          return <div role="group" aria-label={name} key={provider}>
            <div className="mf-vendor">
              <div><strong>{name}</strong>{name !== provider && <small>{provider}</small>}</div>
              {entries.length > 1 && <button title="添加此厂商下匹配的所有未选模型"
                disabled={!remaining.length} onClick={() => addModels(remaining)}>
                {remaining.length ? '全部添加 ' + remaining.length : '已全部添加'}
              </button>}
            </div>
            {entries.map(m => {
              const added = selected.has(routeKey(m))
              return <button key={m.model} disabled={added} title={m.name}
                onClick={() => addModels([m])}>
                <span>{m.model}</span><small>{added ? '已添加' : '添加'}</small>
              </button>
            })}
          </div>
        })}
      </div>
    </div>}
  </div>
}

const pageSize = 6
const isError = (e: Pick<EventRow, 'kind'>) => e.kind === 'limit' || e.kind === 'error'

const zero: RouteStats = { calls: 0, success: 0, limited: 0, errors: 0, aborted: 0, durationMs: 0 }
const metrics = ['调用', '成功', '成功率', '平均耗时', '平均首字', '成功全程', '限流', '其他失败', '取消', '输入 Token', '输出 Token', '总 Token']
const periods = [['stats', '累计'], ['today', '今日'], ['week', '近 7 天']] as const
const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 })

function counts(s: RouteStats) {
  const completed = s.calls - s.aborted
  const values = [s.calls, s.success, completed ? percent.format(s.success / completed) : '—',
    completed ? Math.round(s.durationMs / completed) + ' ms' : '—',
    s.firstTokenCount ? Math.round(s.firstTokenMs! / s.firstTokenCount) + ' ms' : '—',
    s.timedSuccesses ? Math.round(s.successMs! / s.timedSuccesses) + ' ms' : '—',
    s.limited, s.errors, s.aborted,
    s.inputTokens ?? '—', s.outputTokens ?? '—', s.totalTokens ?? '—']
  return metrics.map((name, i) => <td key={name} data-label={name}>{values[i]}</td>)
}

function lastSuccess(s?: RouteStats) {
  if (s?.lastSuccessAt === undefined) return null
  const date = new Date(s.lastSuccessAt)
  return <small className="mf-last" title={date.toLocaleString('zh-CN')}>
    最近成功 {date.getMonth() + 1}/{date.getDate()} {clock.format(date)} · 思考 {effortName(s.lastSuccessEffort ?? '')}
  </small>
}

function History({ group, data, models, events, locked, onRule, onReset }: {
  group: Group; data: Snapshot; models: Map<string, Model>; events: EventRow[]; locked: boolean
  onRule: (event: EventRow) => void; onReset: (revision: number) => Promise<void>
}) {
  const [period, setPeriod] = useState<typeof periods[number][0]>('stats')
  const [resetRevision, setResetRevision] = useState<number>()
  const [resetError, setResetError] = useState('')
  const stats = data[period][group.id] ?? {}
  const { routes } = group
  const [showStats, setShowStats] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(true)
  const [page, setPage] = useState(0)
  const errors = events.filter(isError)
  const rows = onlyErrors ? errors : events
  const pages = Math.ceil((showStats ? routes : rows).length / pageSize)
  const current = Math.min(page, Math.max(0, pages - 1))

  const start = current * pageSize
  const total = Object.values(stats).reduce(addStats, { ...zero })

  return <section className="mf-history">
    <div className="mf-bar">
      <div className="mf-views" role="group" aria-label="调用数据">
        <button aria-pressed={!showStats} onClick={() => { setShowStats(false); setResetRevision(undefined); setPage(0) }}>调用记录</button>
        <button aria-pressed={showStats} onClick={() => { setShowStats(true); setPage(0) }}>调用统计</button>
      </div>
      {!showStats && <div className="mf-options-mode" role="group" aria-label="记录筛选">
        <button aria-pressed={onlyErrors} onClick={() => { setOnlyErrors(true); setPage(0) }}>异常 {errors.length}</button>
        <button aria-pressed={!onlyErrors} onClick={() => { setOnlyErrors(false); setPage(0) }}>全部 {events.length}</button>
      </div>}
      {showStats && <>
        <div className="mf-options-mode" role="group" aria-label="统计范围">
          {periods.map(([key, text]) => <button key={key} aria-pressed={period === key}
            onClick={() => { setPeriod(key); setPage(0) }}>{text}</button>)}
        </div>
        <button className="mf-plain" disabled={locked || resetRevision !== undefined || !data.stats[group.id]}
          onClick={() => { setResetError(''); setResetRevision(data.revision) }}>重置统计</button>
      </>}
      {pages > 1 && <div className="mf-pages">
        <button aria-label="上一页" disabled={!current} onClick={() => setPage(current - 1)}>‹</button>
        <small>{current + 1} / {pages}</small>
        <button aria-label="下一页" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>›</button>
      </div>}
    </div>
    {showStats && <>
      {resetRevision !== undefined && <div className="mf-bar mf-confirm">
        <span>清空“{group.name}”所有时段的统计？调用记录和调度状态不变。</span>
        <button disabled={locked} onClick={() => setResetRevision(undefined)}>取消</button>
        <button disabled={locked} className="mf-error" onClick={async () => {
          try { await onReset(resetRevision); setResetRevision(undefined) }
          catch (err) { setResetError(String(err)) }
        }}>确认重置</button>
        {resetError && <span role="alert" className="mf-error">{resetError}</span>}
      </div>}
      <small>平均耗时含失败，不含取消。首字按首次有效输出统计，成功全程仅计成功请求。无数据时显示 —。</small>
      <table className="mf-stats" aria-label="调用统计">
        <thead><tr><th>厂商 / 模型</th>{metrics.map(name => <th key={name}>{name}</th>)}</tr></thead>
        <tbody>
          <tr><th scope="row">本组合计{lastSuccess(total)}</th>{counts(total)}</tr>
          {routes.slice(start, start + pageSize).map(r => {
            const key = routeKey(r)
            return <tr key={key}>
              <th scope="row" title={label(r)}>{models.get(key)?.providerName || r.provider} · {r.model}{lastSuccess(stats[key])}</th>
              {counts(stats[key] ?? zero)}
            </tr>
          })}
        </tbody>
      </table>
    </>}
    {!showStats && !rows.length && <p>{onlyErrors ? '暂无异常记录' : '暂无调用记录'}</p>}
    {!showStats && rows.slice(start, start + pageSize).map(e => {
      const key = e.at + ':' + routeKey(e) + ':' + e.kind
      const row = <>
        <time title={new Date(e.at).toLocaleString('zh-CN')}>{clock.format(e.at)}</time>
        <span title={label(e) + (e.next ? ' → ' + label(e.next) : '')}>
          {models.get(routeKey(e))?.providerName || e.provider}
          <small> · {e.model}</small>
          {e.next && <> → {models.get(routeKey(e.next))?.providerName || e.next.provider}
            {e.model !== e.next.model && <small> · {e.next.model}</small>}</>}
          {e.reasoningEffort !== undefined && <small> · 思考 {effortName(e.reasoningEffort)}</small>}
          {!!e.count && <small className="mf-count">× {e.count}</small>}
        </span>
        <span className={e.next || e.kind === 'limit' ? 'mf-warn' : e.kind === 'error' ? 'mf-error' : ''}>
          {e.next ? '已切换' : outcomes[e.kind]} {e.code}
          {e.pause && <small> · {pauseLabels[e.pause]}，已暂停</small>}
          {e.until && <small title={new Date(e.until).toLocaleString('zh-CN')}> · {clock.format(e.until)} 再试</small>}
        </span>
      </>
      if (!isError(e)) return <div className="mf-event" key={key}>{row}</div>
      return <details key={key}>
        <summary className="mf-event">{row}<span className="mf-view"><span>查看详情</span><span>收起详情</span></span></summary>
        <pre>{e.detail || (e.code || '错误') + ' · 旧记录未保存报错原文'}</pre>
        <div className="mf-bar mf-detail">
          {!!e.trace?.length && <strong>最近一次调度 · 切换 {e.trace.length - 1} 次{e.elapsedMs != null && ' · ' + e.elapsedMs + ' ms'}</strong>}
          {e.rule && <small>命中规则：{e.rule} · {e.providerScope ? '当前厂商' : '当前模型'}</small>}
          <button disabled={locked} onClick={() => onRule(e)}>添加为规则</button>
        </div>
        {e.trace?.map((step, i) => <div key={i} className="mf-step">
          <small>{i + 1}.</small>
          <span title={label(step)}>{models.get(routeKey(step))?.providerName || step.provider} · {step.model}
            {step.reasoningEffort !== undefined && <small> · 思考 {effortName(step.reasoningEffort)}</small>}
            {step.firstTokenMs !== undefined && <small> · 首字 {step.firstTokenMs} ms</small>}
          </span>
          <span className={isError(step) ? 'mf-warn' : ''}>{outcomes[step.kind]} {step.code}</span>
          <small>{step.durationMs} ms</small>
        </div>)}
      </details>
    })}
  </section>
}

export function Panel({ api }: { api: RouterApi }) {
  const [data, setData] = useState<Snapshot>()
  const [id, setId] = useState('')
  const [draft, setDraft] = useState<{ group: Group; revision: number }>()
  const [settings, setSettings] = useState<{ seed?: EventRow }>()
  const [probe, setProbe] = useState<{ key: string; text?: string; ok?: boolean }>()
  const [catalogVersion, setCatalogVersion] = useState(0)
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [readError, setReadError] = useState('')
  const [error, setError] = useState('')
  const [toast, setToast] = useState<{ at: number; text: string }>()
  const drag = useRouteDrag(move)
  const request = useRef(0)
  const catalogRequest = useRef(0)
  const [catalogMessage, setCatalogMessage] = useState('')

  async function refreshCatalog() {
    const seq = ++request.current
    catalogRequest.current = seq
    setCatalogMessage('正在读取最新模型…')
    try {
      const result = await api.read(true)
      if (seq !== request.current) return
      setData(result)
      setCatalogVersion(v => v + 1)
      setReadError('')
      setCatalogMessage('')
    } catch {
      if (seq === request.current) setCatalogMessage('读取失败，请重新打开「添加模型」。')
    } finally {
      if (catalogRequest.current === seq) catalogRequest.current = 0
    }
  }

  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(undefined), 2500)
    return () => clearTimeout(timer)
  }, [toast])

  useEffect(() => {
    if (busy) return
    let reading = false
    async function poll() {
      if (reading || catalogRequest.current || document.hidden) return
      reading = true
      const seq = ++request.current
      try {
        const snapshot = await api.read(false)
        if (seq === request.current) {
          setData(snapshot)
          setReadError('')
        }
      } catch (err) {
        if (seq === request.current) setReadError(String(err))
      } finally {
        reading = false
      }
    }
    void poll()
    const timer = setInterval(poll, 3000)
    return () => { clearInterval(timer); request.current++ }
  }, [api, busy])

  const groups = data?.groups ?? []
  const group = draft?.group ?? groups.find(g => g.id === id) ?? groups[0] ?? blank
  const saved = groups.find(g => g.id === group.id)
  const { routes } = group
  const models = new Map(data?.models.map(m => [routeKey(m), m]))
  const events = data?.events.filter(e => e.groupId === group.id) ?? []
  const recent = events.find(e => e.kind === 'success')
  const paused = routes.filter(r => r.enabled && data?.status[routeKey(r)]?.pause).length
  const cooling = routes.filter(r => r.enabled && (data?.status[routeKey(r)]?.until ?? 0) > Date.now()).length
  const conflict = draft && draft.revision !== data?.revision
  const locked = busy || !!draft
  const testing = probe && !probe.text
  const efforts = useEfforts(api, routes.filter(r => models.has(routeKey(r))), catalogVersion)
  const next = saved && data?.preview?.[saved.id]
  const rotating = group.strategy !== 'priority'
  const weighted = group.strategy === 'weighted-round-robin'
  const invalidWeights = weighted && routes.some(r => invalidWeight(r.weight))

  function change(patch: Partial<Group>) {
    const next = { ...group, ...patch }
    if (saved && !conflict && JSON.stringify(next) === JSON.stringify(saved)) setDraft(undefined)
    else setDraft({ group: next, revision: draft?.revision ?? data!.revision })
    setToast(undefined)
    setError('')
    setDeleting(false)
  }

  function duplicate() {
    const prefix = group.name.slice(0, 54).trimEnd() + ' 副本'
    let name = prefix
    for (let i = 2; groups.some(g => g.name === name); i++) name = prefix + ' ' + i
    change({ id: '', name })
  }

  function setStrategy(strategy: Group['strategy']) {
    if (strategy === group.strategy) return
    if (!invalidWeights) return change({ strategy })
    // Invalid edits must not block saving after the weight fields are hidden.
    const previous = new Map(saved?.routes.map(r => [routeKey(r), r.weight]))
    change({ strategy, routes: routes.map(r => invalidWeight(r.weight)
      ? { ...r, weight: previous.get(routeKey(r)) ?? 1 } : r) })
  }

  function updateRoute(i: number, patch: Partial<Candidate>) {
    change({ routes: routes.map((r, j) => i === j ? { ...r, ...patch } : r) })
  }

  function select(next: string) {
    setId(next)
    setDraft(undefined)
    setDeleting(false)
    setError('')
  }

  async function testRoute({ provider, model }: Route) {
    const pending = { key: routeKey({ provider, model }) }
    setProbe(pending)
    try {
      const result = await api.probe({ provider, model })
      const message = result.ok ? '测试成功' : result.message
      setProbe({ ...pending, ok: result.ok, text: message + ' · ' + result.durationMs + ' ms' })
    } catch (err) {
      setProbe({ ...pending, ok: false, text: String(err) })
    }
  }

  async function applyUpdate(update: Promise<Snapshot>, message: string) {
    setBusy(true)
    request.current++
    try {
      setData(await update)
      setReadError('')
      setError('')
      setToast({ at: Date.now(), text: message })
    } finally {
      setBusy(false)
    }
  }

  async function run(action: 'save' | 'remove' | { route: Route; expected: number | string }) {
    setBusy(true)
    request.current++
    setError('')
    try {
      const result = action === 'save' ? await api.save({ ...group, name: group.name.trim() }, draft!.revision)
        : action === 'remove' ? await api.remove(group.id, data!.revision)
        : await api.release(action.route, action.expected)
      setData(result)
      setReadError('')
      if (action === 'save') select(group.id || result.groups.at(-1)!.id)
      if (action === 'remove') select('')
      const text = action === 'save' ? '调度组已保存' : action === 'remove' ? '调度组已删除'
        : typeof action.expected === 'string' ? '已解除暂停' : '本地冷却已解除'
      setToast({ at: Date.now(), text })
    } catch (err) {
      setToast(undefined)
      setError(String(err))
    } finally {
      setBusy(false)
    }
  }

  function move(from: number, to: number) {
    if (from === to) return
    const next = routes.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    change({ routes: next })
  }

  return <div className="dsh-mf">
    {toast && <div className="mf-toast-layer" key={toast.at}>
      <div className="mf-toast" role="status">
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden>
          <path d="M3 8l3.2 3.3L13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        {toast.text}
      </div>
    </div>}
    {data && settings && <Settings data={data} group={saved} seed={settings.seed} onClose={() => setSettings(undefined)}
      onSave={(config, revision, cooldown) => applyUpdate(api.saveSettings(config, revision, cooldown), '设置已保存')}
      onImport={(config, revision) => applyUpdate(api.importConfig(config, revision), '配置已导入')} />}
    <main>
      <div className="mf-bar mf-head">
        <h1>模型调度 <small>ModelFlow</small></h1>
        {draft && <>
          <button disabled={busy} aria-label="取消编辑" onClick={() => select(id)}>取消<span>编辑</span></button>
          <button className="mf-primary" aria-label="保存更改"
            disabled={busy || conflict || !group.name.trim() || !routes.length || invalidWeights}
            onClick={() => run('save')}>保存<span>更改</span></button>
        </>}
        {!!groups.length && <button disabled={locked} aria-label="新建调度组" title="新建调度组"
          onClick={() => change(blank)}>＋<span> 新建调度组</span></button>}
        <button className="mf-plain mf-gear" aria-label="设置" title={draft ? '请先保存或取消编辑' : '设置'}
          disabled={!data || locked} onClick={() => setSettings({})}>
          <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7"
            strokeLinejoin="round" aria-hidden>
            <circle cx="12" cy="12" r="3.3" />
            <path d="M10 2h4l.7 2.5 2.4 1.4 2.5-.7 2 3.5-1.9 1.9v2.8l1.9 1.9-2 3.5-2.5-.7-2.4 1.4L14 22h-4l-.7-2.5-2.4-1.4-2.5.7-2-3.5 1.9-1.9v-2.8L2.4 8.7l2-3.5 2.5.7 2.4-1.4z" />
          </svg>
        </button>
      </div>

      {!data && !readError && <p>正在读取模型…</p>}
      {readError && <p role="alert" className="mf-error">读取失败：{readError}</p>}
      {!!data?.unavailable.length && <p className="mf-warn">暂时无法读取：{data.unavailable.join('、')}</p>}
      {data && <fieldset disabled={busy}>
        <div className="mf-fields">
          <GroupName key={group.id} group={group} groups={groups} locked={!!draft && !!group.id}
            rename={name => change({ name })} select={select} />
          <div className="mf-options-mode" role="group" aria-label="调度策略">
            <button title="从上到下，冷却结束自动回切" aria-pressed={!rotating}
              onClick={() => setStrategy('priority')}>优先级</button>
            <button title="轮换调用，跳过冷却中的模型" aria-pressed={rotating}
              onClick={() => !rotating && setStrategy('round-robin')}>轮询</button>
          </div>
          <label className="mf-weight-toggle" aria-hidden={!rotating}>
            <input type="checkbox" role="switch" disabled={!rotating} checked={weighted}
              onChange={e => setStrategy(e.target.checked ? 'weighted-round-robin' : 'round-robin')} />
            自定义权重
          </label>
          <div className="mf-bar mf-manage">
            <button className="mf-plain" disabled={locked || !saved} title="复制为新组，保存后生效" onClick={duplicate}>复制组</button>
            <button className="mf-plain" disabled={locked || !saved} onClick={() => setDeleting(!deleting)}>删除组</button>
          </div>
        </div>
        {deleting && <div className="mf-bar mf-confirm">
          <span>删除“{group.name}”？此操作无法撤销。</span>
          <button onClick={() => setDeleting(false)}>取消</button>
          <button className="mf-error" onClick={() => run('remove')}>确认删除</button>
        </div>}

        <div className="mf-bar mf-heading">
          <h2>候选模型 <small>{routes.length}</small></h2>
          {(next || recent || cooling > 0 || paused > 0) && <div className="mf-summary">
            {next && <small className="mf-active" title={'按已保存的策略预估，实际以调用时为准：' + label(next)}>
              预计下次：{models.get(routeKey(next))?.providerName || next.provider}
            </small>}
            {!!paused && <small className="mf-warn">{paused} 个已暂停</small>}
            {!!cooling && <small className="mf-warn">{cooling} 个冷却中</small>}
            {recent && <small>最近成功：{models.get(routeKey(recent))?.providerName || recent.provider}</small>}
          </div>}
          <BatchRelease data={data} locked={locked}
            onRelease={items => applyUpdate(api.batchRelease(items), '已恢复 ' + items.length + ' 个模型')} />
          <Picker key={group.id} models={data.models} routes={routes} refresh={refreshCatalog} loading={catalogMessage}
            add={items => change({ routes: [...routes, ...items] })} />
        </div>
        {!routes.length && <p>请添加至少一个模型。仅选择可以接收当前会话内容的平台。</p>}
        <ol key={group.id} ref={drag.listRef} aria-label="候选模型" className={drag.source !== null ? 'mf-dragging' : ''}>
          {routes.map((r, i) => {
            const key = routeKey(r)
            return <li key={key} className={drag.rowClass(i)}>
              <span className="mf-grip" title="拖动排序，按 Esc 取消" {...drag.handleProps(i)}>⠿ {i + 1}</span>
              <div className="mf-model">
                <Identity route={r} model={models.get(key)} />
                <EffortSelect route={r} choices={models.has(key) ? efforts[key] : undefined}
                  change={reasoningEffort => updateRoute(i, { reasoningEffort })} />
              </div>
              <div className="mf-status">
                <State status={data.status[key]} enabled={r.enabled} next={!!next && routeKey(next) === key}
                  missing={models.has(key) ? undefined : data.unavailable.includes(r.provider) ? '目录不可用' : '目录无此模型'}
                  release={expected => run({ route: { provider: r.provider, model: r.model }, expected })} />
              </div>
              <div className="mf-actions">
                {weighted && <label className="mf-weight" title="权重 1–100">权重
                  <input type="number" min={1} max={100} step={1} aria-label={'权重 ' + label(r)}
                    aria-invalid={invalidWeight(r.weight)} value={Number.isNaN(r.weight) ? '' : r.weight ?? 1}
                    onChange={e => updateRoute(i, { weight: e.currentTarget.valueAsNumber })} />
                </label>}
                <button className="mf-probe" aria-label={'测试 ' + label(r)} disabled={testing || !models.has(key)}
                  title="发送一次最小测试请求，消耗少量配额。不携带会话，不改变调度状态和统计。"
                  onClick={() => testRoute(r)}>测试</button>
                <input type="checkbox" role="switch" aria-label={'启用 ' + label(r)} checked={r.enabled}
                  onChange={() => updateRoute(i, { enabled: !r.enabled })} />
                <button disabled={!i} title="上移" aria-label={'上移 ' + label(r)} onClick={() => move(i, i - 1)}>↑</button>
                <button disabled={i === routes.length - 1} title="下移" aria-label={'下移 ' + label(r)} onClick={() => move(i, i + 1)}>↓</button>
                <button title="移除" aria-label={'移除 ' + label(r)} onClick={() => change({ routes: routes.filter((_, j) => i !== j) })}>×</button>
              </div>
              {probe?.key === key && <div className="mf-probe-result" role="status">
                {probe.text ? <>
                  <span className={probe.ok ? 'mf-active' : 'mf-error'}>{probe.text}</span>
                  <button className="mf-plain" aria-label="关闭测试结果" onClick={() => setProbe(undefined)}>×</button>
                </> : '测试中…'}
              </div>}
            </li>
          })}
        </ol>
        {invalidWeights && <p className="mf-warn">权重须为 1 至 100 的整数。</p>}
        {conflict && <p role="alert" className="mf-warn">调度组已在别处更新，请取消编辑后重新修改。</p>}
        {error && <p role="alert" className="mf-error">{error}</p>}
      </fieldset>}

      {data && saved && <History key={group.id} events={events} models={models} data={data} group={saved}
        locked={locked} onRule={seed => setSettings({ seed })}
        onReset={revision => applyUpdate(api.resetStats(saved.id, revision), '本组统计已重置')} />}
    </main>
  </div>
}
