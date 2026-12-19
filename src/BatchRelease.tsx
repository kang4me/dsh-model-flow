import { useRef, useState } from 'react'
import { routeKey, type PausedRoute, type Snapshot } from './shared.js'

export function BatchRelease({ data, locked, onRelease }: {
  data: Snapshot; locked: boolean; onRelease: (items: PausedRoute[]) => Promise<void>
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [items, setItems] = useState<PausedRoute[]>([])
  const [provider, setProvider] = useState('')
  const [error, setError] = useState('')
  const selected = items.filter(r => !provider || r.provider === provider)
  const vendors = new Map<string, number>()
  for (const r of items) vendors.set(r.provider, (vendors.get(r.provider) ?? 0) + 1)

  function open() {
    // Freeze pause IDs at confirmation time. A later failure must not be cleared by a stale dialog.
    const paused = new Map<string, PausedRoute>()
    for (const { provider, model } of data.groups.flatMap(g => g.routes)) {
      const key = routeKey({ provider, model })
      const pause = data.status[key]?.pause
      if (pause) paused.set(key, { provider, model, expected: pause.id })
    }
    setItems([...paused.values()])
    setProvider('')
    setError('')
    dialog.current?.showModal()
  }

  async function confirm() {
    try {
      await onRelease(selected)
      dialog.current?.close()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }

  return <>
    {Object.values(data.status).some(s => s.pause) &&
      <button className="mf-plain mf-batch" disabled={locked} onClick={open}>批量恢复</button>}
    <dialog className="mf-recover" aria-label="批量恢复" ref={dialog}>
      <h2>批量恢复</h2>
      <p>跨调度组解除暂停并重置连续失败次数。不会发起请求或解除其他模型的冷却。</p>
      <select aria-label="恢复范围" value={provider} disabled={locked} onChange={e => setProvider(e.target.value)}>
        <option value="">全部厂商（{items.length}）</option>
        {Array.from(vendors, ([id, count]) => {
          const name = data.models.find(m => m.provider === id)?.providerName
          return <option value={id} key={id}>{name && name !== id ? name + ' · ' : ''}{id}（{count}）</option>
        })}
      </select>
      {error && <p className="mf-error" role="alert">{error}</p>}
      <div className="mf-bar">
        <button disabled={locked} onClick={() => dialog.current?.close()}>取消</button>
        <button className="mf-primary" disabled={locked || !selected.length} onClick={confirm}>确认恢复 {selected.length} 个</button>
      </div>
    </dialog>
  </>
}
