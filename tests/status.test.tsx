import { expect, mock, test } from 'claude-code/testing'

const BAND = {
  plugin: 'second-look',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 20, bodyColumns: 120, scroll: { offset: 0, bodyRows: 20 }, view: {} },
} as const

const status = {
  pid: 1,
  started: 1_000,
  updated: 50_000,
  action: 'open a pull request',
  tier: 'full',
  repo: 'repo',
  reviewers: {
    claude: { state: 'running', started: 1_000, activity: 'Read src/auth.js' },
    codex: { state: 'failed', started: 1_000, ended: 41_000, error: 'exit 1: boom' },
  },
}

test('the band lists each reviewer with its time and activity', async ($, on) => {
  on('state.get', () => ({ value: { value: { status, now: 135_000 }, version: 1 } }))
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...BAND, surface })
    expect((await ui.find({ type: 'Text', text: /full review of open a pull request in repo · 2m14s/ }))).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /claude 2m14s Read src\/auth\.js/ }))).toBeTruthy()
    expect((await ui.find({ type: 'Text', text: /codex 0m40s exit 1: boom/ }))).toBeTruthy()
    await ui.unmount()
  }
})

test('no review leaves the band to the engine', async ($, on) => {
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect((await ui.find({ type: 'Text' }))?.text).toBe('engine')
  await ui.unmount()
})

test('a reviewer out of usage drops out of the band once another reviewer succeeded', async ($, on) => {
  const done = {
    ...status,
    done: true,
    outcome: 'passed',
    verdict: 'full review by claude (sensitive code: password): pass',
    reviewers: {
      claude: { state: 'done', started: 1_000, ended: 30_000, findings: 0 },
      agy: { state: 'failed', started: 1_000, ended: 5_000, error: 'exit 1: RESOURCE_EXHAUSTED', limited: true },
    },
  }
  on('state.get', () => ({ value: { value: { status: done, now: 40_000 }, version: 1 } }))
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /claude 0m29s 0 findings/ })).toBeTruthy()
  expect(await ui.find({ type: 'Text', text: /agy/ })).toBeFalsy()
  await ui.unmount()
})

test('the timer shows a running review, toasts each step once and clears after the end', async ($, on) => {
  const clock = mock.clock(on, { now: 1_000 })
  const entry = (name: string, kind: 'file' | 'dir') => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })
  const toasts: string[] = []
  const lines: (string | undefined)[] = []
  let file: object = { ...status, reviewers: { claude: { state: 'running', started: 1_000 } } }
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.id', () => ({ value: 's1' }))
  on('env.get', (_, e) => ({ value: e.name === 'HOME' ? '/home' : undefined }))
  on('fs.list', (_, e) => ({
    value: e.path.endsWith('/status')
      ? [entry('s1.1.json', 'file'), entry('other.1.json', 'file')]
      : [entry('second-look-x', 'dir')],
  }))
  on('fs.read', () => ({ value: JSON.stringify(file) }))
  on('ui.toast', (_, e) => {
    toasts.push(e.text)
    return { value: undefined }
  })
  on('ui.status', (_, e) => {
    lines.push(e.text)
    return { value: undefined }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  await clock.advance(2_000)
  expect(toasts).toEqual(['claude review started'])
  const ui = await $.ui.mount({ ...BAND, surface: 'terminal' })
  expect(await ui.find({ type: 'Text', text: /full review of open a pull request in repo/ })).toBeTruthy()
  await ui.unmount()

  file = {
    ...status,
    updated: 3_000,
    done: true,
    outcome: 'blocked',
    verdict: 'blocked, round 1',
    reviewers: { claude: { state: 'done', started: 1_000, ended: 3_000, findings: 1 } },
  }
  await clock.advance(2_000)
  expect(toasts).toEqual(['claude review started', 'claude finished · 1 finding', 'Review blocked · 1 finding'])
  expect(lines.at(-1)).toBe('review: blocked · 1 finding')
  await clock.advance(40_000)
  expect(lines.at(-1)).toBe(undefined)
  expect(toasts.length).toBe(3)
})
