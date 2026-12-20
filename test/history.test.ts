import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendEvent, errorDetail } from '../src/history.js'
import type { EventRow } from '../src/shared.js'

const base = {id: 'fixture', groupId: 'g', provider: 'A', model: 'Flash', at: 100}

test('extracts only the gateway error, hiding request data and credentials', () => {
  const message = '模型已在网关中关闭: Trae-deepseek-v4.1-flash。完整列表见 GET /v1/models'
  assert.equal(errorDetail('404: ' + JSON.stringify({ message, code: 'model_not_found', prompt: 'private' })), message)
  const detail = errorDetail(JSON.stringify({error: {message: 'Busy. Bearer abc-def token=private\nX-Api-Key: secret'}}))
  assert.match(detail, /Busy/)
  assert.doesNotMatch(detail, /abc-def|private|secret/)
  assert.ok(errorDetail('x'.repeat(4000)).length <= 512)
  assert.doesNotMatch(errorDetail('429: {"code":"loomy_quota","reset_at":1797474644229}'), /loomy_quota/)
})

test('round robin successes do not bury errors and a recovered model starts a fresh failure run', () => {
  const rows: EventRow[] = []
  const fault: EventRow = {...base, kind:'error', code:'HTTP 404', detail:'closed'}
  appendEvent(rows, fault)
  for (let i = 1; i <= 500; i++)
    appendEvent(rows, {...base, at: 100+i, provider:i % 2 ? 'B':'C', kind:'success'})
  assert.equal(rows.length, 3)
  assert.equal(rows[0].count, 250)
  appendEvent(rows, {...fault, at: 1000})
  assert.equal(rows[0].count, 2)
  appendEvent(rows, {...base, kind:'success', at: 1001})
  appendEvent(rows, {...fault, at: 1002})
  assert.equal(rows.filter(r => r.kind === 'error').length, 2)
})

test('different groups, errors and destinations stay separate; retention is bounded', () => {
  const rows: EventRow[] = []
  const fail: EventRow = {...base, kind:'limit', detail:'busy'}
  appendEvent(rows, fail)
  appendEvent(rows, {...fail, groupId:'g2'})
  appendEvent(rows, {...fail, next:{provider:'B',model:'other'}})
  appendEvent(rows, {...fail, detail:'quota'})
  assert.equal(rows.length, 4)
  for (let i = 1; i <= 150; i++) appendEvent(rows, {...fail, at: 100+i, detail:String(i)})
  assert.equal(rows.length, 100)
  assert.equal(rows[0].detail, '150')
})
