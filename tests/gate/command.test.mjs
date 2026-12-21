import assert from 'node:assert/strict'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { detect } from '../../scripts/lib/command.mjs'

const PR = { action: 'open a pull request', cwd: '/w', before: null, base: undefined, head: undefined }
const PUSH = { action: 'push', cwd: '/w', before: null, head: 'HEAD' }
const heredoc = text => `"$(cat <<'EOF'\n${text}\nEOF\n)"`
const targets = (command, ps = false) => detect(command, { cwd: '/w', ps })?.targets ?? null

const one = {
  'gh pr create --fill': PR,
  'gh pr new --fill': PR,
  'gh pr -R o/r create --fill': PR,
  'gh -R o/r pr create': PR,
  // Continuations, quotes and substitutions
  'git fetch && \\\ngh pr create --fill': PR,
  'gh pr create --title x \\\n--base dev': { ...PR, base: 'origin/dev' },
  [`gh pr create --title x --body ${heredoc('handle "can\'t open" (now)')} --base dev`]: { ...PR, base: 'origin/dev' },
  [`BODY=${heredoc('it "can\'t"')} && gh pr create --body "$BODY"`]: PR,
  "gh pr create --body \"$(cat <<EOF\nit's\nEOF)\" --base dev": { ...PR, base: 'origin/dev' },
  "gh pr create --title $'can\\'t' --base dev": { ...PR, base: 'origin/dev' },
  'gh pr create --title ${TITLE} --base dev': { ...PR, base: 'origin/dev' },
  'URL="$(gh pr create --fill)"': PR,
  'URL=`gh pr create --fill`': PR,
  'echo "$(gh pr create --fill)"': PR,
  // Wrappers
  'env -u GITHUB_TOKEN A=1 gh pr create': PR,
  '/usr/bin/env gh pr create': PR,
  'timeout -k 5 60 gh pr create': PR,
  "bash -lc 'gh pr create --fill'": PR,
  'bash -c "URL=$(gh pr create --fill)"': PR,
  "bash -euo pipefail -c 'gh pr create --fill'": PR,
  // Directories
  '(cd ../other && git status) && gh pr create': PR,
  "bash -c 'cd ../other' && gh pr create": PR,
  '(cd ../other && gh pr create)': { ...PR, cwd: '/other' },
  'cd ../other && gh pr create': { ...PR, cwd: '/other' },
  'cd ~/r && gh pr create': { ...PR, cwd: join(homedir(), 'r') },
  'git -C "$HOME/r" push': { ...PUSH, cwd: join(homedir(), 'r') },
  // Options
  'gh pr create -Bdev': { ...PR, base: 'origin/dev' },
  'gh pr create -dB dev': { ...PR, base: 'origin/dev' },
  'gh pr create --base=dev -Hfeat': { ...PR, base: 'origin/dev', head: 'feat' },
  'gh pr create --head "$(git branch --show-current)"': PR,
  'gh pr create --base "$BASE"': { ...PR, base: 'origin/$BASE', computed: true },
  // Pushes
  'git push': PUSH,
  'git push -u origin feat 2>&1': { ...PUSH, head: 'feat', dest: undefined },
  'git push \\\n  origin feat': { ...PUSH, head: 'feat', dest: undefined },
  'git push origin a:b': { ...PUSH, head: 'a', dest: 'b' },
  'git push -u origin "$(git branch --show-current)"': { ...PUSH, dest: undefined },
  'git push origin $(git rev-parse --abbrev-ref HEAD) --force': { ...PUSH, dest: undefined },
}
for (const [command, want] of Object.entries(one)) test(`detects ${JSON.stringify(command)}`, () => assert.deepEqual(targets(command), [want]))

test('a name only the shell can compute may be any branch', () => {
  for (const c of ['git push origin "$BRANCH"', 'git push origin ${BRANCH}', 'git push origin HEAD:$BRANCH', 'git push --all'])
    assert.equal(targets(c)[0].every, true, c)
})

test('an earlier step that can change what lands is reported', () => {
  const before = c => targets(c)[0].before
  assert.match(before(`git commit -m ${heredoc('handle "can\'t open"')} && gh pr create`), /^git commit/)
  assert.match(before('OUT="$(git commit -am x)" && gh pr create'), /^git commit/)
  assert.equal(before('(git commit -am x) && gh pr create'), 'git commit -am x')
  assert.equal(before('> file && gh pr create'), '>')
})

test('text that only mentions a gated command is ignored', () => {
  for (const c of [
    'echo "gh pr create"',
    "git commit -m 'then gh pr create'",
    `git commit -m ${heredoc('gh pr create')}`,
    'cat <<EOF\ngh pr create\nEOF',
    '# gh pr create',
    'gh pr list',
    'git push --delete origin x',
    'git push origin :$BRANCH',
    'git push origin "refs/tags/v$VERSION"',
    'git push --tags',
  ])
    assert.equal(targets(c), null, c)
})

test('PowerShell', () => {
  assert.deepEqual(targets('git fetch; `\r\ngh pr create --fill', true), [PR])
  assert.deepEqual(targets('git status; if ($?) { git push }', true), [PUSH])
  assert.equal(targets("git commit -m @'\ncan't\n'@; gh pr create", true)[0].before, "git commit -m can't")
})
