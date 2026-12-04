# second-look

Claude Code plugin. A PreToolUse hook sends the diff of `git commit`, `git push` or `gh pr create` to external reviewer CLIs (Codex, Antigravity and Claude), and blocks the command on serious findings. A skill provides the same review on demand. README.md is the user-facing spec; keep it in sync with behaviour and configuration.

## Layout

- `hooks/hooks.json`: registers `scripts/gate.mjs` on `Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit`, timeout 960 s, which leaves room after the 900 s review budget. The file tools are matched only to stop the agent writing the bypass file.
- `scripts/gate.mjs`: hook orchestration. It runs parse, capture, dedupe, triage, review, verify and decide.
- `scripts/review.mjs`: CLI behind `skills/review/SKILL.md`. It prints a markdown report.
- `scripts/lib/command.mjs`: shell tokenizer and command classifier. It returns the gated target, a chain error, or null.
- `scripts/lib/diff.mjs`: everything that shells out to git: diff capture per scope, commit capture on a copied index, base/head range resolution, commit fingerprints and commit messages.
- `scripts/lib/risk.mjs`: deterministic triage (`skip`, `light` or `full`). It also builds the code-only patch that reviewers see.
- `scripts/lib/prompt.mjs`: the reviewer prompt.
- `scripts/lib/review.mjs`: the provider table, process spawning, output validation and the blocking rule (`isBlocking`).
- `scripts/lib/state.mjs`: JSON stores under `CLAUDE_PLUGIN_DATA`:
  - `reviews/`: the cache.
  - `rounds/`: blocked-round state per session and repository.
  - `patches/`: commit fingerprints already passed or put to the user.
- `schema/findings.schema.json`: the single findings contract. It is passed to `claude --json-schema` and `codex --output-schema`, quoted in the prompt, and enforced again by `parseReview` for reviewers without schema support.

## Invariants

Each of these exists because breaking it caused, or would cause, a real failure:

- **Zero runtime dependencies.** Use Node built-ins only; the plugin runs from the install cache with no `npm install`.
- **Fail open, loudly.** A missing CLI, a timeout, unusable output or a crash never blocks the user's command. It emits a `systemMessage` for the user and `additionalContext` telling the agent the change went unreviewed.
- **Never emit `permissionDecision: "allow"`.** It skips the user's own permission prompt. A pass means no decision. A hand-over to the user means `ask`.
- **Codex and Antigravity reviewers are truly read-only. Claude is not, by the owner's choice.**
  - Claude runs `claude -p '/code-review medium'` with the reviewer prompt on stdin, which becomes the skill's review target. It keeps Claude Code's normal tools under the user's own permission settings; `--allowedTools 'Bash(git *),Read,Grep,Glob,Agent'` pre-approves what `/code-review` needs. Keep `--strict-mcp-config --disallowedTools mcp__*`: installed plugins can register MCP tools that survive `--strict-mcp-config` (tested: workbench's `run_in_terminal`). The forked skill calls `StructuredOutput` itself, so the findings come from that tool call, not from the top-level `result` event; about half the time it writes the JSON as text instead, which arrives as `result.result` and still goes through `parseReview`.
  - Codex runs under `--sandbox read-only --ephemeral`.
  - Antigravity (`agy`) ignores piped stdin in `-p` mode, so it takes the prompt as one `stream-json` event. In that mode it approves every tool by itself, so `--settings` must deny `write_file`, `command` and `mcp`. Those are the only valid deny actions besides `read_file`: agy silently ignores unknown ones, including `*`. Tested: with the deny rules, writes, commands and subagent writes are refused. `search_web` cannot be denied.
  - Never add `--yolo`, `--dangerously-skip-permissions` or similar flags.
- **Reviewers run with `SECOND_LOOK=off`**, so they can never re-enter this hook.
- **Off-schema output is an incomplete review, not a clean one.** `parseReview` validates every field and throws. A single malformed finding once crashed formatting, after the result had already been cached as a pass.
- **The diff reaches reviewers over stdin only,** inside delimiter tags carrying a fresh random nonce. A static `END DIFF` marker can be forged by a diff line.
- **The reviewed diff must be the landed diff.**
  - A command may hold one gated action, plus one push directly after a commit. Other steps before it, or further gated actions after it, are denied with instructions to split them.
  - The tokenizer drops redirections and `#` comments; otherwise `2>&1` became a pathspec and emptied the diff. A command that is only a redirection (`> file`, which truncates the file) is kept as a `>` command, so it counts as another step and is denied. An fd prefix is dropped only when unquoted.
  - `replayProblem` denies replays that would be wrong or have side effects before approval: a `git add` in another worktree, and staging changed files that have a configured clean filter such as Git LFS. Git LFS is often configured globally, so it checks the changed files' `filter` attribute, not only the config. `git add -p/-i/-e/--pathspec-from-file` and `git commit -p/--interactive/--pathspec-from-file` cannot be replayed, so they are denied too.
  - A commit is captured by `captureCommit`, which replays the staging steps on a copy of the index: `git add` from the same command, `-a`, `--include` and pathspecs, run with raw pathspecs from the command's directory so pathspec magic still works.
  - Pushes of other refs and `--base` change the range; see `resolveRange`.
- **Commit identity is exact content:** the parent tree and the new tree. `git patch-id` ignores whitespace, so a pass could carry over to a Python change with different indentation. A stored pass keeps its findings and counts only while none of them would block under the current policy.
- **Retries cannot game the round cap.** An unchanged reviewed diff (`diffKey`, code only, not the commit message) returns the stored verdict without advancing the round counter.
- **The agent must not reach the bypass.**
  - The `second-look-allow` path appears only in `systemMessage`, never in text the agent sees.
  - Any tool call that references the file is denied.
  - The file is checked and consumed only when a block is about to happen.
  - Resolve it with `git rev-parse --git-path`, because `.git` is a file in linked worktrees.
- **The cache key covers everything that shapes the result:** plugin version, reviewer names, models and the full prompt arguments. The block threshold is not part of it, because the decision is recomputed from cached findings.
- **One reviewer never blocks alone in the light tier.** The next installed reviewers are tried in turn to confirm the findings through the `verify` prompt. If none succeeds, the findings are advice only, and they are stored with the pass so the change is checked again later.
- **Off-schema means incomplete:** `parseReview` also rejects a missing `summary` and keys outside the schema.
- **Windows matters.** npm installs CLIs as `.cmd` shims, which run only through a shell and use `quoteWin`. Native `.exe` binaries are spawned directly. Arguments passed through cmd must be a single line; this is why the schema is minified as `SCHEMA_ARG`.

## Changing the prompt or the rules

- Precision is the design goal. With several reviewers, one false finding from any of them blocks, so a noisy prompt multiplies false blocks across reviewers and rounds. New categories of concern belong at severity 1 unless a concrete failure scenario exists.
- Bump `version` in `.claude-plugin/plugin.json` whenever the prompt, schema or rules change. The version is part of the cache key, so old cached verdicts stop being served.

## Testing

There is no test suite yet. To check detection, call `detect()` from `scripts/lib/command.mjs` directly with tricky command lines. For an end-to-end test:

1. Create a throwaway repository with a bare remote, then run `git remote set-head origin main`.
2. Plant a known bug, such as `=` for `===` in an auth check, or SQL built by concatenation.
3. Pipe a PreToolUse payload into the gate:

   ```bash
   echo '{"tool_name":"Bash","tool_input":{"command":"git add -A && git commit -m x"},"cwd":"<repo>","session_id":"t"}' \
     | CLAUDE_PLUGIN_DATA=<scratch> node scripts/gate.mjs
   ```

4. Check the full sequence: block, then an unchanged retry with the same round, then a partial fix at round 2, then a pass. After committing, `git push` should report that the commit was already reviewed. Setting `SECOND_LOOK_MAX_ROUNDS=0` exercises the hand-over to `ask`.

Run `claude plugin validate .` before every release.
