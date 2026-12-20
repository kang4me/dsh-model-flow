import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { candidateState, probeScopes, routeKey, type ProbeScope, type Status,
  type Candidate, type Group, type Model, type Route, type RouterApi } from './shared.js'
import { useRouteDrag } from './useRouteDrag.js'
import './tools.css'

export function Dialog({ title, children, close }: { title: string; children: ReactNode; close: () => void }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    const el = ref.current!
    el.showModal()
    return () => el.close()
  }, [])
  return <dialog ref={ref} aria-label={title} className="mf-dialog" onCancel={e => { e.preventDefault(); close() }}>
    <h2>{title}</h2>
    {children}
  </dialog>
}

export function GroupOrder({ groups, revision, close, save }: {
  groups: Group[]; revision: number; close: () => void; save: (ids: string[], revision: number) => Promise<void>
}) {
  const [list, setList] = useState(groups)
  const [initial] = useState(revision)
  const [error, setError] = useState('')
  function move(from: number, to: number) {
    const next = list.slice()
    next.splice(to, 0, ...next.splice(from, 1))
    setList(next)
  }
  const drag = useRouteDrag('group', move)
  return <Dialog title="调度组排序" close={close}>
    <ol ref={drag.listRef} aria-label="调度组顺序" className={'mf-sort ' + (drag.source !== null ? 'mf-dragging' : '')}>
      {list.map((g, i) => <li key={g.id} className={drag.rowClass(i)}>
        <span className="mf-grip" title="拖动排序" {...drag.handleProps(i)}>⠿ {i + 1}</span>
        <span>{g.name}</span>
        <button disabled={!i} aria-label={'上移 ' + g.name} onClick={() => move(i, i - 1)}>↑</button>
        <button disabled={i === list.length - 1} aria-label={'下移 ' + g.name} onClick={() => move(i, i + 1)}>↓</button>
      </li>)}
    </ol>
    {error && <p className="mf-error" role="alert">{error}</p>}
    <div className="mf-bar mf-dialog-actions">
      <button onClick={close}>取消</button>
      <button className="mf-primary" onClick={async () => {
        try { await save(list.map(g => g.id), initial); close() }
        catch (err) { setError(String(err)) }
      }}>保存顺序</button>
    </div>
  </Dialog>
}

export function Limit({ route, close, update }: {
  route: Candidate; close: () => void; update: (limit?: number) => void
}) {
  const [value, setValue] = useState(String(route.maxConcurrency ?? 0))
  return <Dialog title="并发限制" close={close}>
    <p>{route.provider} · {route.model}</p>
    <form onSubmit={e => {
      e.preventDefault()
      update(Number(value) || undefined)
      close()
    }}>
      <label>最大并发 <input autoFocus type="number" min={0} max={100} required step={1} value={value}
        onChange={e => setValue(e.target.value)} /> <small>0 表示不限</small></label>
      <p>按厂商与模型统计在途请求。本组达到上限时跳过该模型，不计失败。</p>
      <div className="mf-bar mf-dialog-actions">
        <button type="button" onClick={close}>取消</button>
        <button className="mf-primary">应用</button>
      </div>
    </form>
  </Dialog>
}

export function More({ route, testing, missing, saved, probe, replace, limit, history, remove }: {
  route: Route; testing: boolean; missing: boolean; saved: boolean
  probe: () => void; replace: () => void; limit: () => void; history: () => void; remove: () => void
}) {
  const id = useId()
  const trigger = useRef<HTMLButtonElement>(null)
  const [open, setOpen] = useState(false)
  return <>
    <button ref={trigger} className="mf-more" aria-label={'更多操作 ' + route.provider + ' / ' + route.model}
      aria-expanded={open} popoverTarget={id} title="更多操作">···</button>
    <div id={id} popover="auto" className="mf-more-menu" onToggle={e => {
      setOpen(e.newState === 'open')
      if (e.newState !== 'open' || !trigger.current) return
      const box = e.currentTarget
      const rect = trigger.current.getBoundingClientRect()
      box.style.left = Math.max(4, rect.right - box.offsetWidth) + 'px'
      box.style.top = (rect.bottom + box.offsetHeight + 6 < innerHeight ? rect.bottom + 3 : Math.max(4, rect.top - box.offsetHeight - 3)) + 'px'
      box.querySelector<HTMLButtonElement>('button:enabled')?.focus({ preventScroll: true })
    }}>
      {[
        { text: '测试模型', action: probe, disabled: missing || testing, title: '发送最小测试请求，会消耗少量配额，不携带会话' },
        { text: '替换模型', action: replace },
        { text: '并发限制', action: limit },
        { text: '查看调用记录', action: history, disabled: !saved },
        { text: '移除模型', action: remove },
      ].map(item => <button key={item.text} title={item.title} disabled={item.disabled}
        onClick={e => { e.currentTarget.parentElement?.hidePopover(); item.action() }}>{item.text}</button>)}
    </div>
  </>
}

const scopeNames = { 可用: '可用', 冷却: '冷却中', 暂停: '已暂停', 禁用: '已禁用' }

export function TestAll({ routes, models, status, revision, api, close }: {
  routes: Candidate[]; models: Map<string, Model>; status: Record<string, Status>; revision: number
  api: RouterApi; close: () => void
}) {
  const [scopes, setScopes] = useState<ProbeScope[]>(['可用'])
  const [rows, setRows] = useState<Record<string, { text: string; ok?: boolean; skipped?: boolean }>>({})
  const [running, setRunning] = useState(false)
  const stop = useRef(false)
  useEffect(() => () => { stop.current = true }, [])

  const now = Date.now()
  const eligible = routes.flatMap<{ route: Candidate; scope: ProbeScope }>(route => {
    const key = routeKey(route)
    const scope = candidateState(route, status[key], models.has(key), now)
    if (scope === '异常' || scope === '满载' || scope === '验证中') return []
    return [{ route, scope }]
  })
  const [batch, setBatch] = useState<typeof eligible>()
  const targets = batch ?? eligible.filter(item => scopes.includes(item.scope))

  async function run() {
    setBatch(targets)
    setRunning(true)
    stop.current = false
    let index = 0
    async function worker() {
      while (!stop.current && index < targets.length) {
        const { route, scope } = targets[index++]
        const { provider, model, enabled, maxConcurrency } = route
        const key = routeKey(route)
        setRows(prev => ({ ...prev, [key]: { text: '测试中…' } }))
        try {
          const { ok, durationMs, message, skipped } = await api.probe({ provider, model }, { scope, revision, enabled, maxConcurrency })
          const text = skipped ? message : message + ' · ' + durationMs + ' ms'
          setRows(prev => ({ ...prev, [key]: { ok, skipped, text } }))
        } catch (err) {
          setRows(prev => ({ ...prev, [key]: { ok: false, text: String(err) } }))
        }
      }
    }
    await Promise.all([worker(), worker()])
    setRunning(false)
  }
  const progress = Object.values(rows)
  const success = progress.filter(r => r.ok).length
  const failed = progress.filter(r => r.ok === false && !r.skipped).length
  const skipped = progress.filter(r => r.skipped).length
  return <Dialog title="批量测试" close={close}>
    {!batch ? <>
      <div className="mf-scopes" role="group" aria-label="测试范围">
        {probeScopes.map(scope => {
          const count = eligible.filter(item => item.scope === scope).length
          return <label key={scope}>
            <input type="checkbox" checked={scopes.includes(scope)} disabled={!count}
              onChange={e => setScopes(e.target.checked ? [...scopes, scope] : scopes.filter(s => s !== scope))} />
            {scopeNames[scope]} <small>{count}</small>
          </label>
        })}
      </div>
      <p role="status">预计发送 {targets.length} 次请求 · 并发 2 · 可能消耗配额</p>
      <small>不发送会话，不改变调度状态或统计。</small>
      {eligible.length < routes.length && <p className="mf-warn">已排除目录缺失、满载或验证中的候选 {routes.length - eligible.length} 个。</p>}
    </> : <p role="status">已完成 {success + failed + skipped}/{targets.length} · 成功 {success} · 失败 {failed}
      {!!skipped && ' · 跳过 ' + skipped}</p>}
    <div className="mf-check-list">
      {targets.map(({ route, scope }) => {
        const key = routeKey(route)
        const row = rows[key]
        return <div key={key}>
          <span>{models.get(key)?.providerName || route.provider} · {route.model}</span>
          <small className={row?.ok ? 'mf-active' : row?.ok === false && !row.skipped ? 'mf-error' : ''}>
            {row?.text ?? (batch ? '排队中' : scopeNames[scope])}
          </small>
        </div>
      })}
    </div>
    <div className="mf-bar mf-dialog-actions">
      <button onClick={close} title={running ? '已发出的请求仍会完成' : ''}>{running ? '停止排队并关闭' : '关闭'}</button>
      {!batch && <button disabled={!targets.length} className="mf-primary" onClick={run}>开始测试</button>}
    </div>
  </Dialog>
}
