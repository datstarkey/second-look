# second-look

Claude Code plugin. A PreToolUse hook sends the branch diff of `gh pr create`, and of later `git push`es to a branch that has been reviewed, to external reviewer CLIs (Codex, Antigravity and Claude), and blocks the command on critical findings (important ones too with `SECOND_LOOK_BLOCK_AT=2`). Commits are not gated. A skill provides the same review on demand. README.md is the user-facing spec; keep it in sync with behaviour and configuration.

## Layout

- `hooks/hooks.json`: registers `scripts/gate.mjs` on `Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit`, timeout 960 s, which leaves room after the 900 s review budget. The file tools are matched only to stop the agent writing the bypass file.
- `hooks/status.tsx`: the mod. It polls the session's `status/` files once a second, shows the newest review still running (else the one that finished last) and shows it as an AbovePrompt band, a `$.ui.status` line (Workbench mirrors it as a pill) and a toast per event: each reviewer's start and end, then the outcome. Its `$.state` contract is `types/index.d.ts`; `tests/status.test.tsx` runs under `claude plugin test .`.
- `scripts/gate.mjs`: hook orchestration. It runs parse, plan (what needs review), triage, review, verify and decide.
- `scripts/review.mjs`: CLI behind `skills/review/SKILL.md`. It prints a markdown report.
- `scripts/lib/command.mjs`: shell tokenizer and command classifier. It parses subshells and `$(...)` as nested command lists, so a `cd` in one does not leak out and quotes in a substituted heredoc cannot hide a later command. It returns every push and pull request in the command, each with the first earlier step that could change it, or an error, or null.
- `scripts/lib/diff.mjs`: everything that shells out to git: diff capture per scope, base/head range resolution, per-commit fingerprints and commit messages.
- `scripts/lib/risk.mjs`: deterministic triage (`skip`, `light` or `full`). It also builds the code-only patch that reviewers see.
- `scripts/lib/prompt.mjs`: the reviewer prompt.
- `scripts/lib/review.mjs`: the provider table, process spawning, output validation and the blocking rule (`isBlocking`).
- `scripts/lib/state.mjs`: JSON stores under `CLAUDE_PLUGIN_DATA`:
  - `reviews/`: the cache.
  - `rounds/`: blocked-round state per session, repository and branch.
  - `patches/`: fingerprints of reviewed branch tips, passed or put to the user, keyed `hash(['tip', fingerprint])` so 0.4 per-commit records are ignored. A record covers the tip's whole tree, never the commits under it: a reviewer saw only the net diff.
  - `branches/`: branches under review since their pull request, with its base, keyed by git common dir and name, so a rebase or amend does not ungate them. A record is `pending` until `gh pr view` shows the pull request open, because the user's prompt or gh can still stop it; when gh cannot answer, a pending branch stays gated.
  - `status/`: live review progress (`tracker`), one `<session>.<pid>.json` per hook process so concurrent reviews never overwrite each other, replaced whole on each write, removed after a day. Display only: write errors are swallowed. The gate writes a structured `outcome` for the mod; the `verdict` text never carries the bypass path.
- `schema/findings.schema.json`: the single findings contract. It is passed to `claude --json-schema` and `codex --output-schema`, quoted in the prompt, and enforced again by `parseReview` for reviewers without schema support.

## Invariants

Each of these exists because breaking it caused, or would cause, a real failure:

- **Zero runtime dependencies.** Use Node built-ins only; the plugin runs from the install cache with no `npm install`.
- **Fail open, loudly.** A missing CLI, a timeout, unusable output or a crash never blocks the user's command. It emits a `systemMessage` for the user and `additionalContext` telling the agent the change went unreviewed. The one quiet failure, by the owner's choice: a reviewer out of usage (`LIMIT` in `scripts/lib/review.mjs`, matched only on a failed exit, never on review text) is left out of the note while another reviewer succeeded. The light tier has no fallback, by the owner's choice: it runs only the first reviewer (Claude by default), and if that fails the change goes unreviewed.
- **Never emit `permissionDecision: "allow"`.** It skips the user's own permission prompt. A pass means no decision, including a pass at the round cap. `ask` is used only for a diff too large to review and for the replay of an unapproved override or 0.6.2 hand-over.
- **Codex and Antigravity reviewers are truly read-only. Claude is not, by the owner's choice.**
  - Claude runs `claude -p '/code-review high' --safe-mode` with the reviewer prompt on stdin, which becomes the skill's review target. Safe mode keeps the user's CLAUDE.md, plugins and hooks out: a global "be brief, no subagents" rule and an injected terse mode thinned reviews, and medium read one to three files. The prompt carries the project conventions. It keeps Claude Code's normal tools under the user's own permission settings; `--allowedTools 'Bash(git *),Read,Grep,Glob,Agent'` pre-approves what `/code-review` needs. Keep `--strict-mcp-config --disallowedTools mcp__*`: installed plugins can register MCP tools that survive `--strict-mcp-config` (tested: workbench's `run_in_terminal`). The forked skill calls `StructuredOutput` itself, so the findings come from that tool call, not from the top-level `result` event; about half the time it writes the JSON as text instead, which arrives as `result.result` and still goes through `parseReview`.
  - Codex runs under `--sandbox read-only --ephemeral`, at `model_reasoning_effort=medium`, with `project_doc_max_bytes=0`: the prompt already carries the root CLAUDE.md and AGENTS.md, and a reviewer that loads AGENTS.md itself can take on the project's workflow role (flow-next saw 13 verdict-less runs in a row).
  - Antigravity (`agy`) ignores piped stdin in `-p` mode, so it takes the prompt as one `stream-json` event. In that mode it approves every tool by itself, so `--settings` must deny `write_file`, `command` and `mcp`. Those are the only valid deny actions besides `read_file`: agy silently ignores unknown ones, including `*`. Tested: with the deny rules, writes, commands and subagent writes are refused. `search_web` cannot be denied. `--settings` is layered over the user's own `settings.json`, so their `modelProvider` (Gemini API-key mode) still applies; tested against a stub `GOOGLE_GEMINI_BASE_URL`. agy has no setting or mode that removes its subagent tools (`--mode plan` keeps them), so its `INSTRUCTION` forbids subagents and sets a tool budget; one review without it took ~290 steps and over 4 minutes. It defaults to `gemini-4-neon-medium`, which found the same issues as Neon High in 119 s against 184 s.
  - Never add `--yolo`, `--dangerously-skip-permissions` or similar flags.
- **Reviewers run with `SECOND_LOOK=off`**, so they can never re-enter this hook.
- **Off-schema output is an incomplete review, not a clean one.** `parseReview` validates every field and throws. A single malformed finding once crashed formatting, after the result had already been cached as a pass.
- **The diff reaches reviewers over stdin only,** inside delimiter tags carrying a fresh random nonce. A static `END DIFF` marker can be forged by a diff line.
- **The reviewed diff must be the landed diff.**
  - A command may hold one reviewable push or pull request. A step before it that is not `cd`, read-only git or another push (a commit, a script) is denied with instructions to split, decided before the diff is checked: the diff taken now would not include what that step adds.
  - The tokenizer drops redirections and `#` comments; otherwise `2>&1` became a pathspec. A command that is only a redirection (`> file`, which truncates the file) is kept as a `>` command, so it counts as an earlier step. An fd prefix is dropped only when unquoted.
  - A push is judged by the remote branch it updates (`dst` of `src:dst`, else the source and its upstream), not only its source, which can be a detached HEAD or another branch. It is gated only once that branch is remembered or follows a `gh pr create` in the same command. Several refs, `*` refspecs and `--all` are denied only when one of them is under review. Tip records are keyed by merge base too. A pull request records only its head branch, never an upstream or its own base: branches made from a shared branch track it, so recording that would gate all of them. Records are written only when the hook does not deny the command, and a failed write is reported in both `systemMessage` and `additionalContext`. It reviews the commits after the newest settled tip, against the pull request's base as `gh` shows it now (GitHub retargets a stacked pull request when its base is merged), else the remembered one, else the default branch; after a merge commit it reviews the whole branch three-dot instead, so the merged-in changes stay out. See `plan` in `gate.mjs`.
  - A pass at the round cap (by the owner's choice, not a prompt), a pass by the user's override and a 0.6.2 hand-over are stored as `asked` before the command runs, so it may have failed or been refused. A push is approved once its tip, not on any remote-tracking branch at the time, is on one; a tip is usually pushed before `gh pr create`, so a PR is approved only once `gh pr view <branch>` shows one created after the record; an older, closed one of the same branch once turned an override into a standing pass. An unapproved `asked` tip, when unchanged, is re-recorded for the current action and then passed again only if it carries `capped` naming the branch this command updates; otherwise it is asked again, keeping the marker. A one-time override must never become a standing pass. Rounds are keyed by session, repository and the branch the command updates (a push's `dst`, else the source's own name, never its upstream, which branches made from `main` share), so rounds on one branch never count toward another's cap. With newer commits it is never a baseline: the whole branch is reviewed with its findings as `previous`.
  - A substitution runs before the command it belongs to, so its steps are earlier steps, even in the publish's own arguments (`--title "$(git commit -am x)"`). Commands that only produce text there (`onlyText`, as in `--body "$(cat ...)"`) are exempt. A branch name the shell computes is unknown to the hook: it counts as any branch the clone has, except the usual spellings of the current one (`CURRENT_BRANCH`). Remembered branches the clone no longer has are left out on purpose: records outlive merged branches, so counting them would refuse every `git push origin "v$VERSION"` in a repository that ever had a pull request.
  - The user's git config must not change the captured diff: `FLAGS` pins the `a/` and `b/` prefixes, because `diff.noprefix` once made every change triage as `skip`. A diff `parseDiff` does not recognise is reviewed whole, never skipped.
  - One target failing to plan must not discard another's deny: a failure counts as a target for the split rule. A failure after an earlier step is itself split, since that step may create the repository (`git worktree add ../wt && cd ../wt && gh pr create` once failed open unreviewed).
- **Commit identity is exact content:** the parent tree and the commit's tree. `git patch-id` ignores whitespace, so a pass could carry over to a Python change with different indentation. A stored pass keeps its findings and counts only while none of them would block under the current policy.
- **Every loop ends.** Past `SECOND_LOOK_MIN_ROUNDS`, a round blocks only if its blocking total is below the lowest the same reviewers reached before (`lows`, keyed by the mix of reviewers that answered; a light round counts as the first reviewer's). A mix seen first blocks. Mixing reviewers lets a dropout look like progress, per-reviewer minima drift to 0 as reviewers trade findings, and comparing with the last round alone cycles when reviewers fail in turns. The deny text never names a last round: "round 3 of 3" made the agent quit at round 3.
- **Retries cannot game the round cap.** An unchanged reviewed diff (`diffKey`, code only, not the commit message) returns the stored verdict without advancing the round counter.
- **The agent must not reach the bypass.**
  - The `second-look-allow` path appears only in `systemMessage`, never in text the agent sees.
  - Any tool call that references the file is denied.
  - The file is checked and consumed only when a block is about to happen.
  - Resolve it with `git rev-parse --git-path`, because `.git` is a file in linked worktrees.
- **The cache key covers everything that shapes the result:** plugin version, reviewer names, models, the merge base, the project conventions and the full prompt arguments. Without the merge base, a rebase onto a `main` that broke the branch reused the old pass. The block threshold is not part of it, because the decision is recomputed from cached findings.
- **One reviewer never blocks alone in the light tier.** The next installed reviewers are tried in turn to confirm the findings through the `verify` prompt. Only the claims they return, or what blocked the last round and is still not fixed, matched by title or by file and line, block; a new blocking finding of their own is advice, since nobody confirmed it. If none succeeds, the findings are advice only, and they are stored with the pass so the change is checked again later.
- **Off-schema means incomplete:** `parseReview` also rejects a missing `summary` and keys outside the schema.
- **A verdict outlives a failed write.** State is written through `save` in `gate.mjs`, which reports the failure in the message. A full disk once turned a critical finding into a "hook error" pass.
- **A killed reviewer takes its children with it.** npm's `codex` is a wrapper; killing it alone left the real process holding the pipes, `close` never fired and the hook hit its own 960 s limit without a word. `kill` in `run` walks the process tree and then drops the pipes.
- **Windows matters.** npm installs CLIs as `.cmd` shims, which run only through a shell and use `quoteWin`. Native `.exe` binaries are spawned directly. Arguments passed through cmd must be a single line; this is why the schema is minified as `SCHEMA_ARG`.

## Changing the prompt or the rules

- Precision is the design goal. With several reviewers, one false critical finding from any of them blocks, so a noisy prompt multiplies false blocks across reviewers and rounds. New categories of concern belong at severity 1 unless a concrete failure scenario exists.
- Bump `version` in `.claude-plugin/plugin.json` whenever the prompt, schema or rules change. The version is part of the cache key, so old cached verdicts stop being served.

## Testing

`tests/status.test.tsx` covers the status mod (`claude plugin test .`). `tests/gate/` covers the gate (`node --test tests/gate/*.test.mjs`): tables for `detect()` and `assessRisk()`, and `gate.test.mjs`, which runs the real hook in a throwaway repository with stub `claude`, `agy` and `gh` programs (`sandbox.mjs`). Add a row or a case there for every gate bug. For an end-to-end test with the real reviewers:

1. Create a throwaway repository with a bare remote, then run `git remote set-head origin main`.
2. Plant a known bug, such as `=` for `===` in an auth check, or SQL built by concatenation.
3. Pipe a PreToolUse payload into the gate:

   ```bash
   echo '{"tool_name":"Bash","tool_input":{"command":"gh pr create --fill"},"cwd":"<repo>","session_id":"t"}' \
     | CLAUDE_PLUGIN_DATA=<scratch> node scripts/gate.mjs
   ```

4. Check the full sequence: `git commit` and the first `git push -u origin HEAD` produce no output; `gh pr create` reviews and records the branch; a planted bug in a new commit blocks the next `git push`, an unchanged retry keeps the same round, a fix passes; `git commit -m x && git push` on the reviewed branch is denied. With `SECOND_LOOK_MIN_ROUNDS=0`, a second round that does not fix anything passes at the round cap.

Run `node --test tests/gate/*.test.mjs`, `claude plugin validate .` and `claude plugin test .` before every release. `validate` reports type errors in the mod as warnings and still passes; treat them as failures.
