// Turns a Bash or PowerShell command line into the gated git action it would perform, if any.
// A small tokenizer, not a full shell parser: it understands quotes, escapes, separators, heredocs, subshells,
// command substitutions, env-var prefixes and `bash -c` style wrappers, which covers what agents run.
import { homedir } from 'node:os'
import { resolve as resolvePath } from 'node:path'

const PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', 'exec', 'nohup', 'command', 'builtin'])
// Commands that run the rest of their arguments: their flags that take a value, and the operands before the command.
const TIMEOUT = { values: ['-k', '--kill-after', '-s', '--signal'], operands: 1 }
const WRAPPERS = { env: { values: ['-u', '--unset', '-C', '--chdir'], chdir: /^(?:-C|--chdir(?:=|$))(.*)$/s }, nice: { values: ['-n', '--adjustment'] }, timeout: TIMEOUT, gtimeout: TIMEOUT }
const SHELLS = { bash: false, sh: false, zsh: false, dash: false, cmd: false, pwsh: true, powershell: true }
const ASSIGNMENT = /^[A-Za-z_]\w*=/
const SEPARATORS = ';|&\n)'
// Stands in for a command that is only a redirection, such as `> file`, which truncates a file.
const REDIRECT = '>'
// PowerShell's call operator, which runs the program a variable or a `(...)` group names. Kept so `& $x` differs from the
// expression `$x`.
const CALL = '&'
// Marks a PowerShell command that starts with a value, which is an expression and not a program: `'text'`, `$x.title`,
// `[DateTime]::Now`, `-1`, or what follows a `(...)` group, such as `.commits[0].oid`. No shell word can hold a NUL.
const EXPRESSION = '\0'
const VALUE = /^[$[@\d-]/

/**
 * @returns {{ nodes: object[], end: number }} the commands from `start` to the unquoted `close`, or to the end of the
 * line. A node is a command `{ argv, subs }`, whose subs are the command substitutions in its arguments, or a
 * `{ scope }` list that runs in a shell of its own, so a `cd` inside does not outlive it. A sub is such a scope with
 * `text`, as its output is captured, and its `raw` source. heredocs are those opened but not read yet, which a
 * subshell shares with the line around it. inDouble: `close` ends a `${...}` inside double quotes, where `'` is text.
 */
function split(line, ps, start = 0, { close = null, heredocs = [], inDouble = false } = {}) {
  const nodes = []
  let argv = []
  let subs = []
  let word = ''
  let inWord = false
  let quoted = false
  let isString = false
  let assigns = false
  let afterGroup = false
  let quote = null
  let ansi = false
  let dropWord = false
  const esc = ps ? '`' : '\\'
  const endWord = () => {
    if (inWord && !dropWord) argv.push(...(ps && !argv.length && (isString || afterGroup || (VALUE.test(word) && !assigns)) ? [EXPRESSION, word] : [word]))
    dropWord &&= !inWord
    word = ''
    inWord = false
    quoted = false
    isString = false
    assigns = false
  }
  const endCmd = () => {
    endWord()
    if (argv.length || subs.length) nodes.push({ argv, subs })
    argv = []
    subs = []
    dropWord = false
    afterGroup = false
  }
  const doubled = () => quote === '"' || (inDouble && !quote)
  // The word keeps the substitution's own text, so a computed argument can be told from a literal one.
  const keep = (from, end, found) => {
    subs.push(...found)
    word += line.slice(from, end + 1)
    inWord = true
    quoted = true
    return end
  }
  const substitute = from => {
    const { nodes: scope, end } = split(line, ps, from + 2, { close: ')' })
    const raw = line.slice(from, end + 1)
    // `$((1 + 2))` runs nothing but the substitutions inside it. `$((cmd) )` is a subshell.
    const arithmetic = !ps && /^\$\(\(.*\)\)$/s.test(raw) && scope.length === 1 && scope[0].scope
    return keep(from, end, arithmetic ? onlySubs(arithmetic) : [{ scope, text: true, raw }])
  }
  const expand = from => {
    const { nodes: parts, end } = split(line, ps, from + 2, { close: '}', inDouble: doubled() })
    return keep(from, end, onlySubs(parts))
  }
  // As a shell does: up to the next unescaped backtick, then one level of escapes comes off before it is parsed.
  const backticks = from => {
    let end = from + 1
    while (end < line.length && line[end] !== '`') end += line[end] === '\\' ? 2 : 1
    const script = line.slice(from + 1, end).replace(doubled() ? /\\([\\`$"])/g : /\\([\\`$])/g, '$1')
    return keep(from, end, [{ scope: split(script, ps).nodes, text: true, raw: line.slice(from, end + 1) }])
  }

  let i = start
  for (; i < line.length; i++) {
    const c = line[i]
    const next = line[i + 1]
    if (c === esc && quote !== "'" && !(ps && quote) && /^\r?\n/.test(line.slice(i + 1, i + 3))) {
      i += next === '\r' ? 2 : 1
    } else if (quote !== "'" && c === '$' && next === '(') {
      i = substitute(i)
    } else if (quote !== "'" && c === '$' && next === '{') {
      i = expand(i)
    } else if (quote !== "'" && c === '`' && !ps) {
      i = backticks(i)
    } else if (quote) {
      if (c === quote) quote = null
      else if (ansi && c === '\\') word += line[++i] ?? ''
      else if (quote === '"' && c === esc && (ps || '"\\$`'.includes(next))) word += line[++i] ?? ''
      else word += c
    } else if (c === close) {
      break
    } else if (close === '}' && c !== '"' && (c !== "'" || inDouble) && c !== esc) {
      word += c
    } else if (ps && c === '@' && !inWord && /^["']\r?\n/.test(line.slice(i + 1, i + 4))) {
      // A PowerShell here-string: text up to a line that starts with its closing quote and `@`. `$(...)` runs in a
      // double-quoted one.
      const found = line.indexOf(`\n${next}@`, i + 2)
      const end = found === -1 ? line.length : found
      isString = true
      inWord = true
      quoted = true
      for (i += line[i + 2] === '\r' ? 4 : 3; i < end; i++) {
        if (next === '"' && line[i] === esc) word += line[++i] ?? ''
        else if (next === '"' && line.startsWith('$(', i)) i = substitute(i)
        else word += line[i]
      }
      i = Math.max(i, end + 2)
    } else if (c === '"' || c === "'") {
      quote = c
      isString ||= !inWord
      ansi = !ps && c === "'" && line[i - 1] === '$'
      inWord = true
      quoted = true
    } else if (c === esc && i + 1 < line.length) {
      word += line[++i]
      inWord = true
      quoted = true
    } else if (!ps && c === '<' && next === '<' && line[i + 2] !== '<') {
      const m = /^<<-?\s*\\?(['"]?)([\w.-]+)\1/.exec(line.slice(i))
      if (m) {
        heredocs.push(m[2])
        i += m[0].length - 1
      }
    } else if (c === '#' && !inWord) {
      while (i + 1 < line.length && line[i + 1] !== '\n') i++
    } else if (!ps && (c === '<' || c === '>') && next === '(') {
      i = substitute(i)
    } else if (c === '>' || c === '<' || (c === '&' && next === '>')) {
      // A redirection is not an argument: drop an unquoted fd prefix such as the `2` of `2>&1`, and the target.
      if (!quoted && /^(\d+|\*)$/.test(word)) {
        word = ''
        inWord = false
      } else endWord()
      if (!argv.length && c !== '<') argv.push(REDIRECT)
      while ('<>&|'.includes(line[i + 1] || ' ')) i++
      dropWord = true
    } else if (c === '\n' && heredocs.length) {
      endCmd()
      i = skipHeredocs(line, i, heredocs.splice(0), close)
    } else if (c === '(') {
      endCmd()
      const inner = split(line, ps, i + 1, { close: ')', heredocs })
      // PowerShell's parentheses only group: a `cd` inside them lasts.
      nodes.push(...(ps ? inner.nodes : [{ scope: inner.nodes }]))
      afterGroup = true
      i = inner.end
    } else if (ps && c === '&' && line[i - 1] !== '&' && !argv.length && !inWord && !/^&(&|\s*\{)/.test(line.slice(i))) {
      argv.push(CALL)
    } else if (SEPARATORS.includes(c) || ('{}'.includes(c) && (ps || (!inWord && (c === '}' || /\s/.test(next ?? ' ')))))) {
      // Bash groups with a brace only when it is a word of its own, unlike those of `@{u}` and `{a,b}`.
      endCmd()
    } else if (/\s/.test(c)) {
      endWord()
    } else {
      word += c
      inWord = true
      assigns ||= c === '='
    }
  }
  endCmd()
  return { nodes, end: i }
}

/** Index of the last character of the heredoc bodies that start after `i`: their lines are data, not commands. */
function skipHeredocs(line, i, delims, close) {
  for (const delim of delims) {
    for (;;) {
      const end = line.indexOf('\n', i + 1)
      const text = line.slice(i + 1, end === -1 ? line.length : end)
      // Bash also ends a heredoc at the `)` of the substitution around it, as in `EOF)`.
      if (close && text.trimStart().startsWith(delim + close)) return line.indexOf(close, i + 1) - 1
      i = end === -1 ? line.length : end
      if (end === -1 || text.trim() === delim) break
    }
  }
  return i
}

const onlySubs = nodes => nodes.flatMap(n => (n.scope ? onlySubs(n.scope) : n.subs))

const programName = word => word.replace(/^.*[\\/]/, '').replace(/\.(exe|cmd|bat)$/i, '').toLowerCase()

/** The command without its prefixes and wrappers, or null, and the directory `env -C` runs it in. */
function normalize(argv) {
  if ((argv[0] === REDIRECT && argv.length > 1) || (argv[0] === CALL && argv.length > 1 && !argv[1].startsWith('$'))) argv = argv.slice(1)
  let i = 0
  let dir
  for (;;) {
    while (i < argv.length && ((PREFIX_WORDS.has(argv[i]) && !/^-[vV]$/.test(argv[i + 1])) || ASSIGNMENT.test(argv[i]))) i++
    if (i >= argv.length) return { argv: null }
    const name = programName(argv[i])
    if (!Object.hasOwn(WRAPPERS, name)) return { argv: [name, ...argv.slice(i + 1)], dir }
    const { values, chdir, operands = 0 } = WRAPPERS[name]
    i++
    while (argv[i]?.startsWith('-')) {
      const at = chdir?.exec(argv[i])
      if (at) dir = at[1] || argv[i + 1]
      i += values.includes(argv[i]) ? 2 : 1
    }
    i += operands
  }
}

function commands(nodes, depth = 0) {
  return nodes.map(node => {
    if (node.scope) return { ...node, scope: commands(node.scope, depth) }
    const { argv, dir } = normalize(node.argv)
    const subs = commands(node.subs, depth)
    if (argv && Object.hasOwn(SHELLS, argv[0]) && depth < 3) {
      const k = argv.findIndex((a, n) => n > 0 && /^(-[a-z]*c|-command|\/c)$/i.test(a))
      if (k > 0 && k + 1 < argv.length) {
        // The outer shell already ran the substitutions it expanded into the script.
        const script = node.subs.reduce((text, { raw }) => text.replace(raw, () => '${_}'), argv.slice(k + 1).join(' '))
        return { subs, dir, scope: commands(split(script, SHELLS[argv[0]]).nodes, depth + 1) }
      }
    }
    return { argv, dir, subs }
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

// Usual ways to compute the current branch's name, which is the same as pushing HEAD, in the directory they run in.
const CURRENT_BRANCH = /^(refs\/heads\/)?(\$\(|`)git (branch --show-current|rev-parse --abbrev-ref HEAD|symbolic-ref --short HEAD)[)`]$/
const literal = (ref, moved) => (moved ? ref : ref?.replace(CURRENT_BRANCH, 'HEAD'))
// Any other variable or substitution: the shell computes the name only when the command runs.
const isComputed = ref => /[$`]/.test(ref ?? '')
// `{a,b}` and `{1..3}`, which the shell turns into several arguments.
const BRACES = /\{[^{}]*(,|\.\.)[^{}]*\}/

const branchName = ref => ref.replace(/^\+/, '').replace(/^refs\/heads\//, '')

/**
 * @returns {null} when nothing to review; `{ every }` when it can update any branch (`--all`, a `*` refspec, a name the
 * shell computes); `{ refs }` for several refspecs; else the pushed source ref and, when the refspec names one, the
 * remote branch it updates.
 */
function parsePush(args, moved) {
  const positional = []
  let tags = false
  let every = false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (/^(--delete|--dry-run|--help|-h)$/.test(a) || /^-[a-zA-Z]*[dn]/.test(a)) return null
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
    const parts = specs[i].replace(/^\+/, '').split(':').map(part => literal(part, moved))
    const [src, dst] = parts
    if (BRACES.test(specs[i])) every = true
    else if (!src || (dst ?? src).startsWith('refs/tags/')) continue // `:branch` deletes
    else if (src.includes('*') || parts.some(isComputed) || (dst === 'HEAD' && src !== 'HEAD')) every = true
    else refs.push({ src, dst: dst && dst !== 'HEAD' ? branchName(dst) : undefined })
  }
  if (every) return { every }
  // `git push --tags` with no refspec pushes only tags.
  if (!specs.length) return tags ? null : { head: 'HEAD' }
  if (refs.length > 1) return { refs }
  return refs.length ? { head: refs[0].src, dest: refs[0].dst } : null
}

// The options of gh pr create that take a value, with their short forms.
const GH_VALUE_OPTS = {
  assignee: 'a', attach: 'attach', base: 'B', body: 'b', 'body-file': 'F', head: 'H', label: 'l', milestone: 'm', project: 'p', recover: 'recover',
  repo: 'R', reviewer: 'r', template: 'T', title: 't',
}

/** Option values by short name. gh also takes them attached (`-Bdev`) or after other short flags (`-dB dev`). */
function ghOptions(args) {
  const found = {}
  for (let i = 0; i < args.length; i++) {
    const [, long, longValue] = /^--([\w-]+)(?:=(.*))?$/s.exec(args[i]) ?? []
    const [, short, attached] = /^-[defw]*([aBbFHlmpRrTt])(.*)$/s.exec(args[i]) ?? []
    const name = short ?? (Object.hasOwn(GH_VALUE_OPTS, long ?? '') ? GH_VALUE_OPTS[long] : null)
    if (name) found[name] = (long ? longValue : attached ? attached.replace(/^=/, '') : undefined) ?? args[++i]
    else if (long === 'help' || args[i] === '-h') found.help = true
  }
  return found
}

/** The arguments of `gh pr create`, or of its alias `new`, else null. gh takes `-R` before either word. */
function ghCreateArgs(argv) {
  const skipRepo = i => {
    while (argv[i]?.startsWith('-')) i += /^(-R|--repo)$/.test(argv[i]) ? 2 : 1
    return i
  }
  const pr = skipRepo(1)
  const sub = skipRepo(pr + 1)
  return argv[pr] === 'pr' && /^(create|new)$/.test(argv[sub]) ? argv.slice(sub + 1) : null
}

const PREP_GIT = new Set(['add', 'status', 'diff', 'log', 'show', 'fetch', 'rev-parse', 'ls-files', 'remote', 'describe', 'merge-base', 'rev-list', 'ls-remote', 'shortlog', 'for-each-ref', 'cat-file', 'ls-tree', 'name-rev', 'blame'])
// These write too, but not in the forms that read.
const readsOnly = (sub, args) => {
  const names = args.filter(a => !a.startsWith('-'))
  if (sub === 'branch') return args[0] === '--show-current'
  if (sub === 'symbolic-ref') return names.length === 1 && !args.some(a => /^(-d|--delete)$/.test(a))
  if (sub === 'tag') return !args.length || /^(-l|--(list|points-at|sort|contains|merged))/.test(args[0])
  return sub === 'config' && (/^(--get.*|--list|-l|get|list)$/.test(args[0]) || (names.length === 1 && !args.some(a => /^(-e|--(edit|add|unset.*|replace-all|remove-section|rename-section))$/.test(a))))
}
const CD = new Set(['cd', 'pushd', 'set-location', 'sl', 'chdir'])
// Conditions such as PowerShell's `if ($?) { ... }` and `command -v gh`, and block ends: they change no files.
const HARMLESS = new Set(['$?', '$lastexitcode', 'true', 'false', 'test', '[', '[[', 'command', 'fi', 'done', 'esac'])
// Inside a command substitution these only produce text, as in `--body "$(cat <<EOF ...)"`.
const TEXT = new Set(
  ('cat echo printf date pwd basename dirname head tail grep rg jq sed awk tr cut sort uniq wc ls seq which uname whoami hostname ' +
    'get-content gc get-date get-location get-childitem join-path out-string write-output select-object select-string ' +
    'convertfrom-json convertto-json where-object foreach-object sort-object measure-object split-path % ? where foreach select sort measure').split(' '),
)
const isAssignment = ([, , operator = '']) => /^[-+*/%?]*=/.test(operator)
const readsGitHub = ([name, noun, verb, ...args]) =>
  name === 'gh' && (/^(view|list|status|token|diff|checks)$/.test(verb) || (noun === 'api' && ![verb, ...args].some(a => /^(-X|--method|-f|-F|--field|--raw-field|--input)/.test(a))))
const onlyText = argv => TEXT.has(argv[0]) || readsGitHub(argv) || (argv[0] === EXPRESSION && !isAssignment(argv))

/** moved: the command runs in another directory than the substitutions in its arguments. */
function classify(argv, moved) {
  const [name] = argv
  if (CD.has(name)) return { kind: 'cd', dir: argv.find((a, n) => n > 0 && !a.startsWith('-')) }
  if (HARMLESS.has(name === EXPRESSION ? argv[1]?.toLowerCase() : name)) return { kind: 'prep' }
  const pr = name === 'gh' && ghCreateArgs(argv)
  if (pr) {
    const { B: base, H: branch, help } = ghOptions(pr)
    if (help) return { kind: 'prep' }
    const head = literal(branch, moved)
    const target = { kind: 'publish', action: 'open a pull request', base: base ? `origin/${base}` : undefined, head: head === 'HEAD' || head?.includes(':') ? undefined : head }
    return isComputed(base) || isComputed(head) ? { ...target, computed: true } : target
  }
  if (name !== 'git') return { kind: 'other' }
  const { dir, sub, args } = gitParts(argv)
  if (sub === 'push') {
    const push = parsePush(args, moved || dir)
    return push ? { kind: 'publish', action: 'push', dir, ...push } : { kind: 'prep' }
  }
  return PREP_GIT.has(sub) || readsOnly(sub, args) ? { kind: 'prep' } : { kind: 'other' }
}

const expandHome = path => path.replace(/^(~|\$HOME|\$\{HOME\})(?=$|[\\/])/, () => homedir())

/**
 * @returns {null | { targets: object[] }} every push or pull request in the command, in order.
 * A target's `before` is the first earlier step that could change what it publishes, such as a commit.
 */
export function detect(command, { cwd, ps }) {
  let before = null
  const targets = []
  const visit = (nodes, dir, text) => {
    for (const { argv, subs = [], scope, dir: moved, text: captured } of nodes) {
      // A substitution runs before the command it is an argument of, even when that command is the publish.
      visit(subs, dir, text)
      const here = moved ? resolvePath(dir, expandHome(moved)) : dir
      if (scope) {
        visit(scope, here, text || captured)
        continue
      }
      const c = argv ? classify(argv, moved) : { kind: 'prep' }
      if (c.kind === 'cd') dir = c.dir ? resolvePath(dir, expandHome(c.dir)) : dir
      else if (c.kind === 'other' && !(text && onlyText(argv))) before ||= argv.slice(argv[0] === EXPRESSION ? 1 : 0).join(' ') || "''"
      else if (c.kind === 'publish') {
        const { kind, dir: at, ...rest } = c
        targets.push({ ...rest, cwd: at ? resolvePath(here, expandHome(at)) : here, before })
      }
    }
  }
  visit(commands(split(command, ps).nodes), cwd, false)
  return targets.length ? { targets } : null
}
