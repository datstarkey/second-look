// Persistent hook state under the plugin data dir: review cache, round counters, and reviewed patches.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

const DATA = process.env.CLAUDE_PLUGIN_DATA || join(tmpdir(), 'second-look')

export const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

function read(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return null
  }
}

function write(path, data) {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(data))
}

const store = dir => ({
  get: key => read(join(DATA, dir, `${key}.json`)),
  set: (key, data) => write(join(DATA, dir, `${key}.json`), data),
  clear: key => rmSync(join(DATA, dir, `${key}.json`), { force: true }),
})

/** Completed review results, keyed by everything that shapes them. */
export const cache = store('reviews')

/** Blocked-round state per session, repository and branch: { count, diffKey, findings, lows, header }. */
export const rounds = store('rounds')

/**
 * Reviewed branch tips, keyed by a hash of their tree fingerprint: { status: 'passed' | 'asked', findings }.
 * A record covers the tip's whole tree, not the commits under it. 'asked' means the findings were put to the user;
 * until that tip is pushed, publishing it again asks again.
 */
export const patches = store('patches')

/** Branches under review since their pull request: { base }, keyed by a hash of branchRef. Rebases do not ungate them. */
export const branches = store('branches')

const DAY_MS = 86_400_000

/**
 * Live progress of the session's review, for the status module (hooks/status.tsx) to draw. Display only: a failed write is
 * ignored. The file is replaced whole, so a reader never sees half of it. Activity alone is written at most once a second.
 * Each hook process writes its own <session>.<pid>.json, so concurrent reviews in one session never overwrite each other;
 * the module picks which to show. Nothing else removes these files, so a day-old one is removed here.
 */
export function tracker(session) {
  const key = String(session ?? '').replace(/[^\w-]/g, '')
  const dir = join(DATA, 'status')
  const path = join(dir, `${key}.${process.pid}.json`)
  try {
    for (const f of readdirSync(dir)) if (Date.now() - statSync(join(dir, f)).mtimeMs > DAY_MS) rmSync(join(dir, f), { force: true })
  } catch {}
  const doc = { pid: process.pid, started: Date.now(), reviewers: {} }
  let last = 0
  let timer
  const flush = () => {
    clearTimeout(timer)
    timer = undefined
    last = doc.updated = Date.now()
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(`${path}.tmp`, JSON.stringify(doc))
      renameSync(`${path}.tmp`, path)
    } catch {}
  }
  return {
    set: patch => {
      if (!key) return
      Object.assign(doc, patch)
      flush()
    },
    reviewer: (name, patch) => {
      if (!key) return
      doc.reviewers[name] = { ...doc.reviewers[name], ...patch }
      if (!patch.activity) flush()
      else timer ??= setTimeout(flush, Math.max(0, 1000 - (Date.now() - last))).unref()
    },
  }
}
