import { useEffect, useRef, useState } from 'react'
import { GroupName } from './GroupName.js'
import { useRouteDrag } from './useRouteDrag.js'
import { routeKey, type EventRow, type Candidate, type Group, type Model, type Route, type RouterApi, type Snapshot, type Status } from './shared.js'
import './panel.css'

const blank: Group = { id: '', name: '', strategy: 'priority', fallbackSeconds: 60, routes: [] }
const outcomes = { success: '调用成功', limit: '限流', error: '调用失败', aborted: '已取消' }
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const label = (r: Route) => r.provider + ' / ' + r.model

function countdown(ms: number) {
  const s = Math.ceil(ms / 1000)
  return [Math.floor(s / 3600), Math.floor(s / 60) % 60, s % 60].map(n => String(n).padStart(2, '0')).join(':')
}

function State({ status, enabled, missing }: { status?: Status; enabled: boolean; missing: boolean }) {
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
  if (!enabled) return <span>已禁用</span>
  if (missing) return <span className="mf-warn">目录不可用</span>
  if (until && until > now) return <span className="mf-warn" title={new Date(until).toLocaleString('zh-CN')}>
    冷却 {countdown(until - now)}
    <small>{status?.error || clock.format(until) + ' 恢复'}</small>
  </span>
  if (status?.active) return <span className="mf-active">使用中 × {status.active}</span>
  if (until) return <span className="mf-warn">待验证</span>
  if (status?.error) return <span className="mf-error">异常 · {status.error}</span>
  return <span className="mf-ok">可用</span>
}

function Identity({ route, model }: { route: Route; model?: Model }) {
  const provider = model?.providerName || route.provider
  return <div className="mf-id" title={label(route)}>
    <strong>{provider}{provider !== route.provider && <small> · {route.provider}</small>}</strong>
    <span title={model?.name}>{route.model}</span>
  </div>
}

function Picker({ models, routes, add }: { models: Model[]; routes: Candidate[]; add: (r: Candidate) => void }) {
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
  if (open) for (const m of models) {
    const text = [m.provider, m.providerName, m.model, m.name].join(' ').toLowerCase()
    if (!terms.every(term => text.includes(term))) continue
    const list = vendors.get(m.provider)
    if (list) list.push(m)
    else vendors.set(m.provider, [m])
  }
  return <div className="mf-add" ref={anchor}>
    <button ref={trigger} aria-expanded={open} aria-haspopup="dialog"
      onClick={() => { setQuery(''); setOpen(!open) }}>＋ 添加模型</button>
    {open && <div className="mf-picker" role="dialog" aria-label="添加模型">
      <input autoFocus type="search" aria-label="搜索模型" placeholder="搜索厂商或模型"
        value={query} onChange={e => setQuery(e.target.value)} />
      <div className="mf-options">
        {!vendors.size && <p>{models.length ? '没有匹配的模型' : '请先在 Harness 中配置模型，再刷新目录。'}</p>}
        {Array.from(vendors, ([provider, entries]) => {
          const name = entries[0].providerName || provider
          return <div role="group" aria-label={name} key={provider}>
            <div className="mf-vendor">
              <strong>{name}</strong>
              {name !== provider && <small>{provider}</small>}
            </div>
            {entries.map(m => {
              const added = selected.has(routeKey(m))
              return <button key={m.model} disabled={added} title={m.name}
                onClick={() => add({ provider, model: m.model, enabled: true })}>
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
const isError = (e: EventRow) => e.kind === 'limit' || e.kind === 'error'

function History({ events, models }: { events: EventRow[]; models: Map<string, Model> }) {
  const [onlyErrors, setOnlyErrors] = useState(true)
  const [page, setPage] = useState(0)
  const errors = events.filter(isError)
  const rows = onlyErrors ? errors : events
  const pages = Math.ceil(rows.length / pageSize)
  const current = Math.min(page, Math.max(0, pages - 1))

  return <section className="mf-history">
    <div className="mf-bar">
      <h2>调用记录</h2>
      <div className="mf-options-mode" role="group" aria-label="记录筛选">
        <button aria-pressed={onlyErrors} onClick={() => { setOnlyErrors(true); setPage(0) }}>异常 {errors.length}</button>
        <button aria-pressed={!onlyErrors} onClick={() => { setOnlyErrors(false); setPage(0) }}>全部 {events.length}</button>
      </div>
      {pages > 1 && <div className="mf-pages">
        <button aria-label="上一页" disabled={!current} onClick={() => setPage(current - 1)}>‹</button>
        <small>{current + 1} / {pages}</small>
        <button aria-label="下一页" disabled={current + 1 === pages} onClick={() => setPage(current + 1)}>›</button>
      </div>}
    </div>
    {!rows.length && <p>{onlyErrors ? '暂无异常记录' : '暂无调用记录'}</p>}
    {rows.slice(current * pageSize, (current + 1) * pageSize).map(e => {
      const key = e.at + ':' + routeKey(e) + ':' + e.kind
      const row = <>
        <time title={new Date(e.at).toLocaleString('zh-CN')}>{clock.format(e.at)}</time>
        <span title={label(e) + (e.next ? ' → ' + label(e.next) : '')}>
          {models.get(routeKey(e))?.providerName || e.provider}
          <small> · {e.model}</small>
          {e.next && <> → {models.get(routeKey(e.next))?.providerName || e.next.provider}
            {e.model !== e.next.model && <small> · {e.next.model}</small>}</>}
          {!!e.count && <small className="mf-count">× {e.count}</small>}
        </span>
        <span className={e.next || e.kind === 'limit' ? 'mf-warn' : e.kind === 'error' ? 'mf-error' : ''}>
          {e.next ? '已切换' : outcomes[e.kind]} {e.code}
          {e.until && <small title={new Date(e.until).toLocaleString('zh-CN')}> · {clock.format(e.until)} 再试</small>}
        </span>
      </>
      if (!isError(e)) return <div className="mf-event" key={key}>{row}</div>
      return <details key={key}>
        <summary className="mf-event">{row}<span className="mf-view"><span>查看详情</span><span>收起详情</span></span></summary>
        <pre>{e.detail || (e.code || '错误') + ' · 旧记录未保存报错原文'}</pre>
      </details>
    })}
  </section>
}

export function Panel({ api }: { api: RouterApi }) {
  const [data, setData] = useState<Snapshot>()
  const [id, setId] = useState('')
  const [draft, setDraft] = useState<{ group: Group; revision: number }>()
  const [deleting, setDeleting] = useState(false)
  const [busy, setBusy] = useState(false)
  const [readError, setReadError] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [refreshed, setRefreshed] = useState<number>()
  const drag = useRouteDrag(move)
  const request = useRef(0)

  useEffect(() => {
    if (!refreshed) return
    const timer = setTimeout(() => setRefreshed(undefined), 2500)
    return () => clearTimeout(timer)
  }, [refreshed])

  useEffect(() => {
    if (busy) return
    let reading = false
    async function poll() {
      if (reading || document.hidden) return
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
  const { routes } = group
  const models = new Map(data?.models.map(m => [routeKey(m), m]))
  const events = data?.events.filter(e => e.groupId === group.id) ?? []
  const recent = events.find(e => e.kind === 'success')
  const cooling = routes.filter(r => r.enabled && (data?.status[routeKey(r)]?.until ?? 0) > Date.now()).length
  const conflict = draft && draft.revision !== data?.revision
  const invalidSeconds = group.fallbackSeconds < 1 || group.fallbackSeconds > 86400 || !Number.isInteger(group.fallbackSeconds)

  function change(patch: Partial<Group>) {
    setDraft({ group: { ...group, ...patch }, revision: draft?.revision ?? data!.revision })
    setError('')
    setNotice('')
    setDeleting(false)
  }

  function select(next: string) {
    setId(next)
    setDraft(undefined)
    setDeleting(false)
    setNotice('')
    setError('')
  }

  async function run(action: 'save' | 'remove' | 'refresh') {
    setBusy(true)
    request.current++
    setNotice('')
    setError('')
    try {
      const result = action === 'save' ? await api.save({ ...group, name: group.name.trim() }, draft!.revision)
        : action === 'remove' ? await api.remove(group.id, data!.revision) : await api.read(true)
      setData(result)
      setReadError('')
      if (action === 'save') select(group.id || result.groups.at(-1)!.id)
      if (action === 'remove') select('')
      if (action === 'refresh') setRefreshed(Date.now())
      else setNotice(action === 'save' ? '调度组已保存' : '调度组已删除')
    } catch (err) {
      setRefreshed(undefined)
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
    {refreshed && <div className="mf-toast-layer" key={refreshed}>
      <div className="mf-toast" role="status">
        <svg width="15" height="15" viewBox="0 0 16 16" aria-hidden>
          <path d="M3 8l3.2 3.3L13 4.5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
        模型已刷新
      </div>
    </div>}
    <main>
      <div className="mf-bar mf-head">
        <h1>模型调度 <small>ModelFlow</small></h1>
        <button className="mf-plain mf-refresh" disabled={busy} onClick={() => run('refresh')}>刷新模型</button>
        {!!groups.length && <button disabled={busy || !!draft} onClick={() => change(blank)}>＋ 新建调度组</button>}
      </div>

      {!data && !readError && <p>正在读取模型…</p>}
      {readError && <p role="alert" className="mf-error">读取失败：{readError}</p>}
      {!!data?.unavailable.length && <p className="mf-warn">暂时无法读取：{data.unavailable.join('、')}</p>}
      {notice && <p role="status">{notice}{notice === '调度组已保存' && routes.some(r => r.enabled) && ' · 在模型选择器中选择 ModelFlow 下的调度组'}</p>}
      {data && <fieldset disabled={busy}>
        <div className="mf-fields">
          <GroupName key={group.id} group={group} groups={groups} locked={!!draft && !!group.id}
            rename={name => change({ name })} select={select} />
          <div className="mf-options-mode" role="group" aria-label="调度策略">
            <button title="从上到下，冷却结束自动回切" aria-pressed={group.strategy === 'priority'}
              onClick={() => change({ strategy: 'priority' })}>优先级</button>
            <button title="依次轮换，跳过冷却中的模型" aria-pressed={group.strategy === 'round-robin'}
              onClick={() => change({ strategy: 'round-robin' })}>轮询</button>
          </div>
          <label title="厂商未提供恢复时间时使用，范围 1–86400 秒">默认冷却
            <input type="number" min={1} max={86400} value={group.fallbackSeconds || ''}
              onChange={e => change({ fallbackSeconds: Number(e.target.value) })} /> 秒
          </label>
          {!!group.id && !draft && <button className="mf-plain" onClick={() => setDeleting(!deleting)}>删除组</button>}
        </div>
        {deleting && <div className="mf-bar mf-confirm">
          <span>删除“{group.name}”？此操作无法撤销。</span>
          <button onClick={() => setDeleting(false)}>取消</button>
          <button className="mf-error" onClick={() => run('remove')}>确认删除</button>
        </div>}

        <div className="mf-bar mf-heading">
          <h2>候选模型 <small>{routes.length}</small></h2>
          {!draft && (recent || cooling > 0) && <div className="mf-summary">
            {!!cooling && <small className="mf-warn">{cooling} 个冷却中</small>}
            {recent && <small>最近成功：{models.get(routeKey(recent))?.providerName || recent.provider}</small>}
          </div>}
          <Picker key={group.id} models={data.models} routes={routes} add={r => change({ routes: [...routes, r] })} />
        </div>
        {!routes.length && <p>请添加至少一个模型。仅选择可以接收当前会话内容的平台。</p>}
        <ol key={group.id} ref={drag.listRef} aria-label="候选模型" className={drag.source !== null ? 'mf-dragging' : ''}>
          {routes.map((r, i) => {
            const key = routeKey(r)
            return <li key={key} className={drag.rowClass(i)}>
              <span className="mf-grip" title="拖动排序，按 Esc 取消" {...drag.handleProps(i)}>⠿ {i + 1}</span>
              <Identity route={r} model={models.get(key)} />
              <div className="mf-status">
                <State status={data.status[key]} missing={!models.has(key)} enabled={r.enabled} />
              </div>
              <div className="mf-actions">
                <input type="checkbox" role="switch" aria-label={'启用 ' + label(r)} checked={r.enabled}
                  onChange={() => change({ routes: routes.map((v, j) => i === j ? { ...v, enabled: !v.enabled } : v) })} />
                <button disabled={!i} title="上移" aria-label={'上移 ' + label(r)} onClick={() => move(i, i - 1)}>↑</button>
                <button disabled={i === routes.length - 1} title="下移" aria-label={'下移 ' + label(r)} onClick={() => move(i, i + 1)}>↓</button>
                <button title="移除" aria-label={'移除 ' + label(r)} onClick={() => change({ routes: routes.filter((_, j) => i !== j) })}>×</button>
              </div>
            </li>
          })}
        </ol>
        {(draft || error) && <div className="mf-footer">
          {invalidSeconds &&
            <p className="mf-warn">默认冷却时间应为 1 至 86400 之间的整数秒。</p>}
          {conflict && <p role="alert" className="mf-warn">调度组已在别处更新，请取消编辑后重新修改。</p>}
          {error && <p role="alert" className="mf-error">{error}</p>}
          <div className="mf-bar">
            {draft && <p>有未保存的更改</p>}
            {draft && <button onClick={() => select(id)}>取消编辑</button>}
            <button className="mf-primary" disabled={!draft || conflict || !group.name.trim() || !routes.length ||
              invalidSeconds}
              onClick={() => run('save')}>保存更改</button>
          </div>
        </div>}
      </fieldset>}

      {data && group.id && <History key={group.id} events={events} models={models} />}
    </main>
  </div>
}
