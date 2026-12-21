// PreToolUse hook: reviews what a gh pr create, or a later push to a branch already reviewed, is about to publish.
import { existsSync, readFileSync, rmSync } from 'node:fs'
import { basename } from 'node:path'
import { detect } from './lib/command.mjs'
import { allBranches, branchRef, captureDiff, commitMessages, defaultBase, ghMergeBase, gitPath, mergeBase, onRemote, pullRequest, rangeCommits, repoRoot, resolve, resolveRange, upstreamName } from './lib/diff.mjs'
import { DiffTooLarge, buildPrompt, readConventions } from './lib/prompt.mjs'
import { assessRisk } from './lib/risk.mjs'
import { VERSION, collect, formatFindings, isBlocking, models, resolveProviders, runReview, setting } from './lib/review.mjs'
import { branches, cache, hash, patches, rounds, tracker } from './lib/state.mjs'

const MIN_ROUNDS = setting('MIN_ROUNDS', 3)
const ADVISORY_LIMIT = 5
// A reviewer out of usage or rate limited, which its CLI reported on exit.
const limited = r => !r.ok && r.limited
const ALLOW_FILE = 'second-look-allow'

// Branches a pull request puts under review: written only when the hook lets the command run, and pending until gh
// shows the pull request open, since the user or gh can still stop it. A failed write is reported, never thrown.
const registrations = []
// A verdict stands even when the state behind it cannot be saved, so the failure is reported instead of thrown.
let unsaved
const save = write => {
  try {
    write()
  } catch (e) {
    unsaved = `could not save the review state: ${e.message}`
  }
}
// Live status for the status module (hooks/status.tsx), set once a review starts.
let progress

const register = () => {
  try {
    for (const r of registrations.splice(0)) branches.set(r.key, { base: r.base, pending: true })
  } catch (e) {
    return `could not record the branch, so its later pushes will not be reviewed: ${e.message}`
  }
}
// outcome is what the status module shows, so it never has to guess from the message. shown is the message as the
// status file stores it: never the bypass path, which the agent could read there.
const emit = (obj, outcome = 'passed', shown = obj.systemMessage?.replace(/^second-look: /, '')) => {
  const decision = obj.hookSpecificOutput?.permissionDecision
  const failure = [decision !== 'deny' && register(), unsaved].filter(Boolean).join('; ')
  if (failure) {
    shown = `${shown ?? 'pass'} (${failure})`
    const context = [obj.hookSpecificOutput?.additionalContext, `second-look ${failure}. Tell the user.`].filter(Boolean).join('\n\n')
    obj = {
      ...obj,
      systemMessage: `${obj.systemMessage ?? 'second-look:'} (${failure})`,
      hookSpecificOutput: { hookEventName: 'PreToolUse', ...obj.hookSpecificOutput, additionalContext: context },
    }
  }
  progress?.set({ done: true, outcome, verdict: shown ?? 'pass' })
  process.stdout.write(JSON.stringify(obj))
  process.exit(0)
}
const output = (permissionDecision, reason, context) => ({
  hookEventName: 'PreToolUse',
  ...(permissionDecision && { permissionDecision, permissionDecisionReason: reason }),
  ...(context && { additionalContext: context }),
})
// No permissionDecision on a pass: "allow" would also skip the user's own permission prompt.
const pass = (message, context, outcome) =>
  emit(
    {
      ...(message && { systemMessage: `second-look: ${message}` }),
      ...(context && { hookSpecificOutput: output(null, null, context) }),
    },
    outcome,
  )
const unreviewed = (action, why) =>
  pass(`NOT reviewed: ${why}`, `second-look did not review this ${action}: ${why}. Tell the user it was not reviewed.`, 'unreviewed')
const deny = (message, reason, shown) =>
  emit({ systemMessage: `second-look: ${message}`, hookSpecificOutput: output('deny', reason) }, 'blocked', shown)
const split = ({ action, before }) =>
  deny(
    'asked Claude to split the command so the reviewed diff is what lands',
    `This command runs \`${before}\` before the ${action}, so second-look cannot see what will actually land. ` +
      `Run the earlier steps first, then run the ${action} on its own (\`cd\`, \`git add\` and \`git push\` may precede it).`,
  )
const ask = (message, reason, outcome = 'ask') =>
  emit(
    {
      systemMessage: `second-look: ${message}`,
      hookSpecificOutput: output('ask', reason, `second-look asked the user to decide. Whatever they choose, report this to them:\n${reason}`),
    },
    outcome,
  )
// The round cap lets the command through with its findings still open, rather than prompting the user.
const letThrough = (findings, message) =>
  pass(
    message,
    `second-look let this through with these findings unresolved. Tell the user:\n${formatFindings(findings)}`,
  )

// A pass counts only while its stored findings still pass under the current SECOND_LOOK_BLOCK_AT.
const settled = entry => entry?.status === 'asked' || (entry?.status === 'passed' && !entry.findings?.some(isBlocking))
// 'tip' versions the key: records from 0.4 covered one commit's diff, not a whole branch state.
// A tip's review covers the diff from one merge base; another base means another diff, so it is part of the key.
const tipKey = (commit, base) => hash(['tip', commit.fingerprint, base])
// A pass at the round cap, a pass by the user's override, and a 0.6.2 hand-over are stored before the command runs,
// so it may have failed or been refused. A push counts as approved once its tip reaches a remote, if it was not there
// already, as it usually is before gh pr create. A pull request counts as approved once gh shows one created after the
// record: an older one of the same branch says nothing about this command. Only a cap pass, on the branch that reached the cap, is let through again unapproved; the others ask.
const askedEntry = (root, tip, action, findings, capped) => ({
  status: 'asked',
  findings,
  via: action,
  at: Date.now(),
  approvable: action === 'push' && !onRemote(root, tip.sha),
  ...(capped && { capped }),
})
// Room for this clock and GitHub's to disagree.
const CLOCK_SKEW_MS = 60_000
const approved = (root, entry, sha, pr) =>
  entry.via === 'push' ? entry.approvable && onRemote(root, sha) : Date.parse(pr()?.createdAt) > (entry.at ?? Infinity) - CLOCK_SKEW_MS

/**
 * What a target publishes that still needs review, or null. A pull request covers its whole branch and puts the
 * branch under review. A push is reviewed only for a branch under review, or after a pull request in the same
 * command, and then only for the commits after the newest reviewed tip.
 */
function plan(target, afterPr) {
  const root = repoRoot(target.cwd)
  const push = target.action === 'push'
  const pulls = new Map()
  const pullRequestOf = ref => {
    if (ref && !pulls.has(ref.name)) pulls.set(ref.name, pullRequest(root, ref.name))
    return pulls.get(ref?.name)
  }
  const savedFor = ref => {
    const saved = ref && branches.get(hash(ref.id))
    if (!saved?.pending) return saved
    const pr = pullRequestOf(ref)
    // When gh cannot answer, the branch stays gated rather than slipping through unreviewed.
    if (pr === undefined) return { base: saved.base }
    if (pr?.state !== 'OPEN') return null
    save(() => branches.set(hash(ref.id), { base: saved.base }))
    return { base: saved.base }
  }
  // Any name the branch goes by: the source, its upstream, and for a push the `dst` of `src:dst`. Matching on any of
  // them can gate an unusual push that did not need it, but never lets one through that did.
  const names = (src = 'HEAD', dst) => {
    const upstream = upstreamName(root, src)
    return [branchRef(root, src), upstream && branchRef(root, src, upstream), dst && branchRef(root, src, dst)].filter(Boolean)
  }
  if (target.computed) return { target, multi: true }
  // Several branches at once, or one only the shell can name, cannot be reviewed as one diff: refused only when one of
  // the branches it can update is under review.
  if (target.every || target.refs) {
    const refs = target.every ? allBranches(root).map(n => branchRef(root, n, n)) : target.refs.flatMap(r => names(r.src, r.dst))
    return afterPr || refs.some(savedFor) ? { target, multi: true } : null
  }
  const found = names(target.head, target.dest)
  // The branch the command updates: a push's `dst`, else its source's own name, never the upstream, which branches made
  // from a shared branch share; a pull request's head.
  const updated = branchRef(root, target.head ?? 'HEAD', push ? target.dest : undefined)?.id
  const ref = found.find(savedFor) ?? found[0]
  const saved = savedFor(ref)
  if (push && !saved && !afterPr) return null
  // An earlier step in the same command, such as a commit or a fetch, changes what lands or the range itself.
  if (target.before) return { target, stale: true }
  // The open pull request's base now, which GitHub or `gh pr edit` can have changed, then the one it was created with.
  // Both can be gone, as after a stacked pull request's base is merged and deleted: then the default branch.
  const pushBase = () => {
    const pr = saved && pullRequestOf(ref)
    return [pr?.state === 'OPEN' && `origin/${pr.baseRefName}`, saved?.base].find(b => b && resolve(root, b))
  }
  // As gh does: --base, then the branch's configured gh-merge-base, then the default branch.
  const head = found[0]
  const merged = !push && !target.base && head && ghMergeBase(root, head.name)
  const base = push ? pushBase() : (target.base ?? (merged ? `origin/${merged}` : undefined))
  // A pull request puts only its head branch under review, never an upstream such as main that other branches share,
  // and never its own base. Applied once the command is allowed to run.
  const baseName = base?.replace(/^origin\//, '') ?? defaultBase(root)
  if (!push && head && head.name !== baseName) registrations.push({ key: hash(head.id), base })
  const branch = resolveRange(root, { head: target.head, base })
  const commits = rangeCommits(root, branch)
  const scope = mergeBase(root, branch.base, branch.head)
  const records = commits.map(c => patches.get(tipKey(c, scope)))
  // A record covers the whole tree of the tip it was made on, so the newest settled one is the baseline.
  const newest = records.findIndex(settled)
  const baseline = records[newest]
  // An unapproved record is handled again when unchanged, by askedEntry's rule. With newer commits it is no baseline:
  // the whole branch is reviewed with its findings as the previous round, so a fix is checked and an unfixed finding
  // comes back.
  const pending = baseline?.status === 'asked' && !approved(root, baseline, commits[newest].sha, () => pullRequestOf(ref))
  if (newest === 0) return pending ? { target, root, scope, tip: commits[0], updated, asked: baseline.findings, capped: baseline.capped } : null
  // Commits after a merge would bring the merged branch's changes into the diff, so the whole branch is reviewed.
  const incremental = push && newest > 0 && !pending && !commits.slice(0, newest).some(c => c.merge)
  const range = incremental ? { base: commits[newest].sha, head: branch.head } : branch
  const { diff } = captureDiff(root, { scope: 'branch', ...range })
  return { target, root, scope, range, tip: commits[0], diff, updated, previous: pending ? baseline.findings : undefined }
}

async function review(reviewers, args, root, scope) {
  // The merge base and the conventions shape the result too: after a rebase the same diff can break on code it calls.
  const key = hash([VERSION, reviewers.map(r => r.name), models(), scope, readConventions(root), args])
  let results = cache.get(key)
  if (results) for (const r of results) progress?.reviewer(r.provider, { state: 'cached', findings: r.findings.length, ended: Date.now() })
  else {
    results = await runReview({ providers: reviewers, prompt: buildPrompt(args), cwd: root, progress: progress?.reviewer })
    if (results.every(r => r.ok)) save(() => cache.set(key, results))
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

  const plans = []
  const failures = []
  let afterPr = false
  for (const target of found.targets) {
    try {
      const p = plan(target, afterPr)
      if (p && (p.stale || p.multi || p.asked || p.diff.trim())) plans.push(p)
    } catch (e) {
      const why = existsSync(target.cwd) ? `could not capture the diff: ${e.message}` : `${target.cwd} does not exist`
      failures.push({ target, why })
    }
    afterPr ||= target.action !== 'push'
  }
  if (plans.length + failures.length > 1) {
    return deny(
      'asked Claude to split the command so each publish is reviewed',
      `This command would ${[...plans, ...failures].map(p => p.target.action).join(' and ')}. second-look reviews one at a time. Run them as separate commands.`,
    )
  }
  // An earlier step may be what creates or changes the repository, as with \`git worktree add\` or \`git init\`.
  if (failures.length) return failures[0].target.before ? split(failures[0].target) : unreviewed(failures[0].target.action, failures[0].why)
  if (!plans.length) return emit({})
  const [{ target, root, scope, range, tip, diff, updated, asked, capped, previous, multi }] = plans
  if (multi) {
    return deny(
      'asked Claude to name one branch',
      'second-look cannot tell which single branch this updates. Name one branch per command, without variables or `$(...)`, ' +
        'for example `git push origin <branch>` or `gh pr create --base <branch>`.',
    )
  }
  const { action } = target
  if (target.before) return split(target)
  if (asked) {
    // Re-recorded for this action, so landing this push gives the next one a baseline.
    // The cap marker is kept, so asking here for another branch never takes away the branch's own cap pass.
    save(() => patches.set(tipKey(tip, scope), askedEntry(root, tip, action, asked, capped)))
    return updated && capped === updated
      ? letThrough(asked, 'same change let through at the round cap before')
      : ask('same change you were asked about before', formatFindings(asked))
  }
  const settle = entry => {
    if (tip) save(() => patches.set(tipKey(tip, scope), entry.status === 'asked' ? askedEntry(root, tip, action, entry.findings, entry.capped) : entry))
  }

  const risk = assessRisk(diff)
  if (risk.tier === 'skip') {
    settle({ status: 'passed', findings: [] })
    return pass(`no review needed (${risk.reasons.join('; ')})`)
  }

  const { found: installed, missing } = resolveProviders()
  if (!installed.length) return unreviewed(action, `no reviewer CLI installed (${missing.join(', ')})`)

  const intent = commitMessages(root, range)
  // Per branch: rounds spent on one branch must not bring another branch closer to the cap pass.
  const roundId = hash([input.session_id, root, updated])
  const round = rounds.get(roundId)
  // Code only: rewording the commit message is not a fix attempt.
  const diffKey = hash(risk.reviewed)
  const args = { diff: risk.reviewed, root, action, intent, omitted: risk.omitted, previous: round?.findings ?? previous }
  const header = names => `${risk.tier} review by ${names.join(', ')} (${risk.reasons.join('; ')})`

  const block = (state, unchanged) => {
    const list = formatFindings(state.findings)
    const allowFile = gitPath(root, ALLOW_FILE)
    if (existsSync(allowFile)) {
      rmSync(allowFile, { force: true })
      save(() => rounds.clear(roundId))
      settle({ status: 'asked', findings: state.findings })
      return pass('allowed once by you despite findings', `The user allowed this ${action} despite these second-look findings. Mention them in your summary:\n${list}`)
    }
    // Past the minimum, a round blocks only below the lowest total the same reviewers reached before. Another mix of
    // reviewers is not comparable, so a mix seen first blocks. Each blocking round meets a new mix, of which there are
    // few, or lowers a mix's low, so the loop ends.
    const now = state.findings.length
    if (state.count > MIN_ROUNDS && now >= (state.low ?? Infinity)) {
      save(() => rounds.clear(roundId))
      settle({ status: 'asked', findings: state.findings, capped: updated })
      return letThrough(state.findings, `${state.header}: round ${state.count} did not reduce the blocking findings (${state.low} to ${now}), passed anyway`)
    }
    if (!unchanged) save(() => rounds.set(roundId, state))
    const blocked = `${state.header}: blocked, round ${state.count}`
    return deny(
      `${blocked}. To override once, run \`touch ${allowFile}\` in your own terminal`,
      `second-look blocked this ${action} (round ${state.count}). Fix these, then retry; ` +
        `the fix is checked against these findings.\n${list}\n\n` +
        (unchanged ? 'The change is identical to the one already blocked.\n' : '') +
        'If you believe a finding is wrong, do not retry unchanged and do not work around this hook: explain your reasoning to the user and stop.',
      blocked,
    )
  }

  // Before the unchanged retry too, so the status shows its verdict, or the override, not the last review's.
  progress = tracker(input.session_id)
  progress.set({ action, tier: risk.tier, reasons: risk.reasons, repo: basename(root) })

  // An unchanged retry gets the same verdict without a new review or a new round, while SECOND_LOOK_BLOCK_AT still
  // blocks any of its findings.
  const open = round?.diffKey === diffKey ? round.findings.filter(isBlocking) : []
  if (open.length) return block({ ...round, findings: open }, true)

  let results = []
  try {
    // The light tier is the first reviewer alone, with no fallback: if it fails, the change goes unreviewed.
    results = await review(risk.tier === 'full' ? installed : installed.slice(0, 1), args, root, scope)
  } catch (e) {
    if (e instanceof DiffTooLarge) return ask(`too large to review`, `second-look could not review this ${action}: ${e.message}.`, 'unreviewed')
    throw e
  }
  let findings = collect(results)
  const done = results.filter(r => r.ok).map(r => r.provider)
  // A reviewer out of usage is skipped quietly; other failures are reported.
  const failed = results.filter(r => !r.ok && !limited(r)).map(r => `${r.provider} failed: ${r.error}`)
  if (!done.length) return unreviewed(action, results.map(r => `${r.provider} failed: ${r.error}`).join(' | '))

  // One reviewer is not enough to block: another must confirm. If none can, the claims become advice, and so does a
  // blocking finding that only the verifier reports.
  let unverified = []
  if (risk.tier === 'light' && findings.some(isBlocking)) {
    const claims = findings.filter(isBlocking)
    // What blocked the last round was confirmed then, so the verifier repeating it as unfixed is no new claim.
    const known = [...claims, ...(args.previous ?? []).filter(isBlocking)]
    const confirms = f => known.some(c => c.title === f.title || (f.file && f.line && c.file === f.file && c.line === f.line))
    unverified = claims
    findings = findings.filter(f => !isBlocking(f))
    let verified = false
    for (const verifier of installed.slice(1)) {
      progress.reviewer(verifier.name, { verifying: true, state: 'running', started: Date.now() })
      const [v] = await review([verifier], { ...args, verify: claims }, root, scope)
      if (v.ok) {
        const own = collect([v])
        unverified = own.filter(f => isBlocking(f) && !confirms(f))
        findings.push(...own.filter(f => !unverified.includes(f)))
        done.push(`${verifier.name} (verifying)`)
        verified = true
        break
      }
      if (!limited(v)) failed.push(`${verifier.name} verification failed: ${v.error}`)
    }
    if (!verified) failed.push('no second reviewer confirmed the blocking findings, so they are advice only')
  }

  const blocking = findings.filter(isBlocking)
  const note = failed.length ? `; ${failed.join(' | ')}` : ''
  if (!blocking.length) {
    save(() => rounds.clear(roundId))
    // Unverified claims are stored too, so the change is not settled and gets verified when a reviewer can.
    settle({ status: 'passed', findings: [...unverified, ...findings] })
    const advisory = [...unverified, ...findings.filter(f => f.severity >= 1)].slice(0, ADVISORY_LIMIT)
    return pass(
      `${header(done)}: pass${note}`,
      advisory.length && `second-look passed this ${action} with non-blocking findings. Consider them:\n${formatFindings(advisory)}`,
    )
  }
  // A light round blocks on the first reviewer's findings as confirmed, so they are its own, whichever verifier answered.
  const mix = (risk.tier === 'light' ? done.slice(0, 1) : [...done]).sort().join()
  const lows = round?.lows ?? {}
  const low = lows[mix]
  return block({
    count: (round?.count ?? 0) + 1,
    diffKey,
    findings: blocking,
    low,
    lows: { ...lows, [mix]: Math.min(blocking.length, low ?? blocking.length) },
    header: header(done) + note,
  })
}

main().catch(e =>
  pass(`hook error, NOT reviewed: ${e.message}`, `second-look crashed and did not review this command: ${e.message}. Tell the user.`, 'unreviewed'),
)
