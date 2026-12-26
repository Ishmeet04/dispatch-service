// The audit's history replay (scripts/audit.mjs) must catch the failures it exists for.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { replay } from '../scripts/audit.mjs'

const capacity = new Map([['r1', 2], ['r2', 1]])
let seq = 0
const ev = (kind, order, rider = null, status = 'READY') => ({ seq: ++seq, kind, order_id: order, rider_id: rider, status })

test('audit replay: a clean history passes and ends with the right loads', () => {
  const { problems, load, peak, peakCarried } = replay([
    ev('offered', 'a', 'r1'), ev('expired', 'a', 'r1'), // r1 ignored order a
    ev('offered', 'a', 'r2'), ev('assignment', 'a', 'r2'),
    ev('offered', 'b', 'r1'), ev('assignment', 'b', 'r1'),
    ev('offered', 'c', 'r1'), ev('assignment', 'c', 'r1'), // r1 carries two: batching
    ev('status', 'b', 'r1', 'DELIVERED'), ev('status', 'a', 'r2', 'CANCELLED'),
  ], capacity)
  assert.deepEqual(problems, [])
  assert.deepEqual([load.get('r1'), load.get('r2')], [1, 0])
  assert.deepEqual([peak.get('r1'), peakCarried.get('r1')], [2, 2])
})

test('audit replay: over capacity, two riders, acceptance without the offer, freed by the wrong rider', () => {
  const over = replay([ev('offered', 'a', 'r2'), ev('offered', 'b', 'r2')], capacity).problems
  assert.match(over.join(), /holds 2 offers, capacity 1/)
  const twice = replay([ev('offered', 'a', 'r1'), ev('offered', 'a', 'r2')], capacity).problems
  assert.match(twice.join(), /offered while rider r1 still held it/)
  const stolen = replay([ev('offered', 'a', 'r1'), ev('assignment', 'a', 'r2')], capacity).problems
  assert.match(stolen.join(), /accepted by a rider without its live offer/)
  const doubled = replay([ev('offered', 'a', 'r1'), ev('assignment', 'a', 'r1'), ev('assignment', 'a', 'r1')], capacity).problems
  assert.match(doubled.join(), /accepted twice/)
  const wrong = replay([ev('offered', 'a', 'r1'), ev('status', 'a', 'r2', 'CANCELLED')], capacity).problems
  assert.match(wrong.join(), /freed for rider r2, but r1 held it/)
  const late = replay([ev('offered', 'a', 'r1'), ev('assignment', 'a', 'r1'), ev('expired', 'a', 'r1')], capacity).problems
  assert.match(late.join(), /expired after it was accepted/)
})
