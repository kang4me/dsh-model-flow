import type { ComponentType } from 'react'
import { Panel } from './Panel.js'
import { endpoint, providerId, type RouterApi, type Snapshot, type ProbeResult, type Efforts } from './shared.js'

type Client = {
  slots: {
    inject(slot: string, setup: () => () => void): void
    register<P>(options: { name: string; key?: string; id?: string; order?: number; label?: () => string },
      component: ComponentType<P>): () => void
  }
}

async function request<T = Snapshot>(body: object): Promise<T> {
  const transport = (globalThis as { __DSH_TRANSPORT__?: { fetch?: typeof fetch } }).__DSH_TRANSPORT__
  const send = transport?.fetch ?? fetch
  const res = await send(new URL(endpoint.slice(1), document.baseURI).href, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  if (!res.ok) {
    const data = await res.json().catch(() => null)
    throw new Error(data?.error || (res.status === 403 ? '仅限主机所有者操作' : 'HTTP ' + res.status))
  }
  return res.json()
}

const api: RouterApi = {
  saveSettings: (settings, revision, cooldown) => request({ action: 'settings', settings, revision, cooldown }),
  importConfig: (config, revision) => request({ action: 'import', config, revision }),
  deleteEvents: (groupId, ids, revision) => request({ action: 'deleteEvents', groupId, ids, revision }),
  resetStats: (id, revision) => request({ action: 'resetStats', id, revision }),
  efforts: routes => request<Efforts>({ action: 'efforts', routes }),
  probe: (route, guard) => request<ProbeResult>({ action: 'probe', route, guard }),
  read: refresh => request({ action: 'read', refresh }),
  reorder: (ids, revision) => request({ action: 'reorder', ids, revision }),
  save: (group, revision) => request({ action: 'save', group, revision }),
  batchRelease: items => request({ action: 'batchRelease', items }),
  release: (route, expected) => request({ action: 'release', route, expected }),
  remove: (id, revision) => request({ action: 'remove', id, revision }),
}

function Icon({ size }: { size: number }) {
  return <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor"
    strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    <circle cx="5" cy="12" r="2.5" /><circle cx="19" cy="5" r="2.5" /><circle cx="19" cy="19" r="2.5" />
    <path d="M7.5 12H9c4 0 2-7 6-7h1.5M9 12c4 0 2 7 6 7h1.5" />
  </svg>
}

export const inject = ['slots']
export function apply(ctx: Client) {
  ctx.slots.inject('main', () =>
    ctx.slots.register({ name: 'main', key: providerId }, () => <Panel api={api} />))
  ctx.slots.inject('sidebar.panellist', () =>
    ctx.slots.register({ name: 'sidebar.panellist', id: providerId, order: 25, label: () => '模型调度' }, Icon))
}
