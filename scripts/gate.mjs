// PreToolUse hook: reviews the diff a git commit / git push / gh pr create is about to land.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { detect } from './lib/command.mjs'
import { captureCommit, captureDiff, commitFingerprints, commitMessages, gitPath, replayProblem, repoRoot, resolveRange } from './lib/diff.mjs'
import { DiffTooLarge, buildPrompt } from './lib/prompt.mjs'
import { assessRisk } from './lib/risk.mjs'
import { VERSION, collect, formatFindings, isBlocking, models, resolveProviders, runReview } from './lib/review.mjs'
import { cache, hash, patches, rounds } from './lib/state.mjs'

const MAX_ROUNDS = Number(process.env.SECOND_LOOK_MAX_ROUNDS ?? 3)
const ADVISORY_LIMIT = 5
const ALLOW_FILE = 'second-look-allow'

const emit = obj => {
  process.stdout.write(JSON.stringify(obj))
  process.exit(0)
}
const output = (permissionDecision, reason, context) => ({
  hookEventName: 'PreToolUse',
  ...(permissionDecision && { permissionDecision, permissionDecisionReason: reason }),
  ...(context && { additionalContext: context }),
})
// No permissionDecision on a pass: "allow" would also skip the user's own permission prompt.
const pass = (message, context) =>
  emit({
    ...(message && { systemMessage: `second-look: ${message}` }),
    ...(context && { hookSpecificOutput: output(null, null, context) }),
  })
const unreviewed = (action, why) =>
  pass(`NOT reviewed: ${why}`, `second-look did not review this ${action}: ${why}. Tell the user it was not reviewed.`)
const deny = (message, reason) => emit({ systemMessage: `second-look: ${message}`, hookSpecificOutput: output('deny', reason) })
const ask = (message, reason) =>
  emit({
    systemMessage: `second-look: ${message}`,
    hookSpecificOutput: output('ask', reason, `second-look asked the user to decide. Whatever they choose, report this to them:\n${reason}`),
  })

// A pass counts only while its stored findings still pass under the current SECOND_LOOK_BLOCK_AT.
const settled = entry => entry?.status === 'asked' || (entry?.status === 'passed' && !entry.findings?.some(isBlocking))
const isReviewed = fingerprint => settled(patches.get(hash(fingerprint)))

async function review(reviewers, args, root) {
  const key = hash([VERSION, reviewers.map(r => r.name), models(), args])
  let results = cache.get(key)
  if (!results) {
    results = await runReview({ providers: reviewers, prompt: buildPrompt(args), cwd: root })
    if (results.every(r => r.ok)) cache.set(key, results)
  }
  return results
}

async function main() {
  if (process.env.SECOND_LOOK === 'off') return
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const { tool_name: tool, tool_input: ti = {} } = input
  const shell = tool === 'Bash' || tool === 'PowerShell'

  if (String((shell ? ti.command : (ti.file_path ?? ti.notebook_path)) ?? '').includes(ALLOW_FILE)) {
    return deny(
      'stopped Claude touching the bypass file',
      `Only the user may create ${ALLOW_FILE}, from their own terminal. Do not create, edit or reference it.`,
    )
  }
  if (!shell) return

  const found = detect(ti.command ?? '', { cwd: input.cwd ?? process.cwd(), ps: tool === 'PowerShell' })
  if (!found) return
  if (found.error) return deny('asked Claude to split the command so the reviewed diff is what lands', found.error)
  const { target, then } = found
  const { action } = target

  let root
  try {
    root = repoRoot(target.cwd)
  } catch {
    return unreviewed(action, `${target.cwd} is not inside a git repository`)
  }

  const problem = target.kind === 'commit' && replayProblem(root, target.steps)
  if (problem) return deny('asked Claude to stage separately so the reviewed diff is what lands', problem)

  let diff, range, fingerprint
  try {
    ;({ diff, range, fingerprint } = target.kind === 'commit' ? captureCommit(root, target) : captureDiff(root, target))
  } catch (e) {
    return unreviewed(action, `could not capture the diff: ${e.message}`)
  }
  if (!diff.trim()) return

  const pid = fingerprint && hash(fingerprint)

  // `git commit && git push`: the push also lands older commits, which must already have been reviewed.
  const finish = (message, context) => {
    if (then) {
      let ok = false
      try {
        ok = commitFingerprints(root, resolveRange(root, then)).every(isReviewed)
      } catch {}
      if (!ok) {
        return deny(
          'commit is fine; asked Claude to push separately',
          `second-look cleared the commit, but the ${then.action} also lands earlier commits it has not reviewed. ` +
            `Run the commit on its own, then the ${then.action} on its own.`,
        )
      }
    }
    return pass(message, context)
  }

  const known = pid && patches.get(pid)
  if (known?.status === 'passed' && settled(known)) return finish()
  if (known?.status === 'asked') return ask('same change you were asked about before', formatFindings(known.findings))
  if (range) {
    const ids = commitFingerprints(root, range)
    if (ids.length && ids.every(isReviewed)) return pass(`all ${ids.length} commit(s) were reviewed at commit time`)
  }

  const risk = assessRisk(diff)
  if (risk.tier === 'skip') {
    if (pid) patches.set(pid, { status: 'passed', findings: [] })
    return finish(`no review needed (${risk.reasons.join('; ')})`)
  }

  const { found: installed, missing } = resolveProviders()
  if (!installed.length) return unreviewed(action, `no reviewer CLI installed (${missing.join(', ')})`)
  const reviewers = risk.tier === 'light' ? installed.slice(0, 1) : installed

  const intent = target.kind === 'commit' ? target.intent : commitMessages(root, range)
  const roundId = hash([input.session_id, root])
  const round = rounds.get(roundId)
  // Code only: rewording the commit message is not a fix attempt.
  const diffKey = hash(risk.reviewed)
  const args = { diff: risk.reviewed, root, action, intent, omitted: risk.omitted, previous: round?.findings }
  const header = names => `${risk.tier} review by ${names.join(', ')} (${risk.reasons.join('; ')})`

  const block = (state, unchanged) => {
    const list = formatFindings(state.findings)
    const allowFile = gitPath(root, ALLOW_FILE)
    if (existsSync(allowFile)) {
      rmSync(allowFile, { force: true })
      rounds.clear(roundId)
      if (pid) patches.set(pid, { status: 'asked', findings: state.findings })
      return finish('allowed once by you despite findings', `The user allowed this ${action} despite these second-look findings. Mention them in your summary:\n${list}`)
    }
    if (state.count > MAX_ROUNDS) {
      rounds.clear(roundId)
      if (pid) patches.set(pid, { status: 'asked', findings: state.findings })
      return ask(`${state.header}: still failing after ${MAX_ROUNDS} rounds, your call`, `second-look findings after ${MAX_ROUNDS} fix rounds:\n${list}`)
    }
    if (!unchanged) rounds.set(roundId, state)
    return deny(
      `${state.header}: blocked, round ${state.count}/${MAX_ROUNDS}. To override once, run \`touch ${allowFile}\` in your own terminal`,
      `second-look blocked this ${action} (round ${state.count} of ${MAX_ROUNDS}). Fix these, then retry; ` +
        `the fix is checked against these findings.\n${list}\n\n` +
        (unchanged ? 'The change is identical to the one already blocked.\n' : '') +
        'If you believe a finding is wrong, do not retry unchanged and do not work around this hook: explain your reasoning to the user and stop.',
    )
  }

  // An unchanged retry gets the same verdict without a new review or a new round.
  if (round?.diffKey === diffKey) return block(round, true)

  let results
  try {
    results = await review(reviewers, args, root)
  } catch (e) {
    if (e instanceof DiffTooLarge) return ask(`too large to review`, `second-look could not review this ${action}: ${e.message}.`)
    throw e
  }
  let findings = collect(results)
  const done = results.filter(r => r.ok).map(r => r.provider)
  const failed = results.filter(r => !r.ok).map(r => `${r.provider} failed: ${r.error}`)
  if (!done.length) return unreviewed(action, failed.join(' | '))

  // One reviewer is not enough to block: another must confirm. If none can, the claims become advice.
  let unverified = []
  if (risk.tier === 'light' && findings.some(isBlocking)) {
    unverified = findings.filter(isBlocking)
    findings = findings.filter(f => !isBlocking(f))
    for (const verifier of installed.slice(1)) {
      const [v] = await review([verifier], { ...args, verify: unverified }, root)
      if (v.ok) {
        findings.push(...collect([v]))
        done.push(`${verifier.name} (verifying)`)
        unverified = []
        break
      }
      failed.push(`${verifier.name} verification failed: ${v.error}`)
    }
    if (unverified.length) failed.push('no second reviewer confirmed the blocking findings, so they are advice only')
  }

  const blocking = findings.filter(isBlocking)
  const note = failed.length ? `; ${failed.join(' | ')}` : ''
  if (!blocking.length) {
    rounds.clear(roundId)
    // Unverified claims are stored too, so the change is not settled and gets verified when a reviewer can.
    if (pid) patches.set(pid, { status: 'passed', findings: [...unverified, ...findings] })
    const advisory = [...unverified, ...findings.filter(f => f.severity >= 1)].slice(0, ADVISORY_LIMIT)
    return finish(
      `${header(done)}: pass${note}`,
      advisory.length && `second-look passed this ${action} with non-blocking findings. Consider them:\n${formatFindings(advisory)}`,
    )
  }
  return block({ count: (round?.count ?? 0) + 1, diffKey, findings: blocking, header: header(done) + note })
}

main().catch(e => pass(`hook error, NOT reviewed: ${e.message}`, `second-look crashed and did not review this command: ${e.message}. Tell the user.`))
