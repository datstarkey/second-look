import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve as resolvePath } from 'node:path'

const FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_INTENT_CHARS = 5_000

const git = (cwd, args, input, env) =>
  execFileSync('git', ['-c', 'core.safecrlf=false', ...args], {
    cwd,
    input,
    env,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })

export const repoRoot = cwd => git(cwd, ['rev-parse', '--show-toplevel']).trim()

/** Tracked and untracked, not ignored, files with one of these names in any directory, relative to the root. */
export const findFiles = (root, names) => [
  ...new Set(
    git(root, ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...names.map(n => `:(glob)**/${n}`)])
      .split('\0')
      .filter(Boolean),
  ),
]

/** Path inside the git dir; correct in linked worktrees, where .git is a file. */
export const gitPath = (cwd, name) => resolvePath(cwd, git(cwd, ['rev-parse', '--git-path', name]).trim())

const resolve = (cwd, ref) => {
  try {
    return git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).trim()
  } catch {
    return null
  }
}

function mustResolve(cwd, ref, what) {
  const sha = resolve(cwd, ref) ?? (ref === 'HEAD' && what === 'ref' ? EMPTY_TREE : null)
  if (!sha) throw new Error(`Cannot resolve ${what} "${ref}"`)
  return sha
}

const firstResolved = (cwd, refs) => refs.reduce((hit, ref) => hit ?? resolve(cwd, ref), null)

/**
 * Base/head commits for a branch-scoped target: explicit base, then the pushed-to remote branch,
 * then upstream, then the remote default branch.
 */
export function resolveRange(cwd, { base, head = 'HEAD', remoteBase, preferUpstream }) {
  const headSha = mustResolve(cwd, head, 'head')
  const baseSha = base
    ? mustResolve(cwd, base, 'base')
    : firstResolved(cwd, [
        ...(remoteBase ? [remoteBase] : []),
        ...(preferUpstream ? [`${head}@{upstream}`] : []),
        'refs/remotes/origin/HEAD',
        'origin/main',
        'origin/master',
      ])
  if (!baseSha) throw new Error('No base branch found: pass a base, or run `git remote set-head origin -a`')
  return { base: baseSha, head: headSha }
}

// `git diff --no-index` exits 1 when the files differ, which is the expected case here.
function untrackedPatch(cwd) {
  const files = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  return files
    .map(file => {
      try {
        return git(cwd, ['diff', '--no-index', ...FLAGS, '--', '/dev/null', file])
      } catch (e) {
        if (e.status === 1 && !e.stderr) return e.stdout
        throw new Error(`Cannot read untracked file ${file}: ${e.stderr || e.message}`)
      }
    })
    .join('')
}

/**
 * What `git commit` would record: replays its staging steps on a copy of the index, so the diff is exactly
 * the commit (`--include`, pathspec magic, `git add` in the same command) and the real index is untouched.
 * fingerprint: the parent and new tree ids, which a commit with this exact content will also have.
 */
export function captureCommit(root, { against, steps }) {
  const tmp = mkdtempSync(join(tmpdir(), 'second-look-index-'))
  const env = { ...process.env, GIT_INDEX_FILE: join(tmp, 'index') }
  try {
    const index = gitPath(root, 'index')
    if (existsSync(index)) copyFileSync(index, env.GIT_INDEX_FILE)
    for (const step of steps) {
      if (step.only) {
        // As `git commit -- <paths>` does: HEAD plus the matching paths the index knows; untracked files stay out.
        const known = git(step.cwd, ['ls-files', '--full-name', '-z', '--', ...step.only], undefined, env)
        git(root, ['read-tree', resolve(root, 'HEAD') ? 'HEAD' : '--empty'], undefined, env)
        if (known) git(root, ['--literal-pathspecs', 'add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'], known, env)
      } else git(step.cwd, step.args, undefined, env)
    }
    const base = mustResolve(root, against, 'ref')
    const diff = git(root, ['diff', '--cached', ...FLAGS, base, '--'], undefined, env)
    const tree = git(root, ['write-tree'], undefined, env).trim()
    return { diff, fingerprint: `${treeOf(root, base)}:${tree}` }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const configured = (root, key) => {
  try {
    return Boolean(git(root, ['config', '--get', key]).trim())
  } catch {
    return false
  }
}

/**
 * Whether staging the changed files would run a clean filter such as Git LFS. Git LFS is often configured
 * globally, so this checks the changed files' attributes, not just the config.
 */
function filteredChanges(root) {
  const changed = git(root, ['ls-files', '-z', '--modified', '--others', '--exclude-standard'])
  if (!changed) return false
  const attrs = git(root, ['check-attr', '-z', '--stdin', 'filter'], changed).split('\0')
  const names = new Set(attrs.filter((_, i) => i % 3 === 2 && !['unspecified', 'unset', 'set', ''].includes(attrs[i])))
  return [...names].some(name => configured(root, `filter.${name}.clean`) || configured(root, `filter.${name}.process`))
}

/** Why the staging steps cannot be replayed safely before the user approves the command, or null. */
export function replayProblem(root, steps) {
  if (!steps.length) return null
  const sameRepo = cwd => {
    try {
      return repoRoot(cwd) === root
    } catch {
      return false
    }
  }
  if (!steps.every(s => sameRepo(s.cwd))) {
    return 'This command stages files in a different worktree or repository from the commit. Run the `git add` as its own command first, then the commit.'
  }
  if (filteredChanges(root)) {
    return (
      'This repository uses git filters such as Git LFS, and second-look will not run them before the command is approved. ' +
      'Run `git add` as its own command first, then `git commit` without `-a`, `--include` or paths.'
    )
  }
  return null
}

const treeOf = (cwd, sha) => (sha === EMPTY_TREE ? sha : git(cwd, ['rev-parse', `${sha}^{tree}`]).trim())

/**
 * scope: staged | uncommitted | branch | commit
 * against: the ref a working-tree diff compares to (HEAD, or HEAD~1 for --amend)
 * @returns {{ diff: string, range?: { base: string, head: string } }}
 */
export function captureDiff(cwd, target) {
  const { scope, against = 'HEAD', untracked, commit } = target
  switch (scope) {
    case 'staged':
      return { diff: git(cwd, ['diff', '--cached', ...FLAGS, mustResolve(cwd, against, 'ref'), '--']) }
    case 'uncommitted': {
      const tracked = git(cwd, ['diff', ...FLAGS, mustResolve(cwd, against, 'ref'), '--'])
      return { diff: untracked ? tracked + untrackedPatch(cwd) : tracked }
    }
    case 'branch': {
      const range = resolveRange(cwd, target)
      return { diff: git(cwd, ['diff', ...FLAGS, `${range.base}...${range.head}`, '--']), range }
    }
    case 'commit':
      return {
        diff: git(cwd, ['show', '--format=', '--diff-merges=first-parent', ...FLAGS, mustResolve(cwd, commit, 'commit'), '--']),
      }
    default:
      throw new Error(`Unknown scope "${scope}"`)
  }
}

export const commitMessages = (cwd, { base, head }) =>
  git(cwd, ['log', '--format=%B', `${base}..${head}`]).trim().slice(0, MAX_INTENT_CHARS)

/** Fingerprint per commit in the range, matching captureCommit's: first-parent tree and own tree. */
export function commitFingerprints(cwd, { base, head }) {
  const commits = git(cwd, ['log', '--format=%H %T %P', `${base}..${head}`])
    .split('\n')
    .filter(Boolean)
    .map(line => line.split(' '))
  const trees = new Map(commits.map(([sha, tree]) => [sha, tree]))
  return commits.map(([, tree, parent]) => `${parent ? (trees.get(parent) ?? treeOf(cwd, parent)) : EMPTY_TREE}:${tree}`)
}
