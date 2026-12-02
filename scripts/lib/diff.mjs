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
      if (step.reset) git(root, ['read-tree', resolve(root, 'HEAD') ? 'HEAD' : '--empty'], undefined, env)
      else git(step.cwd, step.args, undefined, env)
    }
    const base = mustResolve(root, against, 'ref')
    const diff = git(root, ['diff', '--cached', ...FLAGS, base, '--'], undefined, env)
    const tree = git(root, ['write-tree'], undefined, env).trim()
    return { diff, fingerprint: `${treeOf(root, base)}:${tree}` }
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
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
