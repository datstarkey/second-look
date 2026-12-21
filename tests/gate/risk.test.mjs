import assert from 'node:assert/strict'
import { test } from 'node:test'
import { assessRisk } from '../../scripts/lib/risk.mjs'

const file = (from, to = from, body = '@@ -1 +1 @@\n-a\n+b') => `diff --git a/${from} b/${to}\n${from === to ? '' : `rename from ${from}\nrename to ${to}\n`}${body}\n`
const tier = diff => assessRisk(diff).tier

test('tiers', () => {
  assert.equal(tier(file('docs/a.md')), 'skip')
  assert.equal(tier(file('CLAUDE.md')), 'full')
  assert.equal(tier(file('src/list.js')), 'light')
  assert.equal(tier(file('src/auth.js')), 'full')
  assert.equal(tier(file('src/list.js', 'src/list.js', '@@ -1 +1 @@\n+eval(x)')), 'full')
  assert.equal(tier(file('src/list.js', 'src/list.js', 'deleted file mode 100644')), 'full')
})

test('renaming code to a skipped type counts as deleting it', () => {
  assert.deepEqual(assessRisk(file('src/list.js', 'docs/list.md', '')).reasons, ['deleted files: src/list.js'])
  assert.equal(tier(file('docs/a.md', 'docs/b.md', '')), 'skip')
  assert.equal(tier(file('src/auth.js', 'src/list.js', '')), 'full')
})

test('a diff in an unknown format is reviewed whole, never skipped', () => {
  const diff = 'diff --git src/a.js src/a.js\n@@ -1 +1 @@\n-a\n+b'
  const risk = assessRisk(diff)
  assert.equal(risk.tier, 'full')
  assert.equal(risk.reviewed, diff)
})
