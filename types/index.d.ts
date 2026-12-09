export type Reviewer = {
  state: 'running' | 'done' | 'failed' | 'cached'
  started?: number
  ended?: number
  activity?: string
  findings?: number
  error?: string
  verifying?: boolean
  /** Failed for usage or rate limits, which the gate leaves out once another reviewer succeeded. */
  limited?: boolean
}

/** What each second-look gate process writes to <plugin data>/status/<session id>.<pid>.json. */
export type Status = {
  pid: number
  started: number
  updated: number
  action?: string
  tier?: string
  reasons?: string[]
  repo?: string
  reviewers: Record<string, Reviewer>
  done?: boolean
  outcome?: 'passed' | 'blocked' | 'ask' | 'unreviewed'
  verdict?: string
}

export type View = { status: Status; now: number }

declare module 'claude-code' {
  interface PluginState {
    'second-look': { view: View | null }
  }
}
