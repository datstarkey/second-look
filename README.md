# second-look

Adversarial code review for Claude Code. Before Claude runs `git commit`, `git push` or `gh pr create`, the diff goes to other models told to assume it is broken. Blocking findings stop the command and go back to Claude to fix.

Reviewers run in parallel: **Claude** (headless `claude -p`, Opus by default), **Codex** (`codex exec`, read-only sandbox) and **Gemini** (`gemini`, or Antigravity `agy` when Gemini CLI is not installed). Missing CLIs are skipped.

## Install

```text
/plugin marketplace add datstarkey/second-look
/plugin install second-look@second-look
```

Install and sign in to the reviewer CLIs you want:

| Reviewer | Install |
|----------|---------|
| Claude | Already there: it is Claude Code |
| Codex | `npm i -g @openai/codex`, then `codex login` |
| Gemini | `npm i -g @google/gemini-cli`, then run `gemini` once to sign in. If your account returns `UNSUPPORTED_CLIENT`, install [Antigravity](https://antigravity.google/docs/cli/getting-started) (`agy`) instead |

Requires Node.js 18 or later and git.

## How the gate works

1. **Detect.** A `PreToolUse` hook on Bash and PowerShell matches `git commit`, `git push` and `gh pr create`, including inside chains such as `git add -A && git commit`.
2. **Capture.** It captures exactly what the command will land:
   - Commit: the staged diff. With `-a`, or a `git add` earlier in the chain, it uses all uncommitted changes plus untracked files. With `--amend`, it diffs against `HEAD~1`.
   - Push: the branch against its upstream, or against the remote default branch if there is no upstream.
   - PR: the branch against `--base`, or against the remote default branch.
3. **Triage.** A risk score with no model call decides how much review the diff gets:
   - **skip**: only docs, styles, assets or lockfiles changed. No review, so a CSS tweak costs nothing.
   - **light**: ordinary code changes. Reviewed by the first available reviewer.
   - **full**: sensitive paths (auth, crypto, payments, migrations, SQL, CI workflows, Dockerfiles, env files, dependency manifests), sensitive code (`eval`, `innerHTML`, `child_process`, raw SQL deletes, secrets…), deleted files, or more than 300 changed code lines. Reviewed by every reviewer in parallel.
4. **Review.** Each reviewer returns JSON findings with severity `0 nit`, `1 minor`, `2 important` or `3 critical`.
5. **Decide.** Any finding at or above `SECOND_LOOK_BLOCK_AT` denies the command, and the findings go back to Claude to fix. Lower findings pass as advisory context.
6. **Re-review loop.** After Claude fixes the code and retries, the new diff is reviewed again. After `SECOND_LOOK_MAX_ROUNDS` blocked rounds, the gate stops blocking. It lets the command through and tells Claude to report the unresolved findings to you. Retrying an unchanged diff does not count as a new round.

Results are cached by diff, so a `git push` after a reviewed commit of the same changes does not pay twice.

The gate fails open. A missing CLI, a timeout, unreadable output or a hook error never blocks your work: you get a `second-look:` message saying the change was not reviewed.

## Manual review

```text
/second-look:review
/second-look:review branch origin/main security
/second-look:review commit abc1234
```

## Configuration

Set these as environment variables, for example in the `env` block of `~/.claude/settings.json`:

| Variable | Default | Meaning |
|----------|---------|---------|
| `SECOND_LOOK` | on | `off` disables the gate |
| `SECOND_LOOK_PROVIDERS` | `claude,codex,gemini` | Reviewers, in order. Light tier uses the first available one |
| `SECOND_LOOK_BLOCK_AT` | `2` | Lowest severity that blocks: 3 critical only, 2 important and up |
| `SECOND_LOOK_MAX_ROUNDS` | `3` | Blocked review rounds before the gate stands down |
| `SECOND_LOOK_TIMEOUT` | `540` | Seconds per reviewer (the hook itself is capped at 600) |
| `SECOND_LOOK_CLAUDE_MODEL` | `opus` | Model for the Claude reviewer |
| `SECOND_LOOK_CODEX_MODEL` | Codex default | Model for Codex |
| `SECOND_LOOK_GEMINI_MODEL` | CLI default | Model for Gemini or Antigravity |

To let one blocked attempt through, run `touch .git/second-look-allow` in the repository. The file is consumed on use.

## Prior art

This plugin follows the review approach of Trail of Bits' [`second-opinion`](https://github.com/trailofbits/skills/tree/main/plugins/second-opinion) skill: one captured patch for every provider, read-only reviewers, and an incomplete review is never reported as a clean one. second-look adds the hook gate, risk triage and the re-review loop.

## License

MIT
