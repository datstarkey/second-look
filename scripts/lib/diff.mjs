import { execFileSync } from 'node:child_process'
import { resolve as resolvePath } from 'node:path'

const FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']
const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
const MAX_INTENT_CHARS = 5_000

const git = (cwd, args, input) =>
  execFileSync('git', ['-c', 'core.safecrlf=false', ...args], {
    cwd,
    input,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  })

export const repoRoot = cwd => git(cwd, ['rev-parse', '--show-toplevel']).trim()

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
 * scope: staged | uncommitted | paths | branch | commit
 * against: the ref a working-tree diff compares to (HEAD, or HEAD~1 for --amend)
 * @returns {{ diff: string, range?: { base: string, head: string } }}
 */
export function captureDiff(cwd, target) {
  const { scope, against = 'HEAD', untracked, paths, commit } = target
  switch (scope) {
    case 'staged':
      return { diff: git(cwd, ['diff', '--cached', ...FLAGS, mustResolve(cwd, against, 'ref'), '--']) }
    case 'uncommitted': {
      const tracked = git(cwd, ['diff', ...FLAGS, mustResolve(cwd, against, 'ref'), '--'])
      return { diff: untracked ? tracked + untrackedPatch(cwd) : tracked }
    }
    case 'paths':
      return { diff: git(cwd, ['diff', ...FLAGS, mustResolve(cwd, against, 'ref'), '--', ...paths]) }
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

/** Stable content id of a patch: the same change gets the same id whether staged or committed. */
export const patchId = (cwd, diff) => git(cwd, ['patch-id', '--stable'], diff).split(' ')[0] || null

/** Patch id per commit in the range; null for commits without one (merges, empty commits). */
export function commitPatchIds(cwd, { base, head }) {
  const range = `${base}..${head}`
  const ids = new Map(
    git(cwd, ['patch-id', '--stable'], git(cwd, ['log', '-p', ...FLAGS, range]))
      .split('\n')
      .filter(Boolean)
      .map(line => line.split(' ').reverse()),
  )
  return git(cwd, ['rev-list', range]).split('\n').filter(Boolean).map(sha => ids.get(sha) ?? null)
}
