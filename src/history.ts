import type { EventRow } from './shared.js'

// Gateway messages often start with "404: { ... }". Keep only human-readable
// error text, never the envelope (which can also contain request headers/data).
export function errorDetail(message: string): string {
  let text = message.trim()
  for (let depth = 0; depth < 3; depth++) {
    const brace = text.indexOf('{')
    if (brace < 0) break
    try {
      const body = JSON.parse(text.slice(brace))
      const inner = body.error?.message ?? body.message ?? body.error_description ?? body.error
      text = typeof inner === 'string' ? inner.trim() : ''
    } catch {
      text = text.slice(0, brace).trim()
      break
    }
  }
  text = text
    .replace(/\b(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|api[-_ ]?key|(?:access|refresh|id)[-_ ]?token|token|password|secret|prompt|messages|request[_ -]?body)\s*[:=][^\r\n]*/gi, '[已隐藏]')
    .replace(/\b(?:bearer|basic)\s+\S+|\bsk-[\w-]+|\beyJ[\w-]+\.[\w-]+\.[\w-]+/gi, '[已隐藏]')
    .replace(/https?:\/\/[^\s]+/gi, '[链接已隐藏]')
    .trim()
  return text.length > 512 ? text.slice(0, 511) + '…' : text
}

// Consecutive per route rather than global: alternating providers in round-robin
// should not produce a new history row on every call.
export function appendEvent(events: EventRow[], event: EventRow) {
  const i = events.findIndex(r => r.groupId === event.groupId && r.provider === event.provider && r.model === event.model)
  const last = events[i]
  if (last && last.kind === event.kind && last.rule === event.rule && last.pause === event.pause && last.code === event.code && last.detail === event.detail
    && last.providerScope === event.providerScope && last.skipOnce === event.skipOnce && last.reasoningEffort === event.reasoningEffort
    && last.next?.provider === event.next?.provider && last.next?.model === event.next?.model
    && (event.kind === 'success' || event.at - last.at <= 300_000)) {
    event.count = (last.count ?? 1) + 1
    events.splice(i, 1)
  }
  events.unshift(event)
  if (events.length > 100) events.length = 100
}
