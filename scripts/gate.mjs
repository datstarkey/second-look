// PreToolUse hook: reviews the diff a git commit / git push / gh pr create is about to land.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { captureDiff, repoRoot } from './lib/diff.mjs'
import { assessRisk } from './lib/risk.mjs'
import { buildPrompt, formatFindings, resolveProviders, runReview } from './lib/review.mjs'

const BLOCK_AT = Number(process.env.SECOND_LOOK_BLOCK_AT ?? 2)
const MAX_ROUNDS = Number(process.env.SECOND_LOOK_MAX_ROUNDS ?? 3)
const DATA = process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'second-look')

const SEP = String.raw`(?:^|[;&|\n{(]|\bthen\s|\bdo\s)\s*`
const GIT = String.raw`git(?:\s+-[cC]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+`
const COMMIT = new RegExp(`${SEP}${GIT}commit\\b([^;&|\\n]*)`)
const PUSH = new RegExp(`${SEP}${GIT}push\\b`)
const PR = new RegExp(String.raw`${SEP}gh\s+pr\s+create\b([^;&|\n]*)`)
const ADD = new RegExp(`${SEP}${GIT}add\\b`)

function detect(command) {
  const commit = COMMIT.exec(command)
  if (commit) {
    const args = commit[1]
    const addsFirst = ADD.exec(command)?.index < commit.index
    const all = /(^|\s)(-[a-zA-Z]*a[a-zA-Z]*|--all)(?=\s|$)/.test(args)
    return {
      kind: 'commit',
      action: 'commit',
      scope: addsFirst || all ? 'uncommitted' : 'staged',
      against: /--amend\b/.test(args) ? 'HEAD~1' : 'HEAD',
    }
  }
  const pr = PR.exec(command)
  if (pr) {
    const base = pr[1].match(/(?:--base|-B)[=\s]+["']?([^\s"']+)/)?.[1]
    return { kind: 'publish', action: 'open a pull request', scope: 'branch', base: base && `origin/${base}` }
  }
  if (PUSH.test(command)) return { kind: 'publish', action: 'push', scope: 'branch', preferUpstream: true }
  return null
}

const emit = obj => {
  process.stdout.write(JSON.stringify(obj))
  process.exit(0)
}
// No permissionDecision on a pass: "allow" would also skip the user's own permission prompt.
const pass = (message, context) =>
  emit({
    ...(message && { systemMessage: `second-look: ${message}` }),
    ...(context && { hookSpecificOutput: { hookEventName: 'PreToolUse', additionalContext: context } }),
  })
const deny = (message, reason) =>
  emit({
    systemMessage: `second-look: ${message}`,
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  })

const readJson = (path, fallback) => {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}
const writeJson = (path, data) => {
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(data))
}

async function main() {
  if (process.env.SECOND_LOOK === 'off') return
  const input = JSON.parse(readFileSync(0, 'utf8'))
  const target = detect(input.tool_input?.command ?? '')
  if (!target) return

  let root
  try {
    root = repoRoot(input.cwd ?? process.cwd())
  } catch {
    return
  }

  const allowOnce = join(root, '.git', 'second-look-allow')
  if (existsSync(allowOnce)) {
    rmSync(allowOnce, { force: true })
    return pass('skipped once (.git/second-look-allow)')
  }

  let diff
  try {
    diff = captureDiff(root, target)
  } catch (e) {
    return pass(`could not capture the ${target.scope} diff, not reviewed: ${e.message}`)
  }
  if (!diff.trim()) return

  const risk = assessRisk(diff)
  if (risk.tier === 'skip') return pass(`no review needed (${risk.reasons.join('; ')})`)

  const { found, missing } = resolveProviders()
  const providers = risk.tier === 'light' ? found.slice(0, 1) : found
  if (!providers.length) return pass(`no reviewer CLI installed (${missing.join(', ')}), not reviewed`)

  const names = providers.map(p => p.name)
  const key = createHash('sha256').update(`${names}\0${BLOCK_AT}\0${diff}`).digest('hex')
  const cacheFile = join(DATA, 'reviews', `${key}.json`)
  let results = readJson(cacheFile, null)
  if (!results) {
    let prompt
    try {
      prompt = buildPrompt({ diff, root, action: target.action })
    } catch (e) {
      return pass(`not reviewed: ${e.message}`)
    }
    results = await runReview({ providers, prompt, cwd: root })
    if (results.every(r => r.ok)) writeJson(cacheFile, results)
  }

  const done = results.filter(r => r.ok)
  const failed = results.filter(r => !r.ok).map(r => `${r.provider} failed: ${r.error}`)
  const header = `${risk.tier} review by ${done.map(r => r.provider).join(', ') || 'nobody'} (${risk.reasons.join('; ')})`
  if (!done.length) return pass(`review incomplete, not blocking. ${failed.join(' | ')}`)

  const blocking = formatFindings(done, BLOCK_AT)
  const roundsFile = join(DATA, 'rounds', `${input.session_id ?? 'none'}-${target.kind}.json`)
  const rounds = readJson(roundsFile, { count: 0, lastKey: null })

  if (!blocking) {
    rmSync(roundsFile, { force: true })
    const advisory = formatFindings(done)
    return pass(
      `${header}: pass${failed.length ? `; ${failed.join(' | ')}` : ''}`,
      advisory && `second-look found only non-blocking issues in this ${target.action}. Consider them:\n${advisory}`,
    )
  }

  // Re-trying an unchanged diff must not count as a new round, or retries alone would get it through.
  if (rounds.lastKey !== key) writeJson(roundsFile, { count: ++rounds.count, lastKey: key })
  if (rounds.count > MAX_ROUNDS) {
    rmSync(roundsFile, { force: true })
    return pass(
      `${header}: still failing after ${MAX_ROUNDS} rounds, letting it through for you to decide`,
      `second-look stopped blocking after ${MAX_ROUNDS} review rounds, but these findings are unresolved. ` +
        `Tell the user plainly that they remain:\n${blocking}`,
    )
  }

  deny(
    `${header}: blocked, round ${rounds.count}/${MAX_ROUNDS}`,
    `second-look adversarial review blocked this ${target.action} (round ${rounds.count} of ${MAX_ROUNDS}). ` +
      `Fix these findings, then retry; the change is reviewed again.\n${blocking}\n\n` +
      `If you believe a finding is wrong, do not work around this hook. Explain why to the user and let them decide: ` +
      `they can allow one attempt with \`touch .git/second-look-allow\`, or set SECOND_LOOK=off.` +
      (failed.length ? `\n(${failed.join(' | ')})` : ''),
  )
}

main().catch(e => pass(`hook error, not reviewed: ${e.message}`))
