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
// Claude last: in the one-reviewer tier it would be Claude reviewing Claude's own work.
const DEFAULT_PROVIDERS = 'codex,gemini,claude'

const INSTRUCTION = 'Review the change supplied on stdin. Reply with only the JSON object it describes.'
const env = name => process.env[`SECOND_LOOK_${name}`]
const BLOCK_AT = Number(env('BLOCK_AT') ?? 2)
// One budget for the whole process, reviewers and verifiers together, so the gate reports before its 960 s hook
// limit. Set at import, which is when the hook or the skill started.
const DEADLINE = Date.now() + Number(env('TIMEOUT') ?? 900) * 1000
// A reviewer that streams progress and then goes quiet this long is treated as stuck.
const STALL_MS = Number(env('STALL') ?? 180) * 1000
export const models = () => ({ claude: env('CLAUDE_MODEL') ?? 'opus', codex: env('CODEX_MODEL'), gemini: env('GEMINI_MODEL') })
const modelArgs = (flag, name) => {
  const model = models()[name]
  return model ? [flag, model] : []
}

// Each provider gets the prompt on stdin and must yield the findings JSON (stdout or outFile).
const PROVIDERS = {
  claude: {
    bin: 'claude',
    // The prompt on stdin becomes /code-review's review target. It runs as a forked subagent with Claude Code's
    // normal tools; git is pre-approved, and plugin-registered MCP tools (workbench's run_in_terminal) are denied.
    args: () => [
      '-p', '/code-review medium',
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
      '--sandbox', 'read-only',
      '--ephemeral',
      '--output-schema', SCHEMA_PATH,
      '-o', outFile,
      '-',
    ],
    outFile: true,
  },
  gemini: {
    bin: 'gemini',
    args: () => ['--approval-mode', 'default', '--output-format', 'text', ...modelArgs('--model', 'gemini'), '-p', INSTRUCTION],
  },
  // Antigravity replaces Gemini CLI for accounts that get UNSUPPORTED_CLIENT. It ignores piped stdin in -p mode,
  // and stream-json mode auto-approves every tool, so the deny rules are what keep it read-only.
  // agy has no rule for search_web; it stays available, as Gemini CLI's search does.
  agy: {
    bin: 'agy',
    args: () => [
      '--input-format', 'stream-json',
      '--output-format', 'stream-json',
      '--disable-slash-commands',
      '--json-schema', SCHEMA_ARG,
      '--settings', AGY_SETTINGS,
      ...modelArgs('--model', 'gemini'),
    ],
    streams: true,
    input: prompt => `${JSON.stringify({ event: 'user', message: { content: `${INSTRUCTION}\n\n${prompt}` } })}\n`,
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

/** Resolves a comma list to installed providers, in order; "gemini" falls back to agy. */
export function resolveProviders(list = env('PROVIDERS') ?? DEFAULT_PROVIDERS) {
  const found = []
  const missing = []
  for (const name of list.split(',').map(s => s.trim()).filter(Boolean)) {
    const candidates = name === 'gemini' ? ['gemini', 'agy'] : [name]
    const hit = candidates.map(c => PROVIDERS[c] && { name: c, path: locate(PROVIDERS[c].bin) }).find(c => c?.path)
    if (hit) found.push(hit)
    else missing.push(name)
  }
  return { found, missing }
}

// The schema has no cmd.exe metacharacters (& | < > ^ %), so quoting for the program's own argv parser is enough.
const quoteWin = s => `"${String(s).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`

// Reviewers must not re-trigger this plugin's own hook if they ever run git.
const childEnv = () => ({ ...process.env, SECOND_LOOK: 'off' })

function run(path, args, { input, cwd, timeoutMs, stallMs }) {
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
      else child.kill('SIGKILL')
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
    child.stdout.on('data', d => {
      stdout += d
      alive()
    })
    child.stderr.on('data', d => {
      stderr += d
      alive()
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
  let data = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
  // claude -p --output-format json wraps the answer in a result envelope.
  if (data.type === 'result') data = data.structured_output ?? parseReview(data.result ?? '')
  if (!Array.isArray(data.findings)) throw new Error('response has no findings array')
  if (typeof data.summary !== 'string') throw new Error('response has no summary')
  if (!onlyKeys(data, TOP)) throw new Error(`response has keys outside the schema: ${Object.keys(data).join(', ')}`)
  const bad = data.findings.findIndex(f => !validFinding(f))
  if (bad !== -1) throw new Error(`finding ${bad} does not match the schema: ${JSON.stringify(data.findings[bad]).slice(0, 200)}`)
  return { findings: data.findings, summary: data.summary }
}

async function reviewOne({ name, path }, prompt, cwd) {
  const timeoutMs = DEADLINE - Date.now()
  if (timeoutMs < 1000) return { provider: name, ok: false, error: 'no time left in the review budget' }
  const tmp = mkdtempSync(join(tmpdir(), 'second-look-'))
  const outFile = join(tmp, 'out.json')
  try {
    const provider = PROVIDERS[name]
    const stallMs = provider.streams && STALL_MS
    const r = await run(path, provider.args(outFile), { input: provider.input?.(prompt) ?? prompt, cwd, timeoutMs, stallMs })
    const tail = (r.stderr || r.stdout).trim().slice(-600)
    if (r.stalled) return { provider: name, ok: false, error: `stalled: no output for ${stallMs / 1000}s` }
    if (r.timedOut) return { provider: name, ok: false, error: `ran out of the review budget after ${Math.round(timeoutMs / 1000)}s` }
    if (r.code !== 0) return { provider: name, ok: false, error: `exit ${r.code}: ${tail}` }
    const text = provider.outFile && existsSync(outFile) ? readFileSync(outFile, 'utf8') : provider.output?.(r.stdout) ?? r.stdout
    return { provider: name, ok: true, ...parseReview(text) }
  } catch (e) {
    return { provider: name, ok: false, error: `unusable output: ${e.message}` }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

export function runReview({ providers, prompt, cwd }) {
  return Promise.all(providers.map(p => reviewOne(p, prompt, cwd)))
}

/** A finding blocks only when it is severe and the reviewer stands behind it. */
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
