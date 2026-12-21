import { execFileSync } from 'node:child_process'
import { resolve as resolvePath } from 'node:path'

// The prefixes are what parseDiff looks for; diff.noprefix and diff.mnemonicPrefix would change them.
const FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color', '--src-prefix=a/', '--dst-prefix=b/']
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

export const resolve = (cwd, ref) => {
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

/**
 * The branch `name`, or else the one `head` names; id includes the shared git dir so every worktree agrees.
 * Null when detached or unknown.
 */
export function branchRef(cwd, head = 'HEAD', name) {
  try {
    name ||= git(cwd, ['rev-parse', '--abbrev-ref', head]).trim()
    if (!name || name === 'HEAD') return null
    return { name, id: `${resolvePath(cwd, git(cwd, ['rev-parse', '--git-common-dir']).trim())}:${name}` }
  } catch {
    return null
  }
}

/** The remote branch name `head` tracks, which a plain `git push` can update under another name. */
export function upstreamName(cwd, head = 'HEAD') {
  try {
    return git(cwd, ['rev-parse', '--symbolic-full-name', `${head}@{upstream}`]).trim().replace(/^refs\/remotes\/[^/]+\//, '') || null
  } catch {
    return null
  }
}

/** The base gh pr create uses for a branch when --base is not given, from `branch.<name>.gh-merge-base`, or null. */
export function ghMergeBase(cwd, branch) {
  try {
    return git(cwd, ['config', '--get', `branch.${branch}.gh-merge-base`]).trim() || null
  } catch {
    return null
  }
}

/** The branch name of the default base that resolveRange picks, or null. */
export function defaultBase(cwd) {
  const ref = firstResolvedRef(cwd, DEFAULT_BASES)
  return ref && (ref === 'refs/remotes/origin/HEAD' ? git(cwd, ['symbolic-ref', ref]).trim() : ref).replace(/^(refs\/remotes\/)?origin\//, '')
}

/** The commit a branch diff starts from, which a tip's review covers; '' when the two share no history. */
export function mergeBase(cwd, base, head) {
  try {
    return git(cwd, ['merge-base', base, head]).trim()
  } catch {
    return ''
  }
}

/** Local branch names and remote-tracking ones without their remote, which a `*` refspec or `--all` can update. */
export const allBranches = cwd => [
  ...new Set(
    git(cwd, ['for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'])
      .split('\n')
      .filter(r => r && !r.endsWith('/HEAD'))
      .map(r => r.replace(/^refs\/(heads|remotes\/[^/]+)\//, '')),
  ),
]

/**
 * What gh shows for the pull request from this branch: { state, baseRefName, createdAt }, null when it has none, and
 * undefined when gh is missing or fails, so a caller can tell an unknown answer from a negative one.
 */
export function pullRequest(cwd, branch) {
  try {
    const out = execFileSync('gh', ['pr', 'view', branch, '--json', 'state,baseRefName,createdAt'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
    })
    return JSON.parse(out)
  } catch (e) {
    return /no (open )?pull requests? found/i.test(e.stderr ?? '') ? null : undefined
  }
}

/** Whether a remote-tracking branch already contains the commit, which means it has been pushed. */
export const onRemote = (cwd, sha) => Boolean(git(cwd, ['branch', '-r', '--contains', sha]).trim())

const firstResolved = (cwd, refs) => refs.reduce((hit, ref) => hit ?? resolve(cwd, ref), null)
const firstResolvedRef = (cwd, refs) => refs.find(ref => resolve(cwd, ref))
const DEFAULT_BASES = ['refs/remotes/origin/HEAD', 'origin/main', 'origin/master']

/** Base/head commits for a branch-scoped target: explicit base, then the remote default branch. */
export function resolveRange(cwd, { base, head = 'HEAD' }) {
  const headSha = mustResolve(cwd, head, 'head')
  const baseSha = base
    ? mustResolve(cwd, base, 'base')
    : firstResolved(cwd, DEFAULT_BASES)
  if (!baseSha) throw new Error('No base branch found: pass a base, or run `git remote set-head origin -a`')
  return { base: baseSha, head: headSha }
}

// `git diff --no-index` exits 1 when the files differ, which is the expected case here. git lists a repository or
// worktree nested in this one as a single `dir/`, which has no patch.
function untrackedPatch(cwd) {
  const files = git(cwd, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean)
  const diff = files
    .filter(file => !file.endsWith('/'))
    .map(file => {
      try {
        return git(cwd, ['diff', '--no-index', ...FLAGS, '--', '/dev/null', file])
      } catch (e) {
        if (e.status === 1 && !e.stderr) return e.stdout
        throw new Error(`Cannot read untracked file ${file}: ${e.stderr || e.message}`)
      }
    })
    .join('')
  return { diff, nested: files.filter(file => file.endsWith('/')) }
}

const treeOf = (cwd, sha) => (sha === EMPTY_TREE ? sha : git(cwd, ['rev-parse', `${sha}^{tree}`]).trim())

/**
 * scope: staged | uncommitted | branch | commit
 * @returns {{ diff: string, range?: { base: string, head: string }, nested?: string[] }} nested: untracked
 * repositories that are not in the diff.
 */
export function captureDiff(cwd, target) {
  const { scope, commit } = target
  switch (scope) {
    case 'staged':
      return { diff: git(cwd, ['diff', '--cached', ...FLAGS, mustResolve(cwd, 'HEAD', 'ref'), '--']) }
    case 'uncommitted': {
      const tracked = git(cwd, ['diff', ...FLAGS, mustResolve(cwd, 'HEAD', 'ref'), '--'])
      const untracked = untrackedPatch(cwd)
      return { diff: tracked + untracked.diff, nested: untracked.nested }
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
