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

const COMMIT_VALUE_LONG = new Set(['--file', '--reuse-message', '--reedit-message', '--fixup', '--squash', '--author', '--date', '--cleanup', '--template', '--trailer', '--pathspec-from-file'])

// Agents often write `-m "$(cat <<'EOF' ... EOF)"`; reviewers should see only the message.
const unwrapHeredoc = m => /^\$\(cat <<-?\s*['"]?(\w+)['"]?\n([\s\S]*?)\n\s*\1\s*\)$/.exec(m.trim())?.[2] ?? m

function parseCommit(args) {
  const o = { all: false, amend: false, include: false, paths: [], messages: [] }
  parseCommitArgs(args, o)
  o.messages = o.messages.map(unwrapHeredoc)
  return o
}

function parseCommitArgs(args, o) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      o.paths.push(...args.slice(i + 1))
      break
    }
    if (a.startsWith('--')) {
      const [name, value] = a.split(/=(.*)/s)
      if (name === '--all') o.all = true
      else if (name === '--amend') o.amend = true
      else if (name === '--include') o.include = true
      else if (name === '--message') o.messages.push(value ?? args[++i])
      else if (/^--(pathspec-from-file|patch|interactive)$/.test(name)) o.unsupported = name
      else if (COMMIT_VALUE_LONG.has(name) && value === undefined) i++
    } else if (a.startsWith('-') && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]
        if (ch === 'a') o.all = true
        else if (ch === 'i') o.include = true
        else if (ch === 'p') o.unsupported = '-p'
        else if ('mFCct'.includes(ch)) {
          const value = a.slice(k + 1) || args[++i]
          if (ch === 'm') o.messages.push(value)
          break
        } else if ('Su'.includes(ch)) break
      }
    } else {
      o.paths.push(a)
    }
  }
}

const PUSH_VALUE_OPTS = new Set(['--repo', '--receive-pack', '--exec', '--push-option', '-o'])

const ONE_REF = 'Push one branch per command, for example `git push origin <branch>`, so second-look can review what it lands.'

/** @returns {null} when nothing to review, `{ error }`, or the range to review. */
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
  const [remote, refspec, ...more] = positional
  if (every || more.length) return { error: ONE_REF }
  // `git push --tags` with no refspec pushes only tags.
  if (!refspec) return tags ? null : { preferUpstream: true }
  const [src, dst = src] = refspec.replace(/^\+/, '').split(':')
  if (!src) return null // `git push origin :branch` deletes
  const branch = dst.replace(/^refs\/heads\//, '')
  return { head: src, remoteBase: `${remote}/${branch}` }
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
  if (sub === 'commit') {
    const opts = parseCommit(args)
    if (opts.unsupported) {
      return {
        kind: 'invalid',
        error: `second-look cannot replay \`git commit ${opts.unsupported}\`. Stage the changes with \`git add <paths>\` as its own command, then run \`git commit\` without it.`,
      }
    }
    return { kind: 'commit', dir, opts }
  }
  if (sub === 'push') {
    const push = parsePush(args)
    if (push?.error) return { kind: 'invalid', error: push.error }
    return push ? { kind: 'publish', action: 'push', dir, ...push } : { kind: 'prep' }
  }
  // An interactive or stdin-fed add cannot be replayed, so it must run on its own before a commit.
  if (sub === 'add' && args.some(a => /^--(patch|interactive|edit|pathspec-from-file)\b/.test(a) || /^-[a-zA-Z]*[pie]/.test(a))) return { kind: 'other' }
  if (PREP_GIT.has(sub)) return { kind: 'prep', dir, add: sub === 'add' && ['add', ...args] }
  return { kind: 'other' }
}

/** steps: the `git add` runs before the commit, replayed on a copy of the index to get what lands. */
function toTarget(c, cwd, steps) {
  if (c.kind === 'publish') {
    return { kind: 'publish', action: c.action, cwd, scope: 'branch', head: c.head, remoteBase: c.remoteBase, base: c.base, preferUpstream: c.preferUpstream }
  }
  const { all, amend, include, paths, messages } = c.opts
  const target = { kind: 'commit', action: 'commit', cwd, scope: 'index', against: amend ? 'HEAD~1' : 'HEAD', intent: messages.join('\n\n') }
  // `git commit -- <paths>` (--only) commits HEAD plus those paths, ignoring anything else staged.
  if (paths.length && !include) return { ...target, steps: [{ cwd, only: paths }] }
  return {
    ...target,
    steps: [...steps, ...(paths.length ? [{ cwd, args: ['add', '--', ...paths] }] : []), ...(all ? [{ cwd, args: ['add', '-u'] }] : [])],
  }
}

const actionName = c => (c.kind === 'commit' ? 'commit' : c.action)

/**
 * @returns {null | { error: string } | { target: object, then?: object }}
 * `then` is a publish step chained directly after a commit (`git commit && git push`).
 */
export function detect(command, { cwd, ps }) {
  let dir = cwd
  const steps = []
  let before = null
  let after = null
  let target = null
  let then = null
  for (const argv of commands(command, ps)) {
    const c = classify(argv)
    if (c.kind === 'invalid') return { error: c.error }
    const at = c.dir ? resolvePath(dir, c.dir) : dir
    if (target) {
      if (c.kind === 'prep' && !c.add) continue
      if (c.kind === 'publish' && target.kind === 'commit' && !then && !after) then = toTarget(c, at)
      else if (c.kind === 'commit' || c.kind === 'publish') {
        return {
          error:
            `This command runs \`${argv.join(' ')}\` after the ${actionName(target)}${after ? ` and \`${after}\`` : ''}. second-look reviews ` +
            `one commit, push or pull request per command. Run them as separate commands.`,
        }
      } else after ??= argv.join(' ')
      continue
    }
    if (c.kind === 'cd') dir = c.dir ? resolvePath(dir, c.dir) : dir
    else if (c.kind === 'prep') c.add && steps.push({ cwd: at, args: c.add })
    else if (c.kind === 'other') before ??= argv.join(' ')
    else {
      if (before) {
        return {
          error:
            `This command runs \`${before}\` before the ${actionName(c)}, so second-look cannot see what will actually land. ` +
            `Run the earlier steps first, then run the ${actionName(c)} on its own (\`cd\` and \`git add\` may precede it).`,
        }
      }
      target = toTarget(c, at, steps)
    }
  }
  return target && { target, ...(then && { then }) }
}
