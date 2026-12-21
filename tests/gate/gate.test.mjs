import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { finding, sandbox } from './sandbox.mjs'

const reviewed = async t => {
  const s = sandbox(t)
  s.reviewer('claude', [])
  s.reviewer('agy', [])
  s.commit('src/auth.js', 'export const ok = 1\n')
  assert.match((await s.gate('gh pr create --fill')).message, /full review by claude, agy .*: pass/)
  s.git('push', '-q', '-u', 'origin', 'feat')
  s.pr({ state: 'OPEN' })
  return s
}

// Each test has its own repository and state, so they run side by side.
describe('gate', { concurrency: 4 }, () => {
  test('a branch is gated from its pull request on, and only then', async t => {
    const s = sandbox(t)
    s.reviewer('claude', [finding()])
    s.reviewer('agy', [])
    s.commit('src/auth.js', 'export const ok = 1\n')
    assert.deepEqual(await s.gate('git push -u origin feat'), { decision: undefined, reason: undefined, message: undefined, context: undefined })
    assert.equal((await s.gate('gh pr create')).decision, 'deny')
    assert.match((await s.gate('gh pr create')).reason, /round 1\).*identical/s)
    assert.equal(s.prompts('claude').length, 1)
    s.reviewer('claude', [])
    s.commit('src/auth.js', 'export const ok = 2\n')
    assert.equal((await s.gate('gh pr create')).decision, undefined)
    s.pr({ state: 'OPEN' })
    assert.match((await s.gate('git commit -m x && git push')).reason, /runs `git commit -m x` before/)
  })

  test('only critical findings block, unless SECOND_LOOK_BLOCK_AT is 2', async t => {
    const s = sandbox(t)
    s.reviewer('claude', [finding({ severity: 2, title: 'important one' })])
    s.reviewer('agy', [])
    s.commit('src/auth.js', 'export const ok = 1\n')
    assert.equal((await s.gate('gh pr create', { SECOND_LOOK_BLOCK_AT: '2' })).decision, 'deny')
    const { decision, context } = await s.gate('gh pr create', { CLAUDE_PLUGIN_DATA: `${s.dir}/other` })
    assert.equal(decision, undefined)
    assert.match(context, /non-blocking findings.*important one/s)
  })

  test('a push whose branch the shell computes is still gated', async t => {
    const s = await reviewed(t)
    s.reviewer('claude', [finding()])
    s.commit('src/auth.js', 'export const ok = 2\n')
    assert.match((await s.gate('git push -u origin "$(git branch --show-current)"')).reason, /round 1/)
    assert.match((await s.gate('git push origin "$BRANCH"')).reason, /Name one branch/)
  })

  test('a computed push is refused after the reviewed branch was renamed locally', async t => {
    const s = await reviewed(t)
    s.git('branch', '-m', 'work')
    assert.match((await s.gate('git push origin HEAD:$BRANCH')).reason, /Name one branch/)
  })

  test('a computed branch name is left alone while no branch is under review', async t => {
    const s = sandbox(t)
    s.commit('src/auth.js', 'export const ok = 1\n')
    assert.equal((await s.gate('git push origin "$BRANCH"')).decision, undefined)
  })

  test('the user\'s diff prefix settings do not hide the change', async t => {
    for (const key of ['diff.noprefix', 'diff.mnemonicPrefix']) {
      const s = sandbox(t)
      s.git('config', key, 'true')
      s.reviewer('claude', [finding()])
      s.reviewer('agy', [])
      s.commit('src/auth.js', 'export const ok = 1\n')
      assert.equal((await s.gate('gh pr create')).decision, 'deny', key)
      assert.match(s.prompts('claude')[0], /diff --git a\/src\/auth\.js b\/src\/auth\.js/)
    }
  })
})
