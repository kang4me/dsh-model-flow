import assert from 'node:assert/strict'
import { test } from 'node:test'
import { failurePlan, matchRule, simulateRule } from '../src/cooldown.js'
import { ruleTemplates, type Rule } from '../src/shared.js'

const retryPolicy = (error: unknown, at: number, seconds: number) => failurePlan(error, at, seconds).policy

const now = Date.parse('2026-12-17T02:30:00Z')
const response = {
  code: 'loomy_quota',
  message: '上游返回 429: 模型服务当前繁忙，请稍候',
  reset_at: 1797474644229,
  reset_at_text: '2026/12/17 10:30:44',
  type: 'rate_limit_exceeded',
  upstream_code: 429,
}

test('reads the exact gateway reset in raw and pi-ai nested error messages', () => {
  const message = '429: ' + JSON.stringify(response)
  for (const value of [response, message, { code: 'RATE_LIMIT', message },
    { failure: { message: JSON.stringify({ error: { message } }) } }]) {
    assert.equal(retryPolicy(value, now, 60), response.reset_at)
  }
})

test('interprets Beijing wall time independently of host timezone and supports epoch seconds', () => {
  assert.equal(retryPolicy({ status: 429, reset_at_text: response.reset_at_text }, now, 60), now + 44_000)
  assert.equal(retryPolicy({ status: 429, reset_at: '1797474644' }, now, 60), now + 44_000)
})

test('honors the latest valid provider signal without imposing the default as a minimum', () => {
  assert.equal(retryPolicy({ ...response, providerRetryAfterMs: 50_000 }, now, 60), now + 50_000)
  assert.equal(retryPolicy({ ...response, headers: { 'Retry-After': '1.5' } }, now, 60), response.reset_at)
  assert.equal(retryPolicy({ code: 'QUOTA', headers: { 'retry-after': '1.5' } }, now, 60), now + 1500)
  const headers = new Headers({ 'Retry-After': new Date(now + 80_000).toUTCString() })
  assert.equal(retryPolicy({ status: 429, headers }, now, 60), now + 80_000)
})

test('falls back only for limit failures with missing, expired, or malformed deadlines', () => {
  for (const value of [
    { status: 429, message: 'DeepSeek Messages request failed (429)' },
    { code: 'RATE_LIMIT', providerRetryAfterMs: -1, reset_at: now - 100 },
    { code: 'HTTP_429', providerRetryAfterMs: Infinity, headers: { 'Retry-After': '-3' } },
    '429: {bad json',
  ]) assert.equal(retryPolicy(value, now, 37), now + 37_000)
})

test('does not switch on auth, cancellation, arbitrary delay headers, or incidental 429 text', () => {
  for (const value of [
    { code: 'AUTH', message: '429: quoted upstream response' },
    { code: 'ABORTED', status: 429 },
    { status: 503, providerRetryAfterMs: 1500 },
    { code: 'SERVER', message: '500: invalid request id 429' },
    { reset_at: response.reset_at }, null,
  ]) assert.equal(retryPolicy(value, now, 60), undefined)
})

test('pauses only the relevant account or model for explicit permanent errors', () => {
  for (const value of [
    { code: 'SERVER', status: 503, message: '503所有启用中的账号都被限制器拦下（已跳过 1 个账号），无账号可转发：请检查余额读数与 Token 周期用量' },
    { body: { error: { message: '所有账号均被限制器拦截' } } },
  ]) assert.equal(retryPolicy(value, now, 60), 'restricted')
  for (const value of [
    '不存在: deepseek-v4.1-flash-free（目录里相近的模型: deepseek-v4.1-flash-1214、deepseek-web-flash）。完整列表见 GET /v1/models',
    '模型不存在：abc', 'The model "test-v4.1" does not exist or you do not have access to it.',
    { code: 'UNKNOWN_MODEL' }, { message: '404: {"error":{"code":"model_not_found"}}' },
  ]) assert.equal(retryPolicy(value, now, 60), 'missing')
  for (const value of [
    { code: 'ACCOUNT_QUOTA', reset_at_text: '2027/02/31 00:00:00' },
    { code: 'QUOTA' }, { code: 'token_quota_exceeded' }, { code: 'RATE_LIMIT', message: '429: {"error":{"type":"insufficient_quota"}}' },
    'Your credit balance is too low', 'Token 已耗尽', '可用余额不足', 'out of credits',
  ]) assert.equal(retryPolicy(value, now, 60), 'quota')
  assert.equal(retryPolicy({ message: '额度用完', reset_at: now + 200_000 }, now, 60), now + 200_000)
})

test('does not permanently pause transient outages, request size errors, or rate limits', () => {
  for (const value of [
    { status: 503, message: '暂时无可用账号' }, { status: 404, message: 'endpoint not found' },
    'maximum context length exceeded', 'token expired', '每分钟 Token 用量超过限制', '认证失败，请检查余额与用量',
  ]) assert.equal(retryPolicy(value, now, 60), undefined)
  assert.equal(retryPolicy({ status: 429, message: 'tokens per minute exceeded' }, now, 60), now + 60_000)
  assert.equal(retryPolicy({ code: 'QUOTA', message: 'Quota exceeded for requests per minute' }, now, 60), now + 60_000)
})

test('draft test uses the first matching provider rule, built-ins and actual reset time', () => {
  const draft: Rule[] = [
    { provider: 'A', keyword: 'token', action: 'pause', scope: 'provider' },
    { provider: '', keyword: 'token', action: 'cooldown', seconds: 120 },
  ]
  const before = structuredClone(draft)
  const feedback = '503: {"error":{"message":"Token 周期受限"}}'
  assert.equal(simulateRule(draft, 'A', feedback, now, 60).policy, 'custom')
  assert.equal(simulateRule(draft, 'A', feedback, now, 60).rule?.scope, 'provider')
  assert.equal(simulateRule(draft, 'B', feedback, now, 60).policy, now + 120000)
  const reset = '429: ' + JSON.stringify({ message: 'Token', reset_at: now + 90000 })
  assert.equal(simulateRule(draft, 'A', reset, now, 60).policy, now + 90000)
  assert.equal(simulateRule([], 'B', '404: {"code":"model_not_found"}', now, 60).policy, 'missing')
  assert.deepEqual(draft, before)
})

test('templates match real gateway responses, without overriding a quota reset', () => {
  const samples = [
    '429: ' + JSON.stringify(response),
    '503 所有启用中的账号都被限制器拦下（已跳过 1 个账号），无账号可转发',
    '404: {"code":"model_not_found","message":"模型已在网关中关闭: Trae-deepseek-v4.1-flash。"}',
    '不存在: deepseek-v4.1-flash-free（目录里相近的模型: deepseek-web-flash）',
  ]
  for (const [i, sample] of samples.entries()) assert.equal(matchRule(ruleTemplates, 'A', sample), ruleTemplates[i])
  assert.equal(failurePlan(samples[0], now, 60, ruleTemplates[0]).policy, response.reset_at)
  assert.equal(failurePlan({ status: 429 }, now, 60, ruleTemplates[0]).policy, now + 120000)
})

test('rules match in order, by exact provider and literal text, with local next-day recovery', () => {
  const rules: Rule[] = [
    { provider: 'A', keyword: 'Fail.1', action: 'tomorrow', time: '09:35' },
    { provider: '', keyword: 'fail', action: 'pause' },
  ]
  assert.equal(matchRule(rules, 'A', 'ERR FAIL.1'), rules[0])
  assert.equal(matchRule(rules, 'B', 'ERR FAIL.1'), rules[1])
  assert.equal(matchRule(rules, 'A', 'ERR FAILa1'), rules[1])
  const at = new Date(2026, 11, 31, 10, 40).getTime()
  assert.equal(failurePlan({}, at, 60, rules[0]).policy, new Date(2027, 0, 1, 9, 35).getTime())
  assert.equal(failurePlan({}, at, 60, rules[1]).policy, 'custom')
})
