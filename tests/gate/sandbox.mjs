// A throwaway repository with a bare remote, and stub `claude`, `agy` and `gh` programs, to run the real hook against.
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { text } from 'node:stream/consumers'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts')

// Each stub logs its prompt, then answers with the findings in <name>.json, or fails when there is no such file.
const REVIEWER = name => `#!/usr/bin/env node
const fs = require('node:fs')
const dir = ${JSON.stringify('DIR')}
fs.appendFileSync(dir + '/${name}.log', JSON.stringify(fs.readFileSync(0, 'utf8')) + '\\n')
if (!fs.existsSync(dir + '/${name}.json')) { console.error('stub failure'); process.exit(1) }
const structured_output = { summary: 's', findings: JSON.parse(fs.readFileSync(dir + '/${name}.json', 'utf8')) }
console.log(JSON.stringify(${name === 'agy' ? "{ event: 'result', result: { status: 'SUCCESS', structured_output } }" : "{ type: 'result', structured_output }"}))
`
const GH = `#!/usr/bin/env node
const fs = require('node:fs')
const file = ${JSON.stringify('DIR')} + '/pr.json'
if (!fs.existsSync(file)) { console.error('no pull requests found for branch'); process.exit(1) }
const pr = JSON.parse(fs.readFileSync(file, 'utf8'))
console.log(JSON.stringify(pr))
`

export const finding = over => ({
  title: 't', body: 'b', file: 'src/a.js', line: 1, category: 'correctness', severity: 3, confidence: 0.9, failure_scenario: 'x', ...over,
})

export function sandbox(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'second-look-test-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const at = name => join(dir, name)
  const repo = at('repo')
  mkdirSync(at('bin'))
  const program = (name, source) => {
    writeFileSync(at(`bin/${name}`), source.replace('"DIR"', JSON.stringify(dir)))
    chmodSync(at(`bin/${name}`), 0o755)
  }
  program('claude', REVIEWER('claude'))
  program('agy', REVIEWER('agy'))
  program('gh', GH)
  const env = {
    ...process.env,
    PATH: `${at('bin')}${delimiter}${process.env.PATH}`,
    CLAUDE_PLUGIN_DATA: at('data'),
    GIT_CONFIG_GLOBAL: at('gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    SECOND_LOOK: 'on',
    SECOND_LOOK_PROVIDERS: 'claude,agy',
  }
  writeFileSync(at('gitconfig'), '[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n')
  const git = (...args) => execFileSync('git', args, { cwd: existsSync(repo) ? repo : dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  const commit = (path, text, message = `change ${path}`) => {
    mkdirSync(dirname(join(repo, path)), { recursive: true })
    writeFileSync(join(repo, path), text)
    git('add', '-A')
    git('commit', '-qm', message)
  }

  git('init', '-q', '--bare', 'origin.git')
  git('clone', '-q', at('origin.git'), 'repo')
  git('checkout', '-qB', 'main')
  commit('src/a.js', 'export const a = 1\n')
  git('push', '-q', 'origin', 'main')
  git('remote', 'set-head', 'origin', 'main')
  git('checkout', '-qb', 'feat')

  return {
    dir,
    repo,
    git,
    commit,
    /** Replaces a stub with another script; "DIR" in it becomes the sandbox's folder. */
    program,
    /** What a stub reviewer answers from now on; null makes it fail. */
    reviewer: (name, findings) => (findings ? writeFileSync(at(`${name}.json`), JSON.stringify(findings)) : rmSync(at(`${name}.json`), { force: true })),
    /** The pull request gh reports, or null for none. */
    pr: value => (value ? writeFileSync(at('pr.json'), JSON.stringify(value)) : rmSync(at('pr.json'), { force: true })),
    prompts: name => (existsSync(at(`${name}.log`)) ? readFileSync(at(`${name}.log`), 'utf8').trim().split('\n').map(l => JSON.parse(l)) : []),
    /** Runs the manual review and returns its report. */
    review: async (...args) => text(spawn(process.execPath, [join(SCRIPTS, 'review.mjs'), ...args], { cwd: repo, env, stdio: ['ignore', 'pipe', 'inherit'] }).stdout),
    /** Runs the hook on a command: { decision, reason, message, context }. */
    gate: async (command, extra = {}) => {
      const child = spawn(process.execPath, [join(SCRIPTS, 'gate.mjs')], { env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'inherit'] })
      child.stdin.end(JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd: repo, session_id: 's' }))
      const out = JSON.parse((await text(child.stdout)) || '{}')
      const h = out.hookSpecificOutput ?? {}
      return { decision: h.permissionDecision, reason: h.permissionDecisionReason, message: out.systemMessage, context: h.additionalContext }
    },
  }
}
