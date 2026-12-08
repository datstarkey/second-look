export type Reviewer = {
  state: 'running' | 'done' | 'failed' | 'cached'
  started?: number
  ended?: number
  activity?: string
  findings?: number
  error?: string
  verifying?: boolean
}

/** What second-look's gate writes to <plugin data>/status/<session id>.json. */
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
  verdict?: string
}

export type View = { status: Status; now: number }

declare module 'claude-code' {
  interface PluginState {
    'second-look': { view: View | null }
  }
}
