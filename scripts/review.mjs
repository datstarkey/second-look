// Manual review entry point for the skill. Prints a markdown report.
import { posix } from 'node:path'
import { parseArgs } from 'node:util'
import { captureDiff, commitMessages, findFiles, repoRoot } from './lib/diff.mjs'
import { buildPrompt } from './lib/prompt.mjs'
import { assessRisk } from './lib/risk.mjs'
import { collect, formatFindings, isBlocking, resolveProviders, runReview } from './lib/review.mjs'

const { values: opt } = parseArgs({
  options: {
    scope: { type: 'string', default: 'uncommitted' },
    base: { type: 'string' },
    commit: { type: 'string' },
    focus: { type: 'string' },
    providers: { type: 'string' },
    tier: { type: 'string', default: 'full' },
  },
})

const root = repoRoot(process.cwd())

// Claude Code reads CLAUDE.md (or .claude/CLAUDE.md); Codex and Antigravity read AGENTS.md. A directory with only
// one of them gives the other agents no instructions there, so suggest linking the missing name to the existing one.
function missingInstructionLinks() {
  const dirs = new Map()
  for (const file of findFiles(root, ['CLAUDE.md', 'AGENTS.md'])) {
    const name = posix.basename(file)
    let dir = posix.dirname(file)
    if (name === 'CLAUDE.md' && posix.basename(dir) === '.claude') dir = posix.dirname(dir)
    const has = dirs.get(dir) ?? {}
    const target = posix.relative(dir, file)
    // Prefer CLAUDE.md beside AGENTS.md over .claude/CLAUDE.md.
    if (!has[name] || !target.includes('/')) has[name] = target
    dirs.set(dir, has)
  }
  return [...dirs].flatMap(([dir, has]) => {
    if (has['CLAUDE.md'] && has['AGENTS.md']) return []
    const [target, missing] = has['CLAUDE.md'] ? [has['CLAUDE.md'], 'AGENTS.md'] : [has['AGENTS.md'], 'CLAUDE.md']
    return [{ target, link: posix.join(dir, missing) }]
  })
}

// Link paths are relative to the root; a relative symlink target resolves against the link's own directory.
const sh = s => `'${s.replaceAll("'", `'\\''`)}'`
const win = s => `"${s.replaceAll('/', '\\')}"`
const linkCommand = ({ target, link }) =>
  process.platform === 'win32' ? `mklink ${win(link)} ${win(target)}` : `ln -s ${sh(target)} ${sh(link)}`

const links = missingInstructionLinks()
if (links.length) {
  console.log('## Missing agent instructions\n')
  console.log('These directories have only one of CLAUDE.md and AGENTS.md. To link the missing one, run from the repository root:\n')
  console.log(`\`\`\`\n${links.map(linkCommand).join('\n')}\n\`\`\`\n`)
}

const { diff, range } = captureDiff(root, { ...opt, untracked: true })
if (!diff.trim()) {
  console.log(`No changes in scope "${opt.scope}".`)
  process.exit(0)
}

const risk = assessRisk(diff)
console.log(`Scope: ${opt.scope}. Risk: ${risk.tier} (${risk.reasons.join('; ')}), ${risk.files} file(s).`)
const tier = opt.tier === 'auto' ? risk.tier : opt.tier
if (tier === 'skip') {
  console.log('Triage says no review is needed. Re-run with --tier full to review anyway.')
  process.exit(0)
}

const { found, missing } = resolveProviders(opt.providers)
if (missing.length) console.log(`Not installed, skipped: ${missing.join(', ')}`)
const providers = tier === 'light' ? found.slice(0, 1) : found
if (!providers.length) {
  console.log('No reviewer CLI available.')
  process.exit(1)
}

// A forced review of a docs-only change still needs something to review.
const reviewed = risk.reviewed || diff
const prompt = buildPrompt({
  diff: reviewed,
  root,
  action: 'land',
  intent: range ? commitMessages(root, range) : undefined,
  focus: opt.focus,
  omitted: risk.reviewed ? risk.omitted : [],
})
console.log(`Reviewing with: ${providers.map(p => p.name).join(', ')}\n`)
// The skill runs in the background, so reviewers get longer than in the gate; 540 s stays under the Bash tool's 600 s cap.
const timeoutMs = Number(process.env.SECOND_LOOK_TIMEOUT ?? 540) * 1000
const results = await runReview({ providers, prompt, cwd: root, timeoutMs })

for (const r of results) {
  console.log(`## ${r.provider}`)
  if (!r.ok) console.log(`INCOMPLETE: ${r.error}\n`)
  else {
    const findings = collect([r])
    const blocking = findings.filter(isBlocking).length
    console.log(`${r.summary}\n${blocking} finding(s) would block a commit.\n\n${formatFindings(findings) || 'No findings.'}\n`)
  }
}
