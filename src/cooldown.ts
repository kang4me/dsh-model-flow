type Fields = Record<string, unknown>

const limitCodes = new Set([
  'RATE_LIMIT', 'QUOTA', 'ACCOUNT_QUOTA', 'HTTP_429',
  'rate_limit_exceeded', 'rate_limit_error', 'loomy_quota',
])

// pi-ai can render the response as "429: {...}" instead of passing a body.
function fields(value: unknown): Fields {
  if (typeof value === 'string') {
    const start = value.indexOf('{')
    if (start >= 0) {
      try {
        return JSON.parse(value.slice(start)) as Fields
      } catch {
        // Non-JSON error messages can still carry a leading HTTP status.
      }
    }
    return {}
  }
  return value && typeof value === 'object' ? value as Fields : {}
}

function resetTime(value: unknown): number {
  if (typeof value !== 'string' && typeof value !== 'number') return NaN
  const stamp = String(value).trim()
  if (/^\d+$/.test(stamp)) return Number(stamp) * (stamp.length === 10 ? 1000 : 1)
  const parts = /^(\d{4})[/-](\d{2})[/-](\d{2})[ T](\d{2}:\d{2}:\d{2})$/.exec(stamp)
  if (!parts) return NaN
  // This gateway's reset_at_text is Beijing wall time, not the host's timezone.
  const iso = `${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}`
  const ms = Date.parse(iso + 'Z')
  if (!Number.isFinite(ms) || !new Date(ms).toISOString().startsWith(iso)) return NaN
  return ms - 8 * 3600_000
}

function retryTime(headers: unknown, now: number): number {
  const value = headers instanceof Headers
    ? headers.get('Retry-After')
    : fields(headers)['retry-after'] ?? fields(headers)['Retry-After']
  const text = String(value ?? '').trim()
  if (/^\d+(?:\.\d+)?$/.test(text)) return now + Number(text) * 1000
  return /GMT$/i.test(text) ? Date.parse(text) : NaN
}

/** Return the latest advertised deadline, or undefined for a non-limit failure. */
export function cooldownUntil(failure: unknown, now: number, fallbackSeconds: number): number | undefined {
  let limited = false
  let until = now
  function inspect(value: unknown, depth: number) {
    if (!value || depth > 4) return
    if (typeof value === 'string' && /^(?:HTTP\s+)?429\b/i.test(value.trim())) limited = true
    const data = fields(value)
    if (Number(data.status) === 429 || Number(data.upstream_code) === 429
      || limitCodes.has(String(data.code)) || limitCodes.has(String(data.type))) limited = true

    for (const deadline of [
      resetTime(data.reset_at),
      resetTime(data.reset_at_text),
      retryTime(data.headers, now),
      now + Number(data.providerRetryAfterMs),
    ]) {
      if (deadline > until && deadline <= 8.64e15) until = Math.ceil(deadline)
    }
    for (const key of ['failure', 'error', 'message', 'body']) inspect(data[key], depth + 1)
  }
  const root = fields(failure)
  if (root.code === 'ABORTED' || root.code === 'AUTH' || root.status === 401 || root.status === 403) return
  inspect(failure, 0)
  if (!limited) return
  return until > now ? until : now + fallbackSeconds * 1000
}
