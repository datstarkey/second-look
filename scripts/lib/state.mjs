// Persistent hook state under the plugin data dir: review cache, round counters, and reviewed patches.
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

/** Blocked-round state per session and repository: { count, diffKey, findings }. */
export const rounds = store('rounds')

/**
 * Changes already dealt with, keyed by a hash of their tree fingerprint: { status: 'passed' | 'asked', findings }.
 * 'asked' means the user was shown the findings and chose; a commit that exists was approved.
 */
export const patches = store('patches')

