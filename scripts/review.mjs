// Manual review entry point for the skill. Prints a markdown report.
import { parseArgs } from 'node:util'
import { captureDiff, commitMessages, repoRoot } from './lib/diff.mjs'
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
const results = await runReview({ providers, prompt, cwd: root })

for (const r of results) {
  console.log(`## ${r.provider}`)
  if (!r.ok) console.log(`INCOMPLETE: ${r.error}\n`)
  else {
    const findings = collect([r])
    const blocking = findings.filter(isBlocking).length
    console.log(`${r.summary}\n${blocking} finding(s) would block a commit.\n\n${formatFindings(findings) || 'No findings.'}\n`)
  }
}
