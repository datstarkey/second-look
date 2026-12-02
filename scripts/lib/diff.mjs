import { execFileSync } from 'node:child_process'

const FLAGS = ['--no-ext-diff', '--no-textconv', '--no-color']

const git = (cwd, args) =>
  execFileSync('git', ['-c', 'core.safecrlf=false', ...args], {
    cwd,
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })

export const repoRoot = cwd => git(cwd, ['rev-parse', '--show-toplevel']).trim()

const resolve = (cwd, ref) => {
  try {
    return git(cwd, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`]).trim()
  } catch {
    return null
  }
}

export function defaultBase(cwd, { preferUpstream = false } = {}) {
  const refs = ['refs/remotes/origin/HEAD', 'origin/main', 'origin/master']
  for (const ref of preferUpstream ? ['@{upstream}', ...refs] : refs) {
    const sha = resolve(cwd, ref)
    if (sha) return sha
  }
  return null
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

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'

function mustResolve(cwd, ref, what) {
  const sha = resolve(cwd, ref) ?? (ref === 'HEAD' && what === 'ref' ? EMPTY_TREE : null)
  if (!sha) throw new Error(`Cannot resolve ${what} "${ref}"`)
  return sha
}

/**
 * scope: staged | uncommitted | branch | commit
 * against: ref the staged/uncommitted diff compares to (HEAD, or HEAD~1 for --amend)
 */
export function captureDiff(cwd, { scope, against = 'HEAD', base, commit, preferUpstream }) {
  switch (scope) {
    case 'staged':
      return git(cwd, ['diff', '--cached', ...FLAGS, mustResolve(cwd, against, 'ref'), '--'])
    case 'uncommitted':
      return git(cwd, ['diff', ...FLAGS, mustResolve(cwd, against, 'ref'), '--']) + untrackedPatch(cwd)
    case 'branch': {
      const b = base ? mustResolve(cwd, base, 'base') : defaultBase(cwd, { preferUpstream })
      if (!b) throw new Error('No base branch found: pass a base, or run `git remote set-head origin -a`')
      return git(cwd, ['diff', ...FLAGS, `${b}...HEAD`, '--'])
    }
    case 'commit':
      return git(cwd, ['show', '--format=', '--diff-merges=first-parent', ...FLAGS, mustResolve(cwd, commit, 'commit'), '--'])
    default:
      throw new Error(`Unknown scope "${scope}"`)
  }
}
