import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import { finding, sandbox } from './sandbox.mjs'

const openPr = () => ({ state: 'OPEN', baseRefName: 'main', createdAt: new Date().toISOString() })
const reviewed = async t => {
  const s = sandbox(t)
  s.reviewer('claude', [])
  s.reviewer('agy', [])
  s.commit('src/auth.js', 'export const ok = 1\n')
  assert.match((await s.gate('gh pr create --fill')).message, /full review by claude, agy .*: pass/)
  s.git('push', '-q', '-u', 'origin', 'feat')
  s.pr(openPr())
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
    const { decision, context } = await s.gate('gh pr create')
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

  test('a rebase onto a changed base is reviewed again, although the diff is the same', async t => {
    const s = await reviewed(t)
    const rebase = async n => {
      s.git('checkout', '-q', 'main')
      s.commit('src/a.js', `export const a = ${n}\n`)
      s.git('push', '-q', 'origin', 'main')
      s.git('checkout', '-q', 'feat')
      s.git('rebase', '-q', 'main')
      assert.match((await s.gate('git push --force')).message, /full review by claude, agy .*: pass/)
      s.git('push', '-q', '--force')
      return s.prompts('claude').length
    }
    assert.equal(await rebase(2), 2)
    assert.equal(await rebase(3), 3)
  })

  test('a push is reviewed against the default branch once a stacked base is gone', async t => {
    const s = await reviewed(t)
    s.git('push', '-q', 'origin', 'feat:one')
    s.git('checkout', '-qb', 'two')
    s.commit('src/session.js', 'export const s = 1\n')
    s.pr(null)
    assert.match((await s.gate('gh pr create --base one')).message, /: pass/)
    s.git('push', '-q', '-u', 'origin', 'two')
    s.pr({ ...openPr(), baseRefName: 'one' })
    assert.equal((await s.gate('git push')).message, undefined)
    s.git('push', '-q', 'origin', '--delete', 'one')
    s.commit('src/session.js', 'export const s = 2\n')
    s.reviewer('claude', [finding()])
    assert.match((await s.gate('git push')).reason, /round 1/)
    s.pr(openPr())
    assert.match((await s.gate('git push')).reason, /round 1/)
  })

  test('a pass at the round cap is not taken as landed because of an older pull request', async t => {
    const s = sandbox(t)
    const env = { SECOND_LOOK_MIN_ROUNDS: '0' }
    s.reviewer('claude', [finding()])
    s.reviewer('agy', [])
    s.pr({ state: 'CLOSED', baseRefName: 'main', createdAt: '2020-01-01T00:00:00Z' })
    s.commit('src/auth.js', 'export const ok = 1\n')
    assert.equal((await s.gate('gh pr create', env)).decision, 'deny')
    s.commit('src/auth.js', 'export const ok = 2\n')
    assert.match((await s.gate('gh pr create', env)).message, /passed anyway/)
    assert.match((await s.gate('gh pr create', env)).message, /same change let through at the round cap/)
    s.pr(openPr())
    assert.equal((await s.gate('gh pr create', env)).message, undefined)
  })

  test('a verdict stands when its state cannot be saved', async t => {
    const s = sandbox(t)
    writeFileSync(join(s.dir, 'file'), '')
    const env = { CLAUDE_PLUGIN_DATA: join(s.dir, 'file', 'data') }
    s.reviewer('claude', [finding()])
    s.reviewer('agy', [])
    s.commit('src/auth.js', 'export const ok = 1\n')
    const blocked = await s.gate('gh pr create', env)
    assert.equal(blocked.decision, 'deny')
    assert.match(blocked.message, /could not save the review state/)
    s.reviewer('claude', [])
    assert.match((await s.gate('gh pr create', env)).message, /: pass \(could not record the branch.*could not save/)
  })

  test('in the light tier only a claim that a second reviewer confirms blocks', async t => {
    const s = sandbox(t)
    s.reviewer('claude', [finding({ title: 'claim' })])
    s.reviewer('agy', [finding({ title: 'other', line: 9 })])
    s.commit('src/list.js', 'export const list = 1\n')
    const advised = await s.gate('gh pr create')
    assert.equal(advised.decision, undefined)
    assert.match(advised.context, /non-blocking findings.*other/s)
    s.reviewer('agy', [finding({ title: 'claim', line: 9 })])
    s.commit('src/list.js', 'export const list = 2\n')
    assert.match((await s.gate('gh pr create')).reason, /claim/)
    s.reviewer('claude', [finding({ title: 'another', line: 20 })])
    s.commit('src/list.js', 'export const list = 3\n')
    assert.match((await s.gate('gh pr create')).reason, /round 2.*claim/s)
  })

  test('the time limit stops what a reviewer started, and the gate still reports', async t => {
    const s = sandbox(t)
    s.program('claude', `#!/bin/sh
sleep 60 &
echo $! > "DIR"/child
wait
`)
    s.commit('src/list.js', 'export const list = 1\n')
    const started = Date.now()
    const { message } = await s.gate('gh pr create', { SECOND_LOOK_TIMEOUT: '2' })
    assert.match(message, /NOT reviewed: claude failed: ran out of the review budget/)
    assert.ok(Date.now() - started < 20_000)
    const child = Number(readFileSync(join(s.dir, 'child'), 'utf8'))
    const alive = () => {
      try {
        return process.kill(child, 0)
      } catch {
        return false
      }
    }
    // A killed process stays visible until its new parent reaps it.
    for (let n = 0; n < 50 && alive(); n++) await new Promise(r => setTimeout(r, 100))
    assert.equal(alive(), false)
  })

  test('the manual review skips a nested repository and says so', async t => {
    const s = sandbox(t)
    s.reviewer('claude', [])
    s.reviewer('agy', [])
    writeFileSync(join(s.repo, 'new.js'), 'export const n = 1\n')
    s.git('init', '-q', 'nested')
    writeFileSync(join(s.repo, 'nested', 'x.js'), '')
    s.git('-C', 'nested', 'add', '.')
    s.git('-C', 'nested', 'commit', '-qm', 'x')
    const report = await s.review()
    assert.match(report, /repositories of their own: nested\//)
    assert.match(report, /## claude/)
    assert.match(s.prompts('claude')[0], /new\.js/)
  })
})
