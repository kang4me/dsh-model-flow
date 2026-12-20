import { test } from 'node:test'
import assert from 'node:assert/strict'
import { insertionGap } from '../src/routeOrder.js'

const rows = [
  { offsetTop: 0, offsetHeight: 50 },
  { offsetTop: 50, offsetHeight: 30 },
  { offsetTop: 80, offsetHeight: 80 },
  { offsetTop: 160, offsetHeight: 40 },
]

test('candidate preview uses the leading edge at 60% of each preceding row, not the pointer', () => {
  const gap = (top: number) => insertionGap(rows, top + 12, { source: 2, top })
  // Row 1 ends at 80. Moving 18px into its 30px height must open the gap.
  assert.equal(gap(62.1), 2)
  assert.equal(gap(62), 1)
  assert.equal(insertionGap(rows, 130, { source: 2, top: 62 }), 1)
  assert.equal(gap(20.1), 1)
  assert.equal(gap(20), 0)
  assert.equal(gap(70), 2)
})

test('downward moves use the bottom edge and the height of the row being crossed', () => {
  const gap = (top: number) => insertionGap(rows, top + 4, { source: 0, top })
  assert.equal(gap(17.9), 1)
  assert.equal(gap(18), 2)
  assert.equal(gap(77.9), 2)
  assert.equal(gap(78), 3)
  assert.equal(gap(150), 4)
})

test('group sorting keeps its original pointer midpoint threshold', () => {
  assert.equal(insertionGap(rows, 64.9), 1)
  assert.equal(insertionGap(rows, 65), 2)
})
