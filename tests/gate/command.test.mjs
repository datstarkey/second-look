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
  'gh pr create --title "v$((N + (1 * 2)))" --base dev': { ...PR, base: 'origin/dev' },
  'gh pr create --body-file <(cat a) --base dev': { ...PR, base: 'origin/dev' },
  'BODY="$(<body.md)" && gh pr create --body "$BODY"': PR,
  '[ "$(git branch --show-current)" = feat ] && git push': PUSH,
  'URL="$((gh pr create --fill) )"': PR,
  'URL=${URL:-$(gh pr create --fill)}': PR,
  'gh pr create --title ${T:-a "b" ${U}} --base dev': { ...PR, base: 'origin/dev' },
  'git fetch `# get latest` && gh pr create': PR,
  'gh pr create --body "$(git log @{u}.. --oneline)"': PR,
  '{ git status; gh pr create; }': PR,
  'if true; then git status; fi; gh pr create': PR,
  "gh pr create --title \"${T:-\"it's\"}\" --base dev": { ...PR, base: 'origin/dev' },
  "gh pr create --title \"${T:-it's}\" --title ${T/(/_} --base dev": { ...PR, base: 'origin/dev' },
  "git fetch `# \\`it's fine\\` here` && gh pr create": PR,
  'T="${T:-${U:-it\'s}}" && gh pr create': PR,
  'gh pr create --assignee "$(git config user.name)" --body "$(git shortlog a..b; git tag)"': PR,
  'GH_TOKEN="$(gh auth token)" gh pr create --assignee "$(gh api user -q .login)"': PR,
  '[ -n "$(command -v gh)" ] && command -v gh && command gh pr create': PR,
  // Redirections
  'URL="`git remote get-url origin 2>/dev/null`" && gh pr create': PR,
  'git status > "$(date "+%F %T").log" && gh pr create': PR,
  'gh pr create --fill 2>&1 | tee log': PR,
  'gh pr create --title x 2>/dev/null --base dev': { ...PR, base: 'origin/dev' },
  // Wrappers
  'env -u GITHUB_TOKEN A=1 gh pr create': PR,
  '/usr/bin/env gh pr create': PR,
  'env -C ../other gh pr create': { ...PR, cwd: '/other' },
  'env -C ../other echo "$(gh pr create)"': PR,
  "env -C ../other bash -c 'gh pr create'": { ...PR, cwd: '/other' },
  'env --chdir=../other A=1 gh pr create': { ...PR, cwd: '/other' },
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
  'gh pr create --title "-Handle errors" -b "--base x" --head feat': { ...PR, head: 'feat' },
  'gh pr create --head feat --attach -Home.png -b= --base dev': { ...PR, base: 'origin/dev', head: 'feat' },
  'gh pr create --title --help': PR,
  'gh pr create --base= --title x --base two': { ...PR, base: 'origin/two' },
  // Pushes
  'git push': PUSH,
  'git push -u origin feat 2>&1': { ...PUSH, head: 'feat', dest: undefined },
  'git push \\\n  origin feat': { ...PUSH, head: 'feat', dest: undefined },
  'git push origin a:b': { ...PUSH, head: 'a', dest: 'b' },
  'git push -u origin "$(git branch --show-current)"': { ...PUSH, dest: undefined },
  'git push origin $(git rev-parse --abbrev-ref HEAD) --force': { ...PUSH, dest: undefined },
  'git push origin "HEAD:refs/heads/$(git branch --show-current)"': { ...PUSH, dest: undefined },
  'git push origin refs/tags/v1:refs/heads/feat': { ...PUSH, head: 'refs/tags/v1', dest: 'feat' },
}
for (const [command, want] of Object.entries(one)) test(`detects ${JSON.stringify(command)}`, () => assert.deepEqual(targets(command), [want]))

test('a name only the shell can compute may be any branch', () => {
  for (const c of ['git push origin {work:feat,work:backup}', 'git push origin {a:refs/tags/x,b:feat}', 'git push origin {feat,other}', 'git push origin HEAD:refs/heads/feat{,-2}', 'git -C ../b push origin "$(git branch --show-current)"', 'env -C ../b git push origin "$(git branch --show-current)"', 'git push origin "$BRANCH"', 'git push origin ${BRANCH}', 'git push origin HEAD:$BRANCH', 'git push origin "x-$(git branch --show-current)"', 'git push --all'])
    assert.equal(targets(c)[0].every, true, c)
})

test('an earlier step that can change what lands is reported', () => {
  const before = c => targets(c)[0].before
  assert.match(before(`git commit -m ${heredoc('handle "can\'t open"')} && gh pr create`), /^git commit/)
  assert.match(before('OUT="$(git commit -am x)" && gh pr create'), /^git commit/)
  assert.equal(before('gh pr create --title "$(git commit -am x && echo t)"'), 'git commit -am x')
  assert.equal(before('git push origin feat --push-option="$(git commit -am x)"'), 'git commit -am x')
  assert.equal(before('gh pr create --body "$(./body.sh)"'), 'body.sh')
  assert.equal(before('gh pr create --title "$((git commit -am x) )"'), 'git commit -am x')
  assert.equal(before('gh pr create --title ${T:-$(git commit -am x)}'), 'git commit -am x')
  assert.equal(before("bash -c 'gh pr create' > \"$(git commit -am x)\""), 'git commit -am x')
  assert.equal(before('gh pr create --title "${T:-"it\'s $(git commit -am x)"}"'), 'git commit -am x')
  assert.equal(before('gh pr create --title "`echo \\`git commit -am x\\``"'), 'git commit -am x')
  assert.equal(before('X="$(git config user.name x)" && gh pr create'), 'git config user.name x')
  assert.equal(before('X="$(git tag v1)" && gh pr create'), 'git tag v1')
  assert.equal(before('gh pr create --title "$(gh api -X POST x)"'), 'gh api -X POST x')
  assert.equal(before("(cat <<EOF) > body.md\nIt can't fail\nEOF\ngh pr create --body-file body.md"), 'cat')
  assert.equal(before('(git commit -am x) && gh pr create'), 'git commit -am x')
  assert.equal(before('> file && gh pr create'), '>')
})

test('a word that is only a quote or an operator does not confuse the parser', () => {
  for (const word of [`"'"`, "'>'", "'&'", "''"]) for (const ps of [false, true]) assert.equal(targets(`${word}; gh pr create`, ps).length, 1, word)
  assert.equal(targets("\\'; gh pr create").length, 1)
})

test('text that only mentions a gated command is ignored', () => {
  for (const c of [
    'echo "gh pr create"',
    "git commit -m 'then gh pr create'",
    `git commit -m ${heredoc('gh pr create')}`,
    'cat <<EOF\ngh pr create\nEOF',
    '# gh pr create',
    'gh pr list',
    'gh pr create --help',
    'git push -h',
    'git push --delete origin x',
    'git push origin :$BRANCH',
    'git push origin "refs/tags/v$VERSION"',
    'git push origin HEAD:refs/tags/v1',
    'git push --tags',
  ])
    assert.equal(targets(c), null, c)
})

test('PowerShell', () => {
  assert.deepEqual(targets('git fetch; `\r\ngh pr create --fill', true), [PR])
  assert.deepEqual(targets('git status; if ($?) { git push }', true), [PUSH])
  assert.deepEqual(targets('git status; if ($LASTEXITCODE -eq 0) { git push }', true), [PUSH])
  assert.equal(targets('$x.Save(); git push', true)[0].before, '$x.Save')
  assert.ok(targets('git status; ""; git commit -am x; gh pr create', true)[0].before)
  assert.deepEqual(targets('git status && (git log) && git push', true), [PUSH])
  assert.deepEqual(targets('git log --since "$((Get-Date).AddDays(-1))"; gh pr create', true)[0].base, undefined)
  assert.equal(targets('gh pr create --body @"\nit\'s "$(git commit -qam x)"\n"@ --base dev', true)[0].before, 'git commit -qam x')
  assert.deepEqual(targets('gh pr create --body "$(Get-Content body.md -Raw)"', true), [PR])
  for (const value of ["(Get-Date).ToString('yyyy')", '(Get-Content a.json | ConvertFrom-Json).version', '$env:PR_BODY', '$x.title', "[DateTime]::Now.AddDays(-1).ToString('yyyy/MM')", 'git log --format=%s | % { "- $_" } | Out-String', 'foreach ($c in $all) { "- $c" }', "$(git log --format=%s) -join ', '", "$(Get-Content docs/body.md) -join ' '", '$env:BASE+"/path=x"', '$map["docs/a.md"]', "[string]'a/b'", "(git log) + 'x'", '(Get-Content a.json | ConvertFrom-Json).scripts.test', "(Get-Date).Date.ToString('yyyy')", '(gh pr view --json commits | ConvertFrom-Json).commits[0].oid', "(Get-Date).'a/b'+'x'", "'=' * 40"])
    assert.deepEqual(targets(`gh pr create --body "$(${value})"`, true), [PR], value)
  for (const step of ['& $script', '. ./body.ps1', "& (Join-Path $d 'gen.ps1') release", '."./body.ps1"', '.\\my` body.ps1', '% { git commit -am x }', '$x = git commit -am x', '$x += git commit -am x', '$x=git commit -am x', '($x).a = git commit -am x', '.git/hooks/x', '& git commit -am x', '$x.Add((git commit -am x))', "& 'git' commit -am x"])
    assert.ok(targets(`gh pr create --body "$(${step})"`, true)[0].before, step)
  assert.deepEqual(targets('& gh pr create', true), [PR])
  assert.deepEqual(targets('& { gh pr create --body "$(& { git log })" }', true), [PR])
  assert.deepEqual(targets('C:\\Program` Files\\Git\\git.exe push', true), [PUSH])
  assert.deepEqual(targets('$b = @"\nUse `$( and `$(don\'t) \n"@\n gh pr create --body $b --base dev', true).map(t => t.base), ['origin/dev'])
  assert.deepEqual(targets('gh pr create --body @"\nUse `$(npm test) here\n"@ --base dev', true), [{ ...PR, base: 'origin/dev' }])
  assert.equal(targets('gh pr create --body @"\nit\'s\n"@ --base dev', true)[0].base, 'origin/dev')
  assert.equal(targets("git commit -m @'\ncan't\n'@; gh pr create", true)[0].before, "git commit -m can't")
})
