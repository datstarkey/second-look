// Turns a Bash or PowerShell command line into the gated git action it would perform, if any.
// A small tokenizer, not a full shell parser: it understands quotes, escapes, separators,
// heredocs, env-var prefixes and `bash -c` style wrappers, which covers what agents run.
import { resolve as resolvePath } from 'node:path'

const PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', 'exec', 'nohup', 'command', 'builtin'])
const SHELLS = { bash: false, sh: false, zsh: false, dash: false, cmd: false, pwsh: true, powershell: true }
const ASSIGNMENT = /^[A-Za-z_]\w*=/
const SEPARATORS = ';|&\n(){}'
// Stands in for a command that is only a redirection, such as `> file`, which truncates a file.
const REDIRECT = '>'

function split(line, ps) {
  const cmds = []
  const heredocs = []
  let argv = []
  let word = ''
  let inWord = false
  let quoted = false
  let quote = null
  const esc = ps ? '`' : '\\'
  const endWord = () => {
    if (inWord) argv.push(word)
    word = ''
    inWord = false
    quoted = false
  }
  const endCmd = () => {
    endWord()
    if (argv.length) cmds.push(argv)
    argv = []
  }

  for (let i = 0; i < line.length; i++) {
    const c = line[i]
    if (quote) {
      if (c === quote) quote = null
      else if (quote === '"' && c === esc && (ps || '"\\$`\n'.includes(line[i + 1]))) word += line[++i] ?? ''
      else word += c
    } else if (c === '"' || c === "'") {
      quote = c
      inWord = true
      quoted = true
    } else if (c === esc && i + 1 < line.length) {
      word += line[++i]
      inWord = true
      quoted = true
    } else if (!ps && c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      const m = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(line.slice(i))
      if (m) {
        heredocs.push(m[2])
        i += m[0].length - 1
      }
    } else if (c === '#' && !inWord) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++
    } else if (c === '>' || c === '<' || (c === '&' && line[i + 1] === '>')) {
      // A redirection is not an argument: drop an unquoted fd prefix such as the `2` of `2>&1`, and the target.
      if (!quoted && /^(\d+|\*)$/.test(word)) {
        word = ''
        inWord = false
      } else endWord()
      if (!argv.length) argv.push(REDIRECT)
      i = skipRedirect(line, i)
    } else if (c === '\n' && heredocs.length) {
      endCmd()
      // Skip each pending heredoc body: its lines are data, not commands.
      for (const delim of heredocs.splice(0)) {
        let end = line.indexOf('\n', i + 1)
        while (end !== -1 && line.slice(i + 1, end).trim() !== delim) {
          i = end
          end = line.indexOf('\n', i + 1)
        }
        i = end === -1 ? line.length : end
      }
    } else if (SEPARATORS.includes(c)) {
      endCmd()
    } else if (/\s/.test(c)) {
      endWord()
    } else {
      word += c
      inWord = true
    }
  }
  endCmd()
  return cmds
}

/** Index of the last character of a redirection and its target: `> out.log`, `2>&1`, `&>> log`, `< in`. */
function skipRedirect(line, i) {
  let j = i
  while ('<>&|'.includes(line[j + 1] || ' ')) j++
  if (line[j] === '&' && /[\d-]/.test(line[j + 1] || ' ')) {
    while (/[\d-]/.test(line[j + 1] || ' ')) j++
    return j
  }
  while (line[j + 1] === ' ' || line[j + 1] === '\t') j++
  let quote = null
  for (; j + 1 < line.length; j++) {
    const d = line[j + 1]
    if (quote) quote = d === quote ? null : quote
    else if (d === '"' || d === "'") quote = d
    else if (/\s/.test(d) || SEPARATORS.includes(d)) break
  }
  return j
}

function normalize(argv) {
  if (argv[0] === REDIRECT && argv.length > 1) argv = argv.slice(1)
  let i = 0
  while (i < argv.length && (PREFIX_WORDS.has(argv[i]) || ASSIGNMENT.test(argv[i]))) i++
  if (argv[i] === 'env') {
    i++
    while (i < argv.length && (ASSIGNMENT.test(argv[i]) || argv[i].startsWith('-'))) i++
  }
  const rest = argv.slice(i)
  if (!rest.length) return null
  rest[0] = rest[0].replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()
  return rest
}

function commands(line, ps, depth = 0) {
  return split(line, ps).flatMap(raw => {
    const argv = normalize(raw)
    if (!argv) return []
    if (argv[0] in SHELLS && depth < 3) {
      const k = argv.findIndex((a, n) => n > 0 && /^(-c|-command|\/c)$/i.test(a))
      if (k > 0 && k + 1 < argv.length) return commands(argv.slice(k + 1).join(' '), SHELLS[argv[0]], depth + 1)
    }
    return [argv]
  })
}

const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'])

function gitParts(argv) {
  let i = 1
  let dir = null
  while (i < argv.length && argv[i].startsWith('-')) {
    if (argv[i] === '-C') dir = argv[i + 1]
    if (GIT_VALUE_OPTS.has(argv[i])) i++
    i++
  }
  return { dir, sub: argv[i], args: argv.slice(i + 1) }
}

const PUSH_VALUE_OPTS = new Set(['--repo', '--receive-pack', '--exec', '--push-option', '-o'])

const branchName = ref => ref.replace(/^\+/, '').replace(/^refs\/heads\//, '')

/**
 * @returns {null} when nothing to review; `{ every }` for every branch (`--all`, a `*` refspec); `{ refs }` for several
 * refspecs; else the pushed source ref and, when the refspec names one, the remote branch it updates.
 */
function parsePush(args) {
  const positional = []
  let tags = false
  let every = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (/^(--delete|--dry-run)$/.test(a) || /^-[a-zA-Z]*[dn]/.test(a)) return null
    if (/^(--all|--mirror|--branches)$/.test(a)) every = true
    if (a === '--tags') tags = true
    if (PUSH_VALUE_OPTS.has(a)) i++
    else if (!a.startsWith('-')) positional.push(a)
  }
  const [, ...specs] = positional
  const refs = []
  for (let i = 0; i < specs.length; i++) {
    // `tag <name>` pushes one tag.
    if (specs[i] === 'tag') {
      i++
      continue
    }
    const [src, dst] = specs[i].replace(/^\+/, '').split(':')
    if (src?.includes('*')) every = true
    else if (src) refs.push({ src, dst: dst && branchName(dst) }) // `:branch` deletes
  }
  if (every) return { every }
  // `git push --tags` with no refspec pushes only tags.
  if (!specs.length) return tags ? null : { head: 'HEAD' }
  if (refs.length > 1) return { refs }
  return refs.length ? { head: refs[0].src, dest: refs[0].dst } : null
}

function optionValue(args, long, short) {
  const i = args.findIndex(a => a === long || a === short || a.startsWith(`${long}=`))
  if (i === -1) return undefined
  return args[i].includes('=') ? args[i].split(/=(.*)/s)[1] : args[i + 1]
}

const PREP_GIT = new Set(['add', 'status', 'diff', 'log', 'show', 'fetch', 'rev-parse', 'ls-files', 'remote'])
const CD = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir'])
// Conditions such as PowerShell's `if ($?) { ... }`: they change no files.
const HARMLESS = new Set(['$?', '$lastexitcode', 'true', 'false', 'test', '[', '[['])

function classify(argv) {
  const [name] = argv
  if (CD.has(name)) return { kind: 'cd', dir: argv.find((a, n) => n > 0 && !a.startsWith('-')) }
  if (HARMLESS.has(name)) return { kind: 'prep' }
  if (name === 'gh' && argv[1] === 'pr' && argv[2] === 'create') {
    const args = argv.slice(3)
    const base = optionValue(args, '--base', '-B')
    const head = optionValue(args, '--head', '-H')
    return { kind: 'publish', action: 'open a pull request', base: base && `origin/${base}`, head: head?.includes(':') ? undefined : head }
  }
  if (name !== 'git') return { kind: 'other' }
  const { dir, sub, args } = gitParts(argv)
  if (sub === 'push') {
    const push = parsePush(args)
    return push ? { kind: 'publish', action: 'push', dir, ...push } : { kind: 'prep' }
  }
  return PREP_GIT.has(sub) ? { kind: 'prep' } : { kind: 'other' }
}

/**
 * @returns {null | { targets: object[] }} every push or pull request in the command, in order.
 * A target's `before` is the first earlier step that could change what it publishes, such as a commit.
 */
export function detect(command, { cwd, ps }) {
  let dir = cwd
  let before = null
  const targets = []
  for (const argv of commands(command, ps)) {
    const c = classify(argv)
    if (c.kind === 'cd') dir = c.dir ? resolvePath(dir, c.dir) : dir
    else if (c.kind === 'other') before ??= argv.join(' ')
    else if (c.kind === 'publish') {
      const { kind, dir: at, ...rest } = c
      targets.push({ ...rest, cwd: at ? resolvePath(dir, at) : dir, before })
    }
  }
  return targets.length ? { targets } : null
}
