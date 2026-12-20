import { useEffect, useRef, useState } from 'react'
import { addStats, pauseLabels, routeKey, type EventRow, type Group, type Model, type Route, type RouteStats, type Snapshot } from './shared.js'
import { effortName } from './Effort.js'
import { Dialog } from './Tools.js'

const outcomes = { success: '调用成功', limit: '限流', error: '调用失败', aborted: '已取消' }
const clock = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })
const label = (r: Route) => r.provider + ' / ' + r.model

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

function CopyError({ text }: { text: string }) {
  const [feedback, setFeedback] = useState('')
  useEffect(() => {
    if (!feedback) return
    const timer = setTimeout(() => setFeedback(''), 2200)
    return () => clearTimeout(timer)
  }, [feedback])
  return <button onClick={async e => {
    const pre = e.currentTarget.closest('details')?.querySelector('pre')
    try {
      await navigator.clipboard.writeText(text)
      setFeedback('已复制')
    } catch {
      if (pre) window.getSelection()?.selectAllChildren(pre)
      setFeedback('已选中，请手动复制')
    }
  }}>{feedback || '复制错误'}</button>
}

export function History({ group, data, models, events, locked, onRule, onReset, onDelete, focusRoute }: {
  onDelete: (ids: string[], revision: number) => Promise<void>
  focusRoute?: Route
  group: Group; data: Snapshot; models: Map<string, Model>; events: EventRow[]; locked: boolean
  onRule: (event: EventRow) => void; onReset: (revision: number) => Promise<void>
}) {
  const [period, setPeriod] = useState<typeof periods[number][0]>('stats')
  const [deletion, setDeletion] = useState<{
    single?: EventRow; visible: EventRow[]; all: EventRow[]; revision: number
  }>()
  const [wholeGroup, setWholeGroup] = useState(false)
  const [deleteError, setDeleteError] = useState('')
  const [resetRevision, setResetRevision] = useState<number>()
  const [resetError, setResetError] = useState('')
  const stats = data[period][group.id] ?? {}
  const { routes } = group
  const [showStats, setShowStats] = useState(false)
  const [onlyErrors, setOnlyErrors] = useState(true)
  const [page, setPage] = useState(0)
  const section = useRef<HTMLElement>(null)
  const [filtering, setFiltering] = useState(false)
  const [provider, setProvider] = useState('')
  const [model, setModel] = useState('')
  const [code, setCode] = useState('')
  useEffect(() => {
    if (!focusRoute) return
    setShowStats(false)
    setOnlyErrors(false)
    setFiltering(true)
    setProvider(focusRoute.provider)
    setModel(focusRoute.model)
    setCode('')
    setPage(0)
    section.current?.scrollIntoView({ block: 'nearest' })
  }, [focusRoute])

  const options = [...routes, ...events]
  const vendors = new Map(options.map(r => [r.provider, models.get(routeKey(r))?.providerName || r.provider]))
  const modelIds = new Set(options.filter(r => !provider || r.provider === provider).map(r => r.model))
  const codes = new Set(events.flatMap(e => e.code ? [e.code] : []))
  const filtered = events.filter(e => (!provider || e.provider === provider) &&
    (!model || e.model === model) && (!code || e.code === code))
  const errors = filtered.filter(isError)
  const rows = onlyErrors ? errors : filtered
  const pages = Math.ceil((showStats ? routes : rows).length / pageSize)
  const current = Math.min(page, Math.max(0, pages - 1))

  // A deleted row may have been the last entry for a retired model or error code.
  useEffect(() => {
    if (provider && !vendors.has(provider)) setProvider('')
    if (model && !modelIds.has(model)) setModel('')
    if (code && !codes.has(code)) setCode('')
    if (page !== current) setPage(current)
  }, [events, routes, provider, model, code, current, page])

  function askDelete(single?: EventRow) {
    setWholeGroup(false)
    setDeleteError('')
    setDeletion({ single, visible: single ? [single] : rows, all: events, revision: data.revision })
  }
  const selected = deletion && (wholeGroup ? deletion.all : deletion.visible)
  const attempts = selected?.reduce((sum, e) => sum + (e.count ?? 1), 0)
  const start = current * pageSize
  const total = Object.values(stats).reduce(addStats, { ...zero })

  return <section className="mf-history" ref={section}>
    {deletion && selected && <Dialog title="删除调用记录" close={() => setDeletion(undefined)}>
      <p>调度组：{group.name}</p>
      {deletion.single ? <p>{clock.format(deletion.single.at)} · {label(deletion.single)} · {outcomes[deletion.single.kind]}</p>
        : <label>删除范围
          <select value={wholeGroup ? 'group' : 'visible'} onChange={e => setWholeGroup(e.target.value === 'group')}>
            <option value="visible">{provider || model || code ? '当前筛选 · ' : ''}{onlyErrors ? '异常记录' : '全部记录'}（{deletion.visible.length} 条{deletion.visible.length > pageSize && '，跨页'}）</option>
            {deletion.visible.length !== deletion.all.length && <option value="group">本组全部记录（{deletion.all.length} 条）</option>}
          </select>
        </label>}
      <p>{attempts !== selected.length && <>所选 {selected.length} 条记录对应 {attempts} 次调用，合并记录将整条删除。</>}
        不影响调用统计、冷却或暂停状态。删除后无法在面板内撤销。</p>
      {deleteError && <p className="mf-error" role="alert">{deleteError}</p>}
      <div className="mf-bar mf-dialog-actions">
        <button disabled={locked} onClick={() => setDeletion(undefined)}>取消</button>
        <button disabled={locked || !selected.length || !!deleteError} className="mf-error" onClick={async () => {
          try {
            await onDelete(selected.map(e => e.id), deletion.revision)
            setDeletion(undefined)
          } catch (err) {
            setDeleteError(err instanceof Error ? err.message : String(err))
          }
        }}>确认删除 {selected.length} 条</button>
      </div>
    </Dialog>}
    <div className="mf-bar">
      <div className="mf-views" role="group" aria-label="调用数据">
        <button aria-pressed={!showStats} onClick={() => { setShowStats(false); setResetRevision(undefined); setPage(0) }}>调用记录</button>
        <button aria-pressed={showStats} onClick={() => { setShowStats(true); setPage(0) }}>调用统计</button>
      </div>
      {!showStats && <div className="mf-options-mode" role="group" aria-label="记录筛选">
        <button aria-pressed={onlyErrors} onClick={() => { setOnlyErrors(true); setPage(0) }}>异常 {errors.length}</button>
        <button aria-pressed={!onlyErrors} onClick={() => { setOnlyErrors(false); setPage(0) }}>全部 {filtered.length}</button>
      </div>}
      {!showStats && <button className="mf-plain mf-filter-button" aria-expanded={filtering}
        onClick={() => setFiltering(!filtering)}>筛选{(provider || model || code) && <span className="mf-filter-active"> · <span>已选</span></span>}</button>}
      {!showStats && <button className="mf-plain mf-filter-button" disabled={locked || !events.length}
        aria-label="删除记录" onClick={() => askDelete()}>删除<span>记录</span></button>}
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
    {!showStats && filtering && <div className="mf-filters">
      <select aria-label="筛选厂商" value={provider} onChange={e => {
        setProvider(e.target.value); setModel(''); setPage(0)
      }}>
        <option value="">全部厂商</option>
        {Array.from(vendors, ([id, name]) => <option key={id} value={id}>{name}{id !== name && ' · ' + id}</option>)}
      </select>
      <select aria-label="筛选模型" value={model} onChange={e => { setModel(e.target.value); setPage(0) }}>
        <option value="">全部模型</option>
        {Array.from(modelIds, id => <option key={id} value={id}>{id}</option>)}
      </select>
      <select aria-label="错误类型" value={code} onChange={e => { setCode(e.target.value); setPage(0) }}>
        <option value="">全部错误类型</option>
        {Array.from(codes, c => <option key={c} value={c}>{c}</option>)}
      </select>
      <button className="mf-plain" onClick={() => { setProvider(''); setModel(''); setCode(''); setPage(0) }}>清空筛选</button>
    </div>}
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
      const detail = e.detail || (e.code || '错误') + ' · 旧记录未保存报错原文'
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
      return <div key={e.id} className="mf-history-row">
        <button className="mf-plain mf-delete-event" disabled={locked} title="删除这条记录"
          aria-label={'删除记录 ' + clock.format(e.at) + ' ' + label(e)} onClick={() => askDelete(e)}>
          <svg width="14" height="14" viewBox="0 0 16 16" stroke="currentColor" fill="none" strokeWidth="1.3"
            strokeLinecap="round" strokeLinejoin="round" aria-hidden>
            <path d="M2 4h12M6 4V2h4v2M3.5 4l.7 10h7.6l.7-10M6.5 7v4M9.5 7v4" />
          </svg>
        </button>
        {!isError(e) ? <div className="mf-event">{row}</div> : <details>
          <summary className="mf-event">{row}<span className="mf-view"><span>查看详情</span><span>收起详情</span></span></summary>
          <pre>{detail}</pre>
          <div className="mf-bar mf-detail">
            {!!e.trace?.length && <strong>最近一次调度 · 切换 {e.trace.length - 1} 次{e.elapsedMs != null && ' · ' + e.elapsedMs + ' ms'}</strong>}
            {e.rule && <small>命中规则：{e.rule} · {e.providerScope ? '当前厂商' : '当前模型'}{e.skipOnce && ' · 仅本次跳过'}</small>}
            <CopyError text={detail} />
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
        </details>}
      </div>
    })}
  </section>
}
