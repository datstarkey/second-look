import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Reviewer, Status, View } from '../types'

const view = atom({ plugin: 'second-look', key: 'view' } as const, null)

// The gate's hook timeout: a review older than this died with its process.
const HOOK_LIMIT_MS = 960_000
const SHOW_DONE_MS = 30_000

const ICON = { running: '●', done: '✓', failed: '✗', cached: '↺' } as const
const COLOR = { running: 'warning', done: 'success', failed: 'error', cached: 'subtle' } as const

const elapsed = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000))
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`
}

const detail = (r: Reviewer) => {
  if (r.state === 'running') return r.activity ?? 'starting'
  if (r.state === 'failed') return r.error ?? 'failed'
  if (r.state === 'cached') return 'cached result'
  return r.findings === 1 ? '1 finding' : `${r.findings ?? 0} findings`
}

// One short line for the status line, which clients such as Workbench show as a pill that truncates near 80 characters.
const outcome = (v = '') =>
  /blocked/.test(v) ? 'blocked' : /NOT reviewed|too large/.test(v) ? 'not reviewed' : /pass|no review needed/.test(v) ? 'passed' : 'your call'

const count = (n = 0) => (n === 0 ? 'no findings' : n === 1 ? '1 finding' : `${n} findings`)

// One toast per event: a reviewer starting, a reviewer ending, the review ending.
const started = (name: string, r: Reviewer) => (r.verifying ? `${name} verifying findings` : `${name} review started`)
const ended = (name: string, r: Reviewer) =>
  r.state === 'failed' ? `${name} failed` : `${name} ${r.state === 'cached' ? 'cached' : 'finished'} · ${count(r.findings)}`
const outcomeToast = (s: Status) => {
  const found = Object.values(s.reviewers).reduce((n, r) => n + (r.findings ?? 0), 0)
  const result = outcome(s.verdict)
  return result === 'not reviewed' ? 'Not reviewed' : `Review ${result} · ${count(found)}`
}

const pill = (s: Status) => {
  const reviewers = Object.entries(s.reviewers)
  if (s.done) {
    const found = reviewers.reduce((n, [, r]) => n + (r.findings ?? 0), 0)
    return `review: ${outcome(s.verdict)}${found ? ` · ${found === 1 ? '1 finding' : `${found} findings`}` : ''}`
  }
  const parts = reviewers.map(([name, r]) => `${name} ${r.state === 'done' ? detail(r) : r.state === 'running' ? (r.activity ?? 'starting').slice(0, 30) : r.state}`)
  return `review: ${parts.join(' · ') || 'starting'}`.slice(0, 80)
}

const verdictColor = (v = '') => (/blocked|NOT reviewed|failing|too large/.test(v) ? 'error' : /pass|no review needed/.test(v) ? 'success' : 'warning')

// Several installs (another marketplace) each have a data folder: the newest review in any of them is the one shown.
async function latest($: EngineInterface, data: string, id: string) {
  let newest: Status | null = null
  const dirs = await $.fs.list(data).catch(() => [])
  for (const d of dirs) {
    if (d.kind !== 'dir' || !d.name.startsWith('second-look')) continue
    try {
      const s: Status = JSON.parse(await $.fs.read(`${data}/${d.name}/status/${id}.json`))
      if (!newest || s.started > newest.started) newest = s
    } catch {}
  }
  return newest
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    const config = (await $.env.get('CLAUDE_CONFIG_DIR')) || `${await $.env.get('HOME')}/.claude`
    const data = `${config}/plugins/data`
    let shown = false
    let line: string | undefined
    const toasted = new Set<string>()
    const toast = (id: string, text: string) => {
      if (toasted.has(id)) return
      toasted.add(id)
      $.ui.toast(text)
    }

    $.clock.every(1000, async () => {
      const status = await latest($, data, await $.session.id())
      const now = await $.clock.now()
      const visible = status !== null && (status.done ? now - status.updated < SHOW_DONE_MS : now - status.started < HOOK_LIMIT_MS)
      if (!visible && !shown) return
      shown = visible
      const text = visible ? pill(status) : undefined
      if (text !== line) $.ui.status((line = text))
      if (visible) {
        for (const [name, r] of Object.entries(status.reviewers)) {
          const id = `${status.started}:${name}:${r.verifying ? 'verify' : 'review'}`
          if (r.state !== 'cached') toast(`${id}:start`, started(name, r))
          if (r.state !== 'running') toast(`${id}:end`, ended(name, r))
        }
        if (status.done) toast(`${status.started}:done`, outcomeToast(status))
      }
      await update($, view, () => (visible ? { status, now } : null))
    })

    return result
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    const v: View | null = await read($, view)
    if (!v || e.props.hasSurvey) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    const { status: s, now } = v
    const what = `${s.tier ?? ''} review of ${s.action ?? 'change'}${s.repo ? ` in ${s.repo}` : ''}`

    return (
      <Box flexDirection="column">
        <Text wrap="truncate">
          <Text bold>second-look </Text>
          {s.done ? (
            <Text color={verdictColor(s.verdict)}>{s.verdict}</Text>
          ) : (
            <Text>
              {what} · {elapsed(now - s.started)}
            </Text>
          )}
        </Text>
        {Object.entries(s.reviewers).map(([name, r]) => (
          <Text key={name} wrap="truncate">
            {'  '}
            <Text color={COLOR[r.state]}>{ICON[r.state]}</Text> {name}
            {r.verifying ? ' (verifying)' : ''} {r.started ? elapsed((r.ended ?? now) - r.started) : ''}{' '}
            <Text dimColor>{detail(r)}</Text>
          </Text>
        ))}
      </Box>
    )
  })
}
