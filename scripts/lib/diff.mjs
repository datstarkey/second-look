import { execFileSync } from 'node:child_process'
import { resolve as resolvePath } from 'node:path'

const FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_INTENT_CHARS = 5_000

const git = (cwd, args) =>
  execFileSync('git', ['-c', 'core.safecrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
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

/** The branch `head` names; id includes the shared git dir so every worktree agrees. Null when detached or unknown. */
export function branchRef(cwd, head = 'HEAD') {
  try {
    const name = git(cwd, ['rev-parse', '--abbrev-ref', head]).trim()
    if (!name || name === 'HEAD') return null
    return { name, id: `${resolvePath(cwd, git(cwd, ['rev-parse', '--git-common-dir']).trim())}:${name}` }
  } catch {
    return null
  }
}

/** Whether gh knows a pull request from this branch, in any state. False when gh is missing or fails. */
export function prExists(cwd, branch) {
  try {
    const out = execFileSync('gh', ['pr', 'view', branch, '--json', 'number', '--jq', '.number'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 15_000,
    })
    return Boolean(out.trim())
  } catch {
    return false
  }
}

/** Whether a remote-tracking branch already contains the commit, which means it has been pushed. */
export const onRemote = (cwd, sha) => Boolean(git(cwd, ['branch', '-r', '--contains', sha]).trim())

const firstResolved = (cwd, refs) => refs.reduce((hit, ref) => hit ?? resolve(cwd, ref), null)

/** Base/head commits for a branch-scoped target: explicit base, then the remote default branch. */
export function resolveRange(cwd, { base, head = 'HEAD' }) {
  const headSha = mustResolve(cwd, head, 'head')
  const baseSha = base
    ? mustResolve(cwd, base, 'base')
    : firstResolved(cwd, ['refs/remotes/origin/HEAD', 'origin/main', 'origin/master'])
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

/**
 * The commits in the range, newest first. fingerprint is the first parent's tree and the commit's own tree,
 * which identify the change by its exact content.
 */
export function rangeCommits(cwd, { base, head }) {
  const commits = git(cwd, ['log', '--format=%H %T %P', `${base}..${head}`])
    .split('\n')
    .filter(Boolean)
    .map(line => line.split(' '))
  const trees = new Map(commits.map(([sha, tree]) => [sha, tree]))
  return commits.map(([sha, tree, parent, ...others]) => ({
    sha,
    fingerprint: `${parent ? (trees.get(parent) ?? treeOf(cwd, parent)) : EMPTY_TREE}:${tree}`,
    merge: others.length > 0,
  }))
}
