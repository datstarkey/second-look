import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isBlocking, parseReview, setting } from '../../scripts/lib/review.mjs'
import { finding } from './sandbox.mjs'

test('a setting that is not a number falls back', t => {
  t.after(() => delete process.env.SECOND_LOOK_MIN_ROUNDS)
  for (const [value, want] of [['three', 3], ['', 3], ['0', 0], ['5', 5]]) {
    process.env.SECOND_LOOK_MIN_ROUNDS = value
    assert.equal(setting('MIN_ROUNDS', 3), want, value)
  }
})

test('only a confident critical finding blocks by default', () => {
  assert.equal(isBlocking(finding()), true)
  assert.equal(isBlocking(finding({ confidence: 0.4 })), false)
  assert.equal(isBlocking(finding({ severity: 2, confidence: 1 })), false)
})

test('anything off-schema is an incomplete review', () => {
  assert.equal(parseReview(`text ${JSON.stringify({ summary: 's', findings: [finding()] })}`).findings.length, 1)
  for (const bad of [{ findings: [] }, { summary: 's' }, { summary: 's', findings: [{}] }, { summary: 's', findings: [], extra: 1 }])
    assert.throws(() => parseReview(JSON.stringify(bad)))
})
