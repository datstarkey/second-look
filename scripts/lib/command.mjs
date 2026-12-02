// Turns a Bash or PowerShell command line into the gated git action it would perform, if any.
// A small tokenizer, not a full shell parser: it understands quotes, escapes, separators,
// heredocs, env-var prefixes and `bash -c` style wrappers, which covers what agents run.
import { resolve as resolvePath } from 'node:path'

const PREFIX_WORDS = new Set(['if', 'then', 'else', 'elif', 'do', 'while', 'until', 'time', '!', 'exec', 'nohup', 'command', 'builtin'])
const SHELLS = { bash: false, sh: false, zsh: false, dash: false, cmd: false, pwsh: true, powershell: true }
const ASSIGNMENT = /^[A-Za-z_]\w*=/
const SEPARATORS = ';|&\n(){}'

function split(line, ps) {
  const cmds = []
  const heredocs = []
  let argv = []
  let word = ''
  let inWord = false
  let quote = null
  const esc = ps ? '`' : '\\'
  const endWord = () => {
    if (inWord) argv.push(word)
    word = ''
    inWord = false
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
    } else if (c === esc && i + 1 < line.length) {
      word += line[++i]
      inWord = true
    } else if (!ps && c === '<' && line[i + 1] === '<' && line[i + 2] !== '<') {
      const m = /^<<-?\s*(['"]?)([\w.-]+)\1/.exec(line.slice(i))
      if (m) {
        heredocs.push(m[2])
        i += m[0].length - 1
      }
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

function normalize(argv) {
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
      else if (COMMIT_VALUE_LONG.has(name) && value === undefined) i++
    } else if (a.startsWith('-') && a.length > 1) {
      for (let k = 1; k < a.length; k++) {
        const ch = a[k]
        if (ch === 'a') o.all = true
        else if (ch === 'i') o.include = true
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

function parsePush(args) {
  const positional = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]
    if (a === '--') {
      positional.push(...args.slice(i + 1))
      break
    }
    if (/^(--delete|--tags|--dry-run|--prune)$/.test(a) || /^-[a-zA-Z]*[dn]/.test(a)) return null
    if (PUSH_VALUE_OPTS.has(a)) i++
    else if (!a.startsWith('-')) positional.push(a)
  }
  const [remote, refspec] = positional
  if (!refspec) return { preferUpstream: true }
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
  if (sub === 'commit') return { kind: 'commit', dir, opts: parseCommit(args) }
  if (sub === 'push') {
    const push = parsePush(args)
    return push ? { kind: 'publish', action: 'push', dir, ...push } : { kind: 'prep' }
  }
  if (PREP_GIT.has(sub)) return { kind: 'prep', add: sub === 'add' }
  return { kind: 'other' }
}

function toTarget(c, cwd, added) {
  if (c.kind === 'publish') {
    return { kind: 'publish', action: c.action, cwd, scope: 'branch', head: c.head, remoteBase: c.remoteBase, base: c.base, preferUpstream: c.preferUpstream }
  }
  const { all, amend, include, paths, messages } = c.opts
  const against = amend ? 'HEAD~1' : 'HEAD'
  const base = { kind: 'commit', action: 'commit', cwd, against, intent: messages.join('\n\n') }
  if (paths.length && !include) return { ...base, scope: 'paths', paths: paths.map(p => resolvePath(cwd, p)) }
  if (added) return { ...base, scope: 'uncommitted', untracked: true }
  if (all || include) return { ...base, scope: 'uncommitted', untracked: false }
  return { ...base, scope: 'staged' }
}

/**
 * @returns {null | { error: string } | { target: object, then?: object }}
 * `then` is a publish step chained after a commit (`git commit && git push`).
 */
export function detect(command, { cwd, ps }) {
  let dir = cwd
  let added = false
  let before = null
  let target = null
  for (const argv of commands(command, ps)) {
    const c = classify(argv)
    if (target) {
      if (c.kind === 'publish' && target.kind === 'commit') return { target, then: toTarget(c, c.dir ? resolvePath(dir, c.dir) : dir) }
      continue
    }
    if (c.kind === 'cd') dir = c.dir ? resolvePath(dir, c.dir) : dir
    else if (c.kind === 'prep') added ||= c.add
    else if (c.kind === 'other') before ??= argv.join(' ')
    else {
      if (before) {
        return {
          error:
            `This command runs \`${before}\` before the ${c.kind === 'commit' ? 'commit' : c.action}, so second-look ` +
            `cannot see what will actually land. Run the earlier steps first, then run the ${c.kind === 'commit' ? 'commit' : c.action} ` +
            `on its own (\`cd\` and \`git add\` may precede it).`,
        }
      }
      target = toTarget(c, c.dir ? resolvePath(dir, c.dir) : dir, added)
    }
  }
  return target && { target }
}
