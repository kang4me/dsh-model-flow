import { useEffect, useState } from 'react'
import type { Candidate, Effort, Efforts, Route, RouterApi } from './shared.js'

// Send only route identities. Background status polling and drag reorders don't change this key.
export function useEfforts(api: RouterApi, routes: Route[], refresh: number) {
  const [choices, setChoices] = useState<Efforts>({})
  const key = JSON.stringify(routes.map(({ provider, model }) => ({ provider, model }))
    .sort((a, b) => a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model)))
  useEffect(() => {
    let active = true
    if (key === '[]') return
    api.efforts(JSON.parse(key)).then(result => {
      if (active) setChoices(result)
    }).catch(() => { if (active) setChoices({}) })
    return () => { active = false }
  }, [api, key, refresh])
  return choices
}

const levels = new Map([
  ['off', '关闭'], ['minimal', '最低'], ['low', '低'], ['medium', '中'], ['high', '高'], ['xhigh', '极高'], ['max', '最高'],
])

export function effortName(value: string) {
  return value ? levels.get(value.toLowerCase()) ?? value : '厂商默认'
}

export function EffortSelect({ route, choices, change }: {
  route: Candidate; choices?: Effort[]; change: (value?: string) => void
}) {
  if (!choices?.length) return null
  const selected = choices.find(e => e.id === route.reasoningEffort)
  const stale = route.reasoningEffort && !selected
  return <label className="mf-effort" title={stale ? '原档位已不可用，暂时跟随会话' : '仅对本组的此候选生效'}>
    思考
    <select aria-label={'思考强度 ' + route.provider + ' / ' + route.model} value={selected?.id ?? ''}
      onChange={e => change(e.target.value || undefined)}>
      <option value="">跟随会话</option>
      {choices.map(e => <option key={e.id} value={e.id}>{effortName(e.name)}</option>)}
    </select>
  </label>
}
