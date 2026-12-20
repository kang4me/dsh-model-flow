import type { PauseReason, Rule } from './shared.js'
import { errorDetail } from './history.js'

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

// Only explicit model or account problems should interrupt automatic retries.
function pauseReason(text: string): PauseReason | undefined {
  if (/\b(?:model_not_found|unknown_model|model_not_exist|model_disabled|model_deprecated)\b/i.test(text)
    || /\b(?:unknown model|model(?:\s+[\x60'"\w./:-]+)?\s+(?:was |is )?(?:not found|does not exist|disabled|decommissioned))\b/i.test(text)
    || /模型(?:已在网关中关闭|已关闭|已下线|不存在|未找到)|模型\s*[\w./:-]+\s*(?:不存在|已下线)|找不到(?:该|指定的?)?模型|不存在[：:].{1,160}(?:目录里相近的模型|GET \/v1\/models)/i.test(text))
    return 'missing'
  if (/(?:所有|全部).{0,20}(?:账号|账户).{0,16}(?:限制器|限额规则).{0,8}(?:拦下|拦截|阻止)|限制器.{0,50}无(?:可用)?账号可转发/.test(text))
    return 'restricted'
  if (/^(?:quota|account_quota|(?:account_|token_|user_)?quota_exceeded|billing_hard_limit_reached|insufficient_funds)$/i.test(text)
    || /\binsufficient[ _-]+(?:(?:user|account|token)[ _-]+)?(?:quota|balance|credits?)\b|\bout of (?:credits?|budget)\b|credit balance is too low/i.test(text)
    || /\b(?:balance|credits?|tokens?|quota|budget)[ _-]+(?:exhausted|depleted)\b|\bexceeded (?:your |the )?current quota\b/i.test(text)
    || /(?:余额|额度|配额|点数|tokens?)\s*(?:已|已经)?(?:耗尽|用尽|用完|不足|为零)|(?:令牌|用户|账户|账号|token)配额(?:已)?超限|(?:每日|每月|周期|本月|今日).{0,12}(?:额度|用量|配额)(?:已达上限|超限)/i.test(text))
    return 'quota'
}

export function matchRule(rules: Rule[], provider: string, detail: string) {
  const text = detail.toLowerCase()
  return rules.find(rule => (!rule.provider || rule.provider === provider) && text.includes(rule.keyword.toLowerCase()))
}

// Test draft rules against pasted feedback without contacting a provider or writing state.
export function simulateRule(rules: Rule[], provider: string, message: string, now: number, seconds: number) {
  const data = fields(message)
  const status = /^(?:HTTP\s+)?([45]\d\d)\b/i.exec(message.trim())?.[1] ?? data.status
  const code = fields(data.error).code ?? data.code
  const detail = [status ? 'HTTP ' + status : '', code, message, errorDetail(message)].join('\n')
  const rule = matchRule(rules, provider, detail)
  return { rule, ...failurePlan({ status: Number(status), code, message }, now, seconds, rule) }
}

// Keep the failure category separate from how long the candidate should be skipped.
export function failurePlan(failure: unknown, now: number, fallbackSeconds: number, rule?: Rule): {
  kind: 'error' | 'limit'; policy?: number | PauseReason; providerReset?: true; skipOnce?: true
} {
  let limited = false
  let shortWindow = false
  let pause: PauseReason | undefined
  let until = now
  function inspect(value: unknown, depth: number) {
    if (!value || depth > 4) return
    if (typeof value === 'string' && /^(?:HTTP\s+)?429\b/i.test(value.trim())) limited = true
    const data = fields(value)
    for (const text of [data.code, data.type, typeof value === 'string' && !Object.keys(data).length ? value : null]) {
      if (typeof text !== 'string') continue
      if (/\b(?:per (?:second|minute)|[tr]pm|[tr]ps)\b|每(?:秒|分钟)/i.test(text)) shortWindow = true
      const reason = pauseReason(text)
      if (reason === 'missing' || !pause) pause = reason
    }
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
    for (const key of ['failure', 'error', 'message', 'body', 'detail', 'error_description', 'cause']) inspect(data[key], depth + 1)
  }
  const root = fields(failure)
  if (root.code === 'ABORTED' && rule?.action !== 'skip') return { kind: 'error' }
  inspect(failure, 0)
  if (root.code === 'AUTH' || root.status === 401 || root.status === 403) limited = false
  const kind = pause === 'missing' || (!limited && !pause) ? 'error' : 'limit'
  if (rule?.action === 'skip') return { kind, skipOnce: true }
  // Per-minute quota limits can also be classified by adapters as QUOTA.
  if (pause === 'quota' && shortWindow) pause = undefined
  if (until > now && (kind === 'limit' || rule)) return { kind, policy: until, providerReset: true }
  if (rule?.action === 'pause') return { kind, policy: pause ?? 'custom' }
  if (rule?.action === 'cooldown') return { kind, policy: now + rule.seconds! * 1000 }
  if (rule?.action === 'tomorrow') {
    const [hours, minutes] = rule.time!.split(':').map(Number)
    const date = new Date(now)
    date.setDate(date.getDate() + 1)
    return { kind, policy: date.setHours(hours, minutes, 0, 0) }
  }
  return { kind, policy: pause ?? (kind === 'limit' ? now + fallbackSeconds * 1000 : undefined) }
}
