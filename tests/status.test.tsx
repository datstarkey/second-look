import { expect, test } from 'claude-code/testing'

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
