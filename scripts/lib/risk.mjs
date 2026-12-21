// Cheap, deterministic triage: decides whether a diff is worth an external review at all,
// how many reviewers it gets, and which files reach them. No model call, so it runs on every gated command.
// Missing a sensitive change only downgrades full review to light, but a wrong skip lets code through unreviewed,
// so whatever is not recognised gets a review.

const NO_REVIEW_PATH =
  /\.(css|scss|sass|less|styl|md|rst|adoc|png|jpe?g|gif|ico|webp|avif|woff2?|ttf|otf|eot|snap)$|(^|\/)\.changeset\/|(^|\/)(LICENSE|CHANGELOG|README)(\.(md|txt|rst))?$|(^|\/)(package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|packages\.lock\.json)$/i

// Agent instructions and config change what agents do, so they are never skipped.
const AGENT_CONFIG = /(^|\/)(CLAUDE|AGENTS|SKILL|GEMINI)\.md$|(^|\/)\.(claude|cursor|codex|gemini)\//i

const SENSITIVE_PATH = new RegExp(
  [
    /auth|login|logout|signin|signup|oauth|sso|saml|security|crypto|permission|role|admin|session|password|secret|token|credential|payment|billing|invoice|checkout|stripe|migration|middleware/i.source,
    /hooks\.server|\.remote\.[jt]s$|\.sql$|Dockerfile|\.github\/workflows\/|\.tf$|\.env|\.husky\/|\.githooks\//.source,
    /\.ya?ml$|\.sh$|\.ps1$|\.bat$|\.cmd$/.source,
    /(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|[^/]+\.csproj)$/.source,
    AGENT_CONFIG.source,
  ].join('|'),
  'i',
)

const SENSITIVE_CODE =
  /password|passwd|api_?key|apikey|private_?key|access_?token|client_?secret|jwt|csrf|cors|\beval\b|execSync|execFile|child_process|subprocess|os\.system|innerHTML|dangerouslySetInnerHTML|\{@html|DROP\s+TABLE|DELETE\s+FROM|TRUNCATE|rm\s+-rf|chmod|sudo|pickle\.loads|yaml\.load\(|deserializ|unsafe/i

const COMMENT = /^\s*(\/\/|#|\*|\/\*|<!--|--)/
const FULL_REVIEW_LINES = 300

export function parseDiff(diff) {
  const files = []
  let cur
  for (const line of diff.split('\n')) {
    const header = line.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/)
    if (header) {
      cur = { path: header[2], text: [], added: 0, removed: 0, changed: [], deleted: false }
      files.push(cur)
    }
    if (!cur) continue
    cur.text.push(line)
    if (header || line.startsWith('+++ ') || line.startsWith('--- ')) continue
    if (line.startsWith('deleted file mode')) cur.deleted = true
    else if (line.startsWith('rename from ')) cur.from = line.slice('rename from '.length)
    else if (line[0] === '+' || line[0] === '-') {
      cur[line[0] === '+' ? 'added' : 'removed']++
      cur.changed.push(line.slice(1))
    }
  }
  return files.map(f => ({ ...f, text: f.text.join('\n') }))
}

const isCode = path => AGENT_CONFIG.test(path) || !NO_REVIEW_PATH.test(path)
const paths = f => (f.from ? [f.from, f.path] : [f.path])
const reviewable = f => paths(f).some(isCode)
// Renaming code to a skipped type, such as auth.js to auth.md, removes it from the program.
const removed = f => f.deleted || (reviewable(f) && !isCode(f.path))

/**
 * @returns {{ tier: 'skip'|'light'|'full', reasons: string[], files: number,
 *   reviewed: string, omitted: string[] }} reviewed is the patch of reviewable files only.
 */
export function assessRisk(diff) {
  const files = parseDiff(diff)
  const code = files.filter(reviewable)
  const omitted = files.filter(f => !reviewable(f)).map(f => `${f.path} (+${f.added}/-${f.removed})`)
  const codeLines = code.reduce((n, f) => n + f.changed.length, 0)
  const base = { files: files.length, reviewed: code.map(f => f.text).join('\n'), omitted }

  if (diff.trim() && !files.length) return { ...base, reviewed: diff, tier: 'full', reasons: ['unrecognised diff format'] }
  if (!code.length) return { ...base, tier: 'skip', reasons: ['only docs, styles, assets or lockfiles changed'] }

  const reasons = []
  const sensitive = code.flatMap(paths).filter(p => SENSITIVE_PATH.test(p))
  if (sensitive.length) reasons.push(`sensitive paths: ${sensitive.slice(0, 5).join(', ')}`)
  const hits = new Set(
    code.flatMap(f => f.changed.filter(l => !COMMENT.test(l)).flatMap(l => l.match(SENSITIVE_CODE)?.[0] ?? [])),
  )
  if (hits.size) reasons.push(`sensitive code: ${[...hits].slice(0, 5).join(', ')}`)
  const deleted = code.filter(removed).map(f => f.from ?? f.path).filter(p => !/(^|\/)(tests?|__tests__|spec)\/|\.(test|spec)\.\w+$/.test(p))
  if (deleted.length) reasons.push(`deleted files: ${deleted.slice(0, 5).join(', ')}`)
  if (codeLines > FULL_REVIEW_LINES) reasons.push(`${codeLines} changed code lines`)

  if (reasons.length) return { ...base, tier: 'full', reasons }
  return { ...base, tier: 'light', reasons: [`${codeLines} changed code lines in ${code.length} file(s)`] }
}
