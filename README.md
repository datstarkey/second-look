# second-look

Adversarial code review for Claude Code. Before Claude runs `git commit`, `git push` or `gh pr create`, other models review the diff and look for defects. Serious findings stop the command and go back to Claude to fix. The fix is then reviewed against those findings.

Reviewers run in parallel: **Codex** (`codex exec`, read-only sandbox), **Gemini** (`gemini`, or Antigravity `agy` when Gemini CLI is not installed) and **Claude** (Claude Code's `/code-review` at medium effort, headless on Opus). Missing CLIs are skipped. The Gemini CLI path is untested.

## Install

```text
/plugin marketplace add datstarkey/second-look
/plugin install second-look@second-look
```

Install and sign in to the reviewer CLIs you want:

| Reviewer | Install |
|----------|---------|
| Codex | `npm i -g @openai/codex`, then `codex login` |
| Gemini | `npm i -g @google/gemini-cli`, then sign in, or set `GEMINI_API_KEY`. Personal Google accounts now get `UNSUPPORTED_CLIENT`; use a Workspace account with a Gemini Code Assist or Developer Program plan, an API key, or [Antigravity](https://antigravity.google/docs/cli/getting-started) (`agy`) |
| Antigravity | Install `agy` and sign in. If Gemini CLI is also installed but cannot sign in, set `SECOND_LOOK_PROVIDERS=codex,agy,claude`, because `gemini` is tried before `agy` |
| Claude | Already there: it is Claude Code |

Requires Node.js 18 or later and git.

## How the gate works

1. **Parse.** A `PreToolUse` hook reads every Bash and PowerShell command with a small shell tokenizer. It finds `git commit`, `git push` and `gh pr create`, including through `cd`, `git -C`, env-var prefixes, `bash -c` and PowerShell `if ($?) { … }`. It ignores look-alikes such as `git commit-graph`, quoted text and heredoc bodies.
2. **Insist on a reviewable command.** Redirections (`2>&1`, `> log`) and `#` comments are ignored. The gate asks Claude to split the command when:
   - anything other than `cd` or `git add/status/diff/log` runs before the commit (`bun run gen && git commit`), including a bare redirection such as `> file`, an interactive `git add -p`, or a `git add` in another worktree;
   - staging in the same command would run a clean filter such as Git LFS on a changed file, which the gate will not run before you approve;
   - the commit uses `-p`, `--interactive` or `--pathspec-from-file`;
   - a second commit, push or pull request follows the first, except one push directly after a commit;
   - a push names several branches, or uses `--all` or `--mirror`.

   Otherwise the reviewed diff would not be the one that lands.
3. **Capture exactly what lands.**
   - Commit: the gate copies the index, replays on the copy any `git add` from the same command, plus `-a`, `--include` or the commit's pathspecs, and diffs the result. As in git, `git commit -- <paths>` takes only paths git already tracks. That is exactly what the commit records; the real index is not touched. `--amend` diffs against `HEAD~1`.
   - Push: the pushed ref against the remote branch it updates, then its upstream, then the remote default branch. `--delete`, `--dry-run` and `git push --tags` with no branch are not reviewed.
   - PR: the branch against `--base`, or the remote default branch.
4. **Triage**, deterministically and with no model call:
   - **skip:** only styles, docs, assets or lockfiles changed. No review, so a CSS tweak costs nothing. Agent instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/`) are never skipped.
   - **light:** ordinary code. The first available reviewer checks it. If it would block, the next installed reviewer must confirm the findings first. If none can, the findings are passed on as advice and do not block.
   - **full:** sensitive paths (auth, sessions, payments, migrations, SQL, middleware, CI, Docker, shell scripts, YAML, dependency manifests, agent config), sensitive code (`eval`, `innerHTML`, `child_process`, raw SQL deletes, secrets…), deleted non-test files, or more than 300 changed code lines. Every reviewer checks it in parallel.
   - Skip-class files that ride along with code are left out of what reviewers see, and are listed as omitted.
5. **Review.** Every finding must name a concrete failure scenario. It also carries a category (`correctness`, `security`, `data-loss`, `concurrency`, `other`), a severity from `0` nit to `3` critical, and a confidence.
6. **Decide.** A finding blocks when:
   - its severity is 3 and its confidence is at least 0.5, or
   - its severity is 2, its confidence is at least 0.75, and its category is not `other`.

   Blocked commands go back to Claude with the findings. Up to five non-blocking findings are passed along as advice.
7. **Re-review.** The next attempt is reviewed against the previous findings: reviewers check whether each is fixed, and raise new findings on untouched lines only at severity 3. Retrying an unchanged diff returns the same verdict without a new review or a new round.
8. **Hand over.** After `SECOND_LOOK_MAX_ROUNDS` blocked rounds, the gate stops blocking and asks you, through Claude Code's permission prompt with the findings attached.

A commit that passed review, or that you approved, is remembered by its exact content: the tree ids before and after it. A later `git push` or `gh pr create` that lands only such commits is not reviewed again. A remembered pass is dropped if its findings would block under the current `SECOND_LOOK_BLOCK_AT`, or if its blocking findings were never confirmed. `git commit && git push` in one command is allowed only when the push would land nothing unreviewed.

The gate fails open. A missing CLI, a timeout, unusable output or a hook error never blocks your work. You see a `second-look: NOT reviewed` message, and Claude is told to say so.

### It is a quality gate, not a security boundary

Reviewers can read the repository. Codex runs in a read-only sandbox without network access. Claude runs `/code-review` with Claude Code's normal tools under your own permission settings: `git` commands, file reads and subagents are pre-approved, and MCP tools are denied. Your permission settings decide anything else it tries, so text in a reviewed diff could steer it into running commands those settings allow. Antigravity runs with rules that deny file writes, shell commands and MCP, but it can still use web search, which has no deny rule; Gemini CLI can also search. Antigravity also saves each conversation, including the diff, under `~/.gemini/antigravity-cli/conversations`.

It reviews code an agent is about to land, and it stops an agent that is acting in good faith. It does not stop one that is trying to get around it. Other paths land code without passing through it: `npm version`, `gh pr merge`, GitHub MCP tools, commands it cannot parse, and anything you run yourself.

## Manual review

```text
/second-look:review
/second-look:review branch origin/main security
/second-look:review commit abc1234
```

The review runs in the background as a forked subagent, so you can keep working; its report arrives in the conversation when it finishes. Non-interactive runs (`claude -p`) and `CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1` wait for it instead.

The report also lists every directory, nested ones included, that has a `CLAUDE.md` (or `.claude/CLAUDE.md`) but no `AGENTS.md`, or the other way round, with the `ln -s` command that links the missing file to the existing one. Claude Code reads `CLAUDE.md`; Codex and Antigravity read `AGENTS.md`. Git ignored files are not checked. Windows clones get committed symlinks only with `core.symlinks` enabled.

## Overriding a block

The block message, which only you see, includes a `touch <git-dir>/second-look-allow` command. Run it in your own terminal, not through Claude, to let the next blocked attempt through. The file is used once. Claude is not allowed to create the file, edit it or mention it in a command.

## Configuration

Set these as environment variables, for example in the `env` block of `~/.claude/settings.json`:

| Variable | Default | Meaning |
|----------|---------|---------|
| `SECOND_LOOK` | on | `off` disables the gate |
| `SECOND_LOOK_PROVIDERS` | `codex,gemini,claude` | Reviewer order. The light tier uses the first available reviewer, and the next ones verify its findings. `gemini` falls back to `agy`; name `agy` to use it directly |
| `SECOND_LOOK_BLOCK_AT` | `2` | `3` blocks on critical findings only |
| `SECOND_LOOK_MAX_ROUNDS` | `3` | Blocked rounds before the gate asks you instead |
| `SECOND_LOOK_TIMEOUT` | `900` | Seconds for the whole review, shared by every reviewer and verifier. Keep it under the hook's 960 s limit |
| `SECOND_LOOK_STALL` | `180` | Seconds without output before a streaming reviewer (Claude, Antigravity) is stopped as stuck |
| `SECOND_LOOK_CLAUDE_MODEL` | `opus` | Model for the Claude reviewer |
| `SECOND_LOOK_CODEX_MODEL` | Codex default | Model for Codex |
| `SECOND_LOOK_GEMINI_MODEL` | CLI default | Model for Gemini or Antigravity |

## Prior art

This plugin follows the review approach of Trail of Bits' [`second-opinion`](https://github.com/trailofbits/skills/tree/main/plugins/second-opinion) skill: one captured patch for every reviewer, read-only Codex and Antigravity reviewers, and an incomplete review is never reported as a clean one. second-look adds the hook gate, the risk triage and the re-review loop.

## License

MIT
