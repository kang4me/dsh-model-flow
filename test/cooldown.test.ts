import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cooldownUntil } from '../src/cooldown.js'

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
    assert.equal(cooldownUntil(value, now, 60), response.reset_at)
  }
})

test('interprets Beijing wall time independently of host timezone and supports epoch seconds', () => {
  assert.equal(cooldownUntil({ status: 429, reset_at_text: response.reset_at_text }, now, 60), now + 44_000)
  assert.equal(cooldownUntil({ status: 429, reset_at: '1797474644' }, now, 60), now + 44_000)
})

test('honors the latest valid provider signal without imposing the default as a minimum', () => {
  assert.equal(cooldownUntil({ ...response, providerRetryAfterMs: 50_000 }, now, 60), now + 50_000)
  assert.equal(cooldownUntil({ ...response, headers: { 'Retry-After': '1.5' } }, now, 60), response.reset_at)
  assert.equal(cooldownUntil({ code: 'QUOTA', headers: { 'retry-after': '1.5' } }, now, 60), now + 1500)
  const headers = new Headers({ 'Retry-After': new Date(now + 80_000).toUTCString() })
  assert.equal(cooldownUntil({ status: 429, headers }, now, 60), now + 80_000)
})

test('falls back only for limit failures with missing, expired, or malformed deadlines', () => {
  for (const value of [
    { status: 429, message: 'DeepSeek Messages request failed (429)' },
    { code: 'RATE_LIMIT', providerRetryAfterMs: -1, reset_at: now - 100 },
    { code: 'ACCOUNT_QUOTA', reset_at_text: '2027/02/31 00:00:00' },
    { code: 'HTTP_429', providerRetryAfterMs: Infinity, headers: { 'Retry-After': '-3' } },
    '429: {bad json',
  ]) assert.equal(cooldownUntil(value, now, 37), now + 37_000)
})

test('does not switch on auth, cancellation, arbitrary delay headers, or incidental 429 text', () => {
  for (const value of [
    { code: 'AUTH', message: '429: quoted upstream response' },
    { code: 'ABORTED', status: 429 },
    { status: 503, providerRetryAfterMs: 1500 },
    { code: 'SERVER', message: '500: invalid request id 429' },
    { reset_at: response.reset_at }, null,
  ]) assert.equal(cooldownUntil(value, now, 60), undefined)
})
