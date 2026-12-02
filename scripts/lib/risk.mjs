// Cheap, deterministic triage: decides whether a diff is worth an external review at all,
// and how many reviewers it gets. No model call, so it runs on every gated command.

const NO_REVIEW_PATH =
  /\.(css|scss|sass|less|styl|md|mdx|txt|rst|adoc|png|jpe?g|gif|svg|ico|webp|avif|woff2?|ttf|otf|eot|snap)$|(^|\/)(docs?|\.changeset)\/|(^|\/)(LICENSE|CHANGELOG|README)[^/]*$|(^|\/)(package-lock\.json|bun\.lockb?|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|poetry\.lock|uv\.lock|Gemfile\.lock|composer\.lock|go\.sum|packages\.lock\.json)$/i

const SENSITIVE_PATH =
  /(^|[/._-])(auth(?:[nz]|entication|ori[sz]\w*)?|oauth\w*|security|crypto\w*|permissions?|sessions?|passwords?|secrets?|tokens?|payments?|billing|migrations?)([/._-]|$)|\.sql$|(^|\/)Dockerfile|(^|\/)\.github\/workflows\/|\.tf$|(^|\/)\.env|(^|\/)(\.husky|\.githooks)\/|(^|\/)(package\.json|requirements[^/]*\.txt|pyproject\.toml|Cargo\.toml|go\.mod|Gemfile|[^/]+\.csproj)$/i

const SENSITIVE_CODE =
  /\b(password|passwd|api[_-]?key|private[_-]?key|access[_-]?token|client[_-]?secret|jwt|csrf|cors|eval|execSync|execFile|child_process|subprocess|os\.system|innerHTML|dangerouslySetInnerHTML|\{@html|DROP\s+TABLE|DELETE\s+FROM|TRUNCATE|rm\s+-rf|chmod|sudo|pickle\.loads|yaml\.load|deserializ\w*|unsafe)\b/i

const FULL_REVIEW_LINES = 300

export function parseDiff(diff) {
  const files = []
  let cur
  for (const line of diff.split('\n')) {
    const header = line.match(/^diff --git "?a\/(.+?)"? "?b\/(.+?)"?$/)
    if (header) {
      cur = { path: header[2], lines: [], deleted: false }
      files.push(cur)
    } else if (!cur || line.startsWith('+++ ') || line.startsWith('--- ')) {
      continue
    } else if (line.startsWith('deleted file mode')) {
      cur.deleted = true
    } else if (line[0] === '+' || line[0] === '-') {
      cur.lines.push(line.slice(1))
    }
  }
  return files
}

/** @returns {{ tier: 'skip'|'light'|'full', reasons: string[], codeLines: number, files: number }} */
export function assessRisk(diff) {
  const files = parseDiff(diff)
  const code = files.filter(f => !NO_REVIEW_PATH.test(f.path))
  const codeLines = code.reduce((n, f) => n + f.lines.length, 0)
  const base = { codeLines, files: files.length }

  if (!code.length) return { ...base, tier: 'skip', reasons: ['only docs, styles, assets or lockfiles changed'] }

  const reasons = []
  const paths = code.filter(f => SENSITIVE_PATH.test(f.path)).map(f => f.path)
  if (paths.length) reasons.push(`sensitive paths: ${paths.slice(0, 5).join(', ')}`)
  const hits = new Set(code.flatMap(f => f.lines.flatMap(l => l.match(SENSITIVE_CODE)?.[0] ?? [])))
  if (hits.size) reasons.push(`sensitive code: ${[...hits].slice(0, 5).join(', ')}`)
  const deleted = code.filter(f => f.deleted).map(f => f.path)
  if (deleted.length) reasons.push(`deleted files: ${deleted.slice(0, 5).join(', ')}`)
  if (codeLines > FULL_REVIEW_LINES) reasons.push(`${codeLines} changed code lines`)

  if (reasons.length) return { ...base, tier: 'full', reasons }
  return { ...base, tier: 'light', reasons: [`${codeLines} changed code lines in ${code.length} file(s)`] }
}
