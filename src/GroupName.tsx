import { useId, useRef, useState } from 'react'
import type { Group } from './shared.js'

type Props = {
  group: Group
  groups: Group[]
  locked: boolean
  order?: () => void
  rename: (name: string) => void
  select: (id: string) => void
}

export function GroupName({ group, groups, locked, rename, select, order }: Props) {
  const id = useId()
  const input = useRef<HTMLInputElement>(null)
  const [index, setIndex] = useState(-1)
  const open = index >= 0 && !!groups.length && !locked
  const selected = groups.findIndex(g => g.id === group.id)

  function show(i: number) {
    if (locked || !groups.length) return
    setIndex(i)
    input.current?.focus()
    requestAnimationFrame(() => document.getElementById(id + '-' + i)?.scrollIntoView({ block: 'nearest' }))
  }

  function choose(i: number) {
    setIndex(-1)
    if (groups[i]) select(groups[i].id)
    input.current?.focus()
  }

  return <div className="mf-name" onBlur={e => {
    if (!e.currentTarget.contains(e.relatedTarget)) setIndex(-1)
  }}>
    <label htmlFor={id}>{group.id ? '组名称' : '新建调度组'}</label>
    <div className="mf-combo">
      <input ref={input} id={id} role="combobox" autoComplete="off" maxLength={64}
        aria-expanded={open} aria-controls={id + '-list'} aria-activedescendant={open ? id + '-' + index : undefined}
        value={group.name} placeholder="例如：DeepSeek Flash"
        onChange={e => { setIndex(-1); rename(e.target.value) }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing || locked || !groups.length) return
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            show(open ? (index + (e.key === 'ArrowDown' ? 1 : -1) + groups.length) % groups.length : Math.max(0, selected))
          } else if (open && e.key === 'Enter') {
            e.preventDefault()
            choose(index)
          } else if (open && e.key === 'Escape') {
            e.stopPropagation()
            setIndex(-1)
          }
        }} />
      {!!groups.length && <button type="button" aria-label="切换调度组" aria-expanded={open}
        title={locked ? '请先保存或取消编辑' : '切换调度组'} disabled={locked}
        onMouseDown={e => e.preventDefault()} onClick={() => open ? setIndex(-1) : show(Math.max(0, selected))}>
        <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden><path d="m4 6 4 4 4-4" stroke="currentColor" fill="none" strokeWidth="1.5"/></svg>
      </button>}
      {open && <div className="mf-group-list">
        <div id={id + '-list'} role="listbox">
        {groups.map((g, i) => <div key={g.id} role="option" aria-selected={g.id === group.id}
          id={id + '-' + i} className={i === index ? 'mf-highlight' : ''}
          onMouseDown={e => e.preventDefault()} onClick={() => choose(i)}>
          <span>{g.name}</span>{g.id === group.id && <span aria-hidden>✓</span>}
        </div>)}
        </div>
        {groups.length > 1 && order && <button className="mf-plain" onMouseDown={e => e.preventDefault()}
          onClick={() => { setIndex(-1); order() }}>调度组排序</button>}
      </div>}
    </div>
  </div>
}
