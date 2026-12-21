# second-look

Adversarial code review for Claude Code. Before Claude opens a pull request with `gh pr create`, other models review the branch and look for defects. Critical findings stop the command and go back to Claude to fix; lesser ones are passed along as advice. The fix is then reviewed against those findings. Once a branch has been reviewed, each later `git push` to it is reviewed too, for the commits it adds. Commits, and pushes of a branch that has not been through a pull request review, are never gated.

Reviewers: **Claude** (Claude Code's `/code-review` at high effort, headless on Opus in safe mode, so your own CLAUDE.md, plugins and hooks stay out of it), **Antigravity** (Google's `agy` CLI on Gemini 4 Neon at medium, told to work without subagents) and **Codex** (`codex exec` at medium reasoning effort, read-only sandbox). Missing CLIs are skipped.

## Install

```text
/plugin marketplace add datstarkey/second-look
/plugin install second-look@second-look
```

Requires Node.js 18 or later, git and the GitHub CLI. Then install the reviewer CLIs you want. Sign in to each one once in your own terminal: reviewers run headless and cannot show a sign-in prompt. A CLI must be on the `PATH` of the shell Claude Code runs in, or it is skipped.

| CLI | macOS and Linux | Windows | Sign in |
|-----|-----------------|---------|---------|
| GitHub CLI (`gh`), required | `brew install gh`, or the [Linux packages](https://github.com/cli/cli/blob/trunk/docs/install_linux.md) | `winget install --id GitHub.cli --source winget` | `gh auth login` |
| Codex | `curl -fsSL https://chatgpt.com/codex/install.sh \| sh`, or `brew install --cask codex` | `powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 \| iex"` | `codex login`, or `codex login --device-auth` over SSH |
| Antigravity (`agy`) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash`, or `brew install --cask antigravity-cli` | `irm https://antigravity.google/cli/install.ps1 \| iex` in PowerShell | Run `agy` and choose Google OAuth |
| Claude | Already there: it is Claude Code | | |

- `npm install -g @openai/codex` also installs Codex, on any OS. `codex login status` shows how it is signed in.
- To use an OpenAI API key instead of a ChatGPT account, run `printenv OPENAI_API_KEY | codex login --with-api-key`.
- `brew install --cask antigravity` installs the Antigravity desktop app, not the CLI.
- The Antigravity install script puts `agy` in `~/.local/bin`, or in `%LOCALAPPDATA%\agy\bin` on Windows. Make sure that folder is on your `PATH`.
- To use a Gemini API key instead of a Google account, set `"modelProvider": "gemini"` in `~/.gemini/antigravity-cli/settings.json` and export `GEMINI_API_KEY`. The key alone has no effect.
- For a Google Cloud project, run `gcloud auth application-default login --project <project>` and export `AGY_ADC_AUTH=true`.
- See the [Codex](https://developers.openai.com/codex/cli) and [Antigravity](https://antigravity.google/docs/cli/getting-started) docs for other options.

## How the gate works

1. **Parse.** A `PreToolUse` hook reads every Bash and PowerShell command with a small shell tokenizer. It finds `gh pr create` (or `gh pr new`) and `git push`, including through `cd`, `git -C`, subshells, `$(…)`, line continuations, env-var prefixes, `env`, `timeout`, `bash -c` and PowerShell `if ($?) { … }`. It ignores look-alikes, quoted text and heredoc bodies. `git commit` is never gated.
2. **Decide what needs review.**
   - Pull request: the whole branch, against `--base`, the branch's `gh-merge-base`, or the remote default branch, as `gh` picks it.
   - Push: nothing, unless the remote branch it updates (the `dst` of `src:dst`, else the source branch or the branch it tracks) has been through a review, or a `gh pr create` comes before it in the same command. Then only the commits after the newest reviewed one. If those include a merge commit, the whole branch is reviewed again instead, so the merged branch's own changes stay out of the diff. `--delete`, `--dry-run` and `git push --tags` with no branch are never reviewed.
   - Nothing is reviewed when the tip commit already has a settled review, which covers everything under it.
3. **Insist on a reviewable command.** Redirections (`2>&1`, `> log`) and `#` comments are ignored. For a pull request, or a push that needs review, the gate asks Claude to split the command when:
   - anything other than `cd`, `git add/status/diff/log/fetch` or another push runs before it (`git commit -m x && git push`), including a bare redirection such as `> file`, because the reviewed diff would not be the one that lands;
   - a second reviewable push or pull request follows in the same command.

   It also asks for a split when an earlier step creates the repository, which the gate cannot read yet (`git init`, `git clone`, `git worktree add`), even for a push that may not need review.

   A push that names several refs, uses a `*` refspec, `--all` or `--mirror`, is denied when one of those branches is under review. So is a push whose branch only the shell can compute (`git push origin "$BRANCH"`) when any branch is, and a pull request with a computed `--base` or `--head`. The usual ways to compute the current branch, such as `$(git branch --show-current)`, are understood.
4. **Triage**, deterministically and with no model call:
   - **skip:** only styles, docs, assets or lockfiles changed. No review, so a CSS tweak costs nothing. Agent instruction files (`CLAUDE.md`, `AGENTS.md`, `.claude/`) are never skipped.
   - **light:** ordinary code. The first available reviewer, Claude by default, checks it alone. If it fails, the change is reported as not reviewed. If it would block, the next installed reviewer must confirm the findings first. If none can, the findings are passed on as advice and do not block. A blocking finding that only the confirming reviewer reports is advice too.
   - **full:** sensitive paths (auth, sessions, payments, migrations, SQL, middleware, CI, Docker, shell scripts, YAML, dependency manifests, agent config), sensitive code (`eval`, `innerHTML`, `child_process`, raw SQL deletes, secrets…), deleted non-test files (a rename from code to a skipped type counts as one), or more than 300 changed code lines. Every reviewer checks it in parallel.
   - Skip-class files that ride along with code are left out of what reviewers see, and are listed as omitted.
5. **Review.** Every finding must name a concrete failure scenario. It also carries a category (`correctness`, `security`, `data-loss`, `concurrency`, `other`), a severity from `0` nit to `3` critical, and a confidence.
6. **Decide.** A finding blocks when its severity is 3 (critical) and its confidence is at least 0.5. With `SECOND_LOOK_BLOCK_AT=2`, one also blocks when its severity is 2 (important), its confidence is at least 0.75, and its category is not `other`.

   Blocked commands go back to Claude with the findings. Up to five non-blocking findings, the most severe first, are passed along as advice.
7. **Re-review.** The next attempt is reviewed against the previous findings: reviewers check whether each is fixed, and raise new findings on untouched lines only at severity 3. Retrying an unchanged diff returns the same verdict without a new review or a new round.
8. **Let through.** The first `SECOND_LOOK_MIN_ROUNDS` rounds on a branch block on any blocking finding. After that, a round blocks only while its blocking findings reach a new low for the same reviewers. When they stop falling, the gate is at its round cap: the command runs, and Claude passes the open findings on to you.

Each review is remembered on the tip commit it reviewed, by exact content: the tree ids before and after that commit, which cover the whole branch state. The next push reviews only the commits after the newest remembered tip. Commits under a tip are not remembered on their own, so moving the branch back to one of them is reviewed again. A remembered pass stops counting if its findings would block under the current `SECOND_LOOK_BLOCK_AT`, or if its blocking findings were never confirmed; the next push or pull request reviews it again. `gh pr create` also remembers the branch and its `--base`; once `gh` shows the pull request open, later pushes are reviewed against its current base, so a stacked pull request that GitHub moved to another base keeps working. If `gh` cannot answer, the push is reviewed against the remembered base, or the default branch when that is gone. A tip's review is tied to the merge base it was reviewed from, so it is not reused against another base. A reviewed branch is also remembered by name, so after a rebase or an amend, which change every fingerprint, its next push reviews the whole branch. After a change is let through at the round cap or by your override, the gate treats it as not landed until it can see it: the push reached the remote, or `gh` reports a pull request created since. Until then, publishing the same tip to the same branch is let through again with the same findings if it reached the round cap; after an override, you are asked. Newer commits on top get a review of the whole branch that rechecks the earlier findings. Records from before 0.5.0 are ignored.

The gate fails open. A missing CLI, a timeout, unusable output or a hook error never blocks your work. You see a `second-look: NOT reviewed` message, and Claude is told to say so. A reviewer that has hit its usage or rate limit is skipped without a message while another reviewer succeeds; only when none does is the change reported as not reviewed.

While a review runs, the gate keeps a progress file at `<plugin data>/status/<session id>.<pid>.json`, one per hook process: the tier, each reviewer's state and start and end times, the tool call it is making (Claude, Antigravity) or the command it is running (Codex), and finally the outcome and verdict. The verdict never includes the override path. Files older than a day are removed when the next review starts. The plugin's mod (`hooks/status.tsx`, on Claude Code versions that load mods) shows it as it happens: a band above the prompt with each reviewer, its elapsed time and what it is doing, a status line entry such as `review: claude Read src/auth.js · agy 2 findings`, and short toasts as each reviewer starts and finishes (`claude review started`, `claude finished · 2 findings`) and for the outcome (`Review blocked · 3 findings`). Clients that mirror the status line, such as Workbench's chat view, show the entry too. When reviews overlap in one session, the newest one still running is shown. A reviewer out of usage is left out once another reviewer succeeded, as in the gate's message. The file is for display only, and a failed write never affects the review.

### It is a quality gate, not a security boundary

Reviewers can read the repository. Codex runs in a read-only sandbox without network access. Claude runs `/code-review` with Claude Code's normal tools under your own permission settings: `git` commands, file reads and subagents are pre-approved, and MCP tools are denied. Your permission settings decide anything else it tries, so text in a reviewed diff could steer it into running commands those settings allow. Antigravity runs with rules that deny file writes, shell commands and MCP, but it can still use web search, which has no deny rule; Antigravity also saves each conversation, including the diff, under `~/.gemini/antigravity-cli/conversations`.

It reviews code an agent is about to land, and it stops an agent that is acting in good faith. It does not stop one that is trying to get around it. Other paths land code without passing through it: pushes of a branch before its pull request, push refspecs configured in `remote.<name>.push`, a push whose computed branch name matches a reviewed branch that this clone no longer has under that name, locally or as a remote-tracking branch, `npm version`, `gh pr merge`, GitHub MCP tools, commands it cannot parse, and anything you run yourself.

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

Set these as environment variables, for example in the `env` block of `~/.claude/settings.json`. A number that cannot be read falls back to its default:

| Variable | Default | Meaning |
|----------|---------|---------|
| `SECOND_LOOK` | on | `off` disables the gate |
| `SECOND_LOOK_PROVIDERS` | `claude,agy,codex` | Reviewer order. The light tier uses the first available reviewer, and the next ones verify its findings |
| `SECOND_LOOK_BLOCK_AT` | `3` | `3` blocks on critical findings only, `2` on important ones too |
| `SECOND_LOOK_MIN_ROUNDS` | `3` | Rounds that always block. Later rounds block only while the findings keep falling |
| `SECOND_LOOK_TIMEOUT` | `900` | Seconds for the whole review, shared by every reviewer and verifier. Keep it under the hook's 960 s limit |
| `SECOND_LOOK_STALL` | `180` | Seconds without output before a streaming reviewer (Claude, Antigravity) is stopped as stuck |
| `SECOND_LOOK_CLAUDE_MODEL` | `opus` | Model for the Claude reviewer |
| `SECOND_LOOK_CODEX_MODEL` | Codex default | Model for Codex |
| `SECOND_LOOK_AGY_MODEL` | `gemini-4-neon-medium` | Model for Antigravity; `agy models` lists them. Neon High found the same issues in about 50% more time |

## Prior art

This plugin follows the review approach of Trail of Bits' [`second-opinion`](https://github.com/trailofbits/skills/tree/main/plugins/second-opinion) skill: one captured patch for every reviewer, read-only Codex and Antigravity reviewers, and an incomplete review is never reported as a clean one. second-look adds the hook gate, the risk triage and the re-review loop.

## License

MIT
