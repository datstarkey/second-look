import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const SCHEMA_PATH = join(ROOT, 'schema', 'findings.schema.json')
export const SCHEMA = readFileSync(SCHEMA_PATH, 'utf8')
// One line: a newline in a cmd.exe argument would end the command.
const SCHEMA_ARG = JSON.stringify(JSON.parse(SCHEMA))
export const VERSION = JSON.parse(readFileSync(join(ROOT, '.claude-plugin', 'plugin.json'), 'utf8')).version
const WIN = process.platform === 'win32'

export const SEVERITY = ['nit', 'minor', 'important', 'critical']
const CATEGORIES = ['correctness', 'security', 'data-loss', 'concurrency', 'other']
// Claude first: the light tier runs it alone, and Antigravity, then Codex, must confirm a finding before it blocks.
const DEFAULT_PROVIDERS = 'claude,agy,codex'

// Left to itself, Antigravity can start subagents and read most of the repository: one review took ~290 steps
// and over 4 minutes, where Codex took 31 s. agy has no setting that turns subagents off, so the instruction asks,
// with a tool budget as in jasompi/antigravity-reviewers.
const INSTRUCTION = 'Review the change supplied on stdin. Reply with only the JSON object it describes. ' +
  'Work alone: do not start subagents. Read only the files the change touches and the code it calls, ' +
  'at most 15 tool calls in all, issuing independent reads together in one turn. Then answer.'
const env = name => process.env[`SECOND_LOOK_${name}`]
/** A numeric setting. One that is unset or not a number is the fallback: NaN would silently switch a limit off. */
export const setting = (name, fallback) => {
  const n = parseFloat(env(name))
  return Number.isFinite(n) ? n : fallback
}
const BLOCK_AT = setting('BLOCK_AT', 3)
// One budget for the whole process, reviewers and verifiers together, so the gate reports before its 960 s hook
// limit. Set at import, which is when the hook or the skill started.
const DEADLINE = Date.now() + setting('TIMEOUT', 900) * 1000
// A reviewer that streams progress and then goes quiet this long is treated as stuck.
const STALL_MS = setting('STALL', 180) * 1000
export const models = () => ({ claude: env('CLAUDE_MODEL') ?? 'opus', codex: env('CODEX_MODEL'), agy: env('AGY_MODEL') ?? 'gemini-4-neon-medium' })
const modelArgs = (flag, name) => {
  const model = models()[name]
  return model ? [flag, model] : []
}
// A short line naming the tool call a reviewer is making, for the status mod.
const describe = (tool, input = {}) => {
  const arg = [input.file_path, input.path, input.Path, input.pattern, input.command, input.description].find(v => typeof v === 'string')
  return `${tool}${arg ? ` ${arg}` : ''}`.replace(/\s+/g, ' ').slice(0, 100)
}

// Each provider gets the prompt on stdin and must yield the findings JSON (stdout or outFile).
const PROVIDERS = {
  claude: {
    bin: 'claude',
    // The prompt on stdin becomes /code-review's review target. It runs as a forked subagent with Claude Code's
    // normal tools; git is pre-approved, and plugin-registered MCP tools (workbench's run_in_terminal) are denied.
    // At medium it read one to three files and missed bugs the other reviewers found; high took 110 s, inside agy's time.
    // --safe-mode drops the user's CLAUDE.md, plugins and hooks (a "be brief, no subagents" rule thinned the review);
    // the prompt carries the project conventions, and permissions still apply.
    args: () => [
      '-p', '/code-review high',
      '--safe-mode',
      ...modelArgs('--model', 'claude'),
      // stream-json prints an event per step, which is what the stall check watches.
      '--output-format', 'stream-json',
      '--verbose',
      '--json-schema', SCHEMA_ARG,
      '--allowedTools', 'Bash(git *),Read,Grep,Glob,Agent',
      '--disallowedTools', 'mcp__*',
      '--strict-mcp-config',
      '--no-session-persistence',
    ],
    streams: true,
    activity: {
      from: 'stdout',
      parse: line => {
        const e = JSON.parse(line)
        const tool = e.type === 'assistant' && e.message.content.findLast(c => c.type === 'tool_use')
        return tool && describe(tool.name, tool.input)
      },
    },
    // The forked /code-review calls StructuredOutput itself, so the top-level result event has no structured_output.
    output: stdout => {
      const events = stdout.split('\n').filter(l => l.startsWith('{')).map(l => JSON.parse(l))
      const submitted = events
        .flatMap(e => (e.type === 'assistant' ? e.message.content : []))
        .findLast(c => c.type === 'tool_use' && c.name === 'StructuredOutput')
      if (submitted) return JSON.stringify(submitted.input)
      const result = events.findLast(e => e.type === 'result')
      if (!result || result.is_error) throw new Error(result ? String(result.result).slice(0, 300) : 'no result event')
      // About half the time the fork writes the JSON as text instead of calling StructuredOutput. parseReview still
      // validates it, so prose or an off-schema answer stays an incomplete review.
      return result.structured_output ? JSON.stringify(result.structured_output) : String(result.result)
    },
  },
  codex: {
    bin: 'codex',
    args: outFile => [
      'exec',
      ...modelArgs('-m', 'codex'),
      // Medium effort found the most real defects in flow-next's reviewer study. The prompt already carries the
      // project conventions, and an AGENTS.md loaded again can hand the reviewer the project's workflow role.
      '-c', 'model_reasoning_effort=medium',
      '-c', 'project_doc_max_bytes=0',
      '--sandbox', 'read-only',
      '--ephemeral',
      '--output-schema', SCHEMA_PATH,
      '-o', outFile,
      '-',
    ],
    outFile: true,
    // codex exec logs each command on stderr as a line after an `exec` line.
    activity: {
      from: 'stderr',
      parse: (line, prev) => prev === 'exec' && describe('exec', { command: line.replace(/^\S+ -lc /, '').replace(/ in \/.*$/, '') }),
    },
  },
  // Antigravity ignores piped stdin in -p mode, and stream-json mode auto-approves every tool, so the deny rules
  // are what keep it read-only. agy has no rule for search_web, so it can still search.
  agy: {
    bin: 'agy',
    args: () => [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--json-schema', SCHEMA_ARG,
      '--settings', AGY_SETTINGS,
      ...modelArgs('--model', 'agy'),
    ],
    streams: true,
    input: prompt => `${JSON.stringify({ event: 'user', message: { content: `${INSTRUCTION}\n\n${prompt}` } })}\n`,
    activity: {
      from: 'stdout',
      parse: line => {
        const step = JSON.parse(line).step_update
        if (step?.state === 'ACTIVE') return step.tool_name ? describe(step.tool_name, step.tool_info?.parameters) : 'thinking'
      },
    },
    output: stdout => {
      const line = stdout.split('\n').find(l => l.startsWith('{"event":"result"'))
      if (!line) throw new Error('no result event')
      const { result } = JSON.parse(line)
      if (result.status !== 'SUCCESS' || result.finished_reason) throw new Error(result.error || result.finished_reason || result.status)
      return result.structured_output ? JSON.stringify(result.structured_output) : result.response
    },
  },
}
const AGY_SETTINGS = JSON.stringify({ permissions: { allow: ['read_file(*)'], deny: ['write_file(*)', 'command(*)', 'mcp(*)'] } })

function locate(bin) {
  const r = spawnSync(WIN ? 'where' : 'which', [bin], { encoding: 'utf8' })
  if (r.status !== 0) return null
  const hits = r.stdout.split(/\r?\n/).filter(Boolean)
  return WIN ? (hits.find(p => /\.exe$/i.test(p)) ?? hits.find(p => /\.(cmd|bat)$/i.test(p)) ?? null) : hits[0]
}

/** Resolves a comma list to installed providers, in order. */
export function resolveProviders(list = env('PROVIDERS') ?? DEFAULT_PROVIDERS) {
  const found = []
  const missing = []
  for (const name of list.split(',').map(s => s.trim()).filter(Boolean)) {
    const path = PROVIDERS[name] && locate(PROVIDERS[name].bin)
    if (path) found.push({ name, path })
    else missing.push(name)
  }
  return { found, missing }
}

// The schema has no cmd.exe metacharacters (& | < > ^ %), so quoting for the program's own argv parser is enough.
const quoteWin = s => `"${String(s).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`

// Reviewers must not re-trigger this plugin's own hook if they ever run git.
const childEnv = () => ({ ...process.env, SECOND_LOOK: 'off' })

/** A process and everything it started, as `taskkill /T` finds them: npm's codex is a wrapper around the real program. */
function processTree(pid) {
  const { stdout } = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], { encoding: 'utf8' })
  const rows = (stdout ?? '').split('\n').map(line => line.trim().split(/\s+/).map(Number))
  const tree = [pid]
  for (const parent of tree) tree.push(...rows.filter(row => row[1] === parent).map(row => row[0]))
  return tree
}

function run(path, args, { input, cwd, timeoutMs, stallMs, onData = () => {} }) {
  return new Promise(resolve => {
    // npm installs .cmd shims on Windows, which only start through a shell.
    const shim = WIN && /\.(cmd|bat)$/i.test(path)
    const child = shim
      ? spawn([path, ...args].map(quoteWin).join(' '), { cwd, shell: true, windowsHide: true, env: childEnv() })
      : spawn(path, args, { cwd, windowsHide: true, env: childEnv() })
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let stalled = false
    const kill = () => {
      if (WIN) spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' })
      else
        for (const pid of processTree(child.pid)) {
          try {
            process.kill(pid, 'SIGKILL')
          } catch {}
        }
      // 'close' waits for every holder of the pipes, which can include a process that left the tree.
      child.stdout.destroy()
      child.stderr.destroy()
    }
    const timer = setTimeout(() => {
      timedOut = true
      kill()
    }, timeoutMs)
    let idle
    const alive = () => {
      if (!stallMs) return
      clearTimeout(idle)
      idle = setTimeout(() => {
        stalled = true
        kill()
      }, stallMs)
    }
    alive()
    // Whole characters: a chunk can end inside one.
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', d => {
      stdout += d
      alive()
      onData('stdout', d)
    })
    child.stderr.on('data', d => {
      stderr += d
      alive()
      onData('stderr', d)
    })
    child.stdin.on('error', () => {})
    child.on('error', e => {
      clearTimeout(timer)
      clearTimeout(idle)
      resolve({ code: -1, stdout, stderr: e.message, timedOut, stalled })
    })
    child.on('close', code => {
      clearTimeout(timer)
      clearTimeout(idle)
      resolve({ code, stdout, stderr, timedOut, stalled })
    })
    child.stdin.end(input)
  })
}

const isNum = (v, lo, hi) => typeof v === 'number' && v >= lo && v <= hi
const { properties: TOP } = JSON.parse(SCHEMA)
const onlyKeys = (o, allowed) => Object.keys(o).every(k => Object.hasOwn(allowed, k))

function validFinding(f) {
  return (
    f && typeof f === 'object' && onlyKeys(f, TOP.findings.items.properties) && typeof f.title === 'string' && typeof f.body === 'string' && typeof f.failure_scenario === 'string' &&
    CATEGORIES.includes(f.category) && Number.isInteger(f.severity) && isNum(f.severity, 0, 3) &&
    isNum(f.confidence, 0, 1) && (f.file === null || typeof f.file === 'string') &&
    (f.line === null || Number.isInteger(f.line))
  )
}

/** Throws on anything off-schema, so a malformed review counts as incomplete instead of clean. */
export function parseReview(text) {
  const data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  if (!Array.isArray(data.findings)) throw new Error('response has no findings array')
  if (typeof data.summary !== 'string') throw new Error('response has no summary')
  if (!onlyKeys(data, TOP)) throw new Error(`response has keys outside the schema: ${Object.keys(data).join(', ')}`)
  const bad = data.findings.findIndex(f => !validFinding(f))
  if (bad !== -1) throw new Error(`finding ${bad} does not match the schema: ${JSON.stringify(data.findings[bad]).slice(0, 200)}`)
  return { findings: data.findings, summary: data.summary }
}

// The CLIs' own usage and rate limit errors. Checked only on a failed exit, never on review text, which can quote them.
const LIMIT = /RESOURCE_EXHAUSTED|quota (reached|exceeded)|usage limit|rate[ _]limit[ _](error|reached|exceeded)|429 Too Many Requests/i

// Calls fn(line, previousLine) for each whole line of a stream; a line it cannot parse is skipped.
function lines(fn) {
  let rest = ''
  let prev = ''
  return chunk => {
    const parts = (rest + chunk).split('\n')
    rest = parts.pop()
    for (const raw of parts) {
      const line = raw.trim()
      try {
        fn(line, prev)
      } catch {}
      prev = line
    }
  }
}

async function attempt({ name, path }, prompt, cwd, onActivity) {
  const timeoutMs = DEADLINE - Date.now()
  if (timeoutMs < 1000) return { provider: name, ok: false, error: 'no time left in the review budget' }
  const tmp = mkdtempSync(join(tmpdir(), 'second-look-'))
  const outFile = join(tmp, 'out.json')
  try {
    const provider = PROVIDERS[name]
    const stallMs = provider.streams && STALL_MS
    const { from, parse } = provider.activity ?? {}
    const watch = lines((line, prev) => {
      const activity = parse?.(line, prev)
      if (activity) onActivity(activity)
    })
    const onData = (stream, d) => stream === from && watch(d)
    const r = await run(path, provider.args(outFile), { input: provider.input?.(prompt) ?? prompt, cwd, timeoutMs, stallMs, onData })
    const tail = (r.stderr || r.stdout).trim().slice(-600)
    if (r.stalled) return { provider: name, ok: false, error: `stalled: no output for ${stallMs / 1000}s` }
    if (r.timedOut) return { provider: name, ok: false, error: `ran out of the review budget after ${Math.round(timeoutMs / 1000)}s` }
    if (r.code !== 0) return { provider: name, ok: false, limited: LIMIT.test(tail), error: `exit ${r.code}: ${tail}` }
    const text = provider.outFile && existsSync(outFile) ? readFileSync(outFile, 'utf8') : provider.output?.(r.stdout) ?? r.stdout
    return { provider: name, ok: true, ...parseReview(text) }
  } catch (e) {
    return { provider: name, ok: false, error: `unusable output: ${e.message}` }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

// progress(name, patch) hears each reviewer start, what it is doing, and how it ended.
async function reviewOne(provider, prompt, cwd, progress) {
  progress(provider.name, { state: 'running', started: Date.now() })
  const r = await attempt(provider, prompt, cwd, activity => progress(provider.name, { activity }))
  const end = r.ok
    ? { state: 'done', findings: r.findings.length }
    : { state: 'failed', error: r.error.slice(0, 200), ...(r.limited && { limited: true }) }
  progress(provider.name, { ...end, ended: Date.now() })
  return r
}

export function runReview({ providers, prompt, cwd, progress = () => {} }) {
  return Promise.all(providers.map(p => reviewOne(p, prompt, cwd, progress)))
}

/** A finding blocks only when it is critical, or important too with BLOCK_AT 2, and the reviewer stands behind it. */
export const isBlocking = f =>
  (f.severity >= 3 && f.confidence >= 0.5) ||
  (BLOCK_AT <= 2 && f.severity === 2 && f.confidence >= 0.75 && f.category !== 'other')

export const collect = results =>
  results
    .filter(r => r.ok)
    .flatMap(r => r.findings.map(f => ({ ...f, provider: r.provider })))
    .sort((a, b) => b.severity - a.severity || b.confidence - a.confidence)

export function formatFindings(findings) {
  return findings
    .map(f => {
      const where = f.file ? ` (${f.file}${f.line ? `:${f.line}` : ''})` : ''
      return (
        `- [${SEVERITY[f.severity]}, ${f.category}] ${f.title}${where} [${f.provider}, confidence ${f.confidence}]\n` +
        `  Fails when: ${f.failure_scenario}\n  ${f.body.replace(/\n/g, '\n  ')}`
      )
    })
    .join('\n')
}
