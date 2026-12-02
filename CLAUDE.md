# second-look

Claude Code plugin. A PreToolUse hook sends the diff of `git commit`, `git push` or `gh pr create` to external reviewer CLIs (Codex, Gemini or Antigravity, and Claude), and blocks the command on serious findings. A skill provides the same review on demand. README.md is the user-facing spec; keep it in sync with behaviour and configuration.

## Layout

- `hooks/hooks.json`: registers `scripts/gate.mjs` on `Bash|PowerShell|Write|Edit|MultiEdit|NotebookEdit`, timeout 900 s. The file tools are matched only to stop the agent writing the bypass file.
- `scripts/gate.mjs`: hook orchestration. It runs parse, capture, dedupe, triage, review, verify and decide.
- `scripts/review.mjs`: CLI behind `skills/review/SKILL.md`. It prints a markdown report.
- `scripts/lib/command.mjs`: shell tokenizer and command classifier. It returns the gated target, a chain error, or null.
- `scripts/lib/diff.mjs`: everything that shells out to git: diff capture per scope, base/head range resolution, patch ids and commit messages.
- `scripts/lib/risk.mjs`: deterministic triage (`skip`, `light` or `full`). It also builds the code-only patch that reviewers see.
- `scripts/lib/prompt.mjs`: the reviewer prompt.
- `scripts/lib/review.mjs`: the provider table, process spawning, output validation and the blocking rule (`isBlocking`).
- `scripts/lib/state.mjs`: JSON stores under `CLAUDE_PLUGIN_DATA`:
  - `reviews/`: the cache.
  - `rounds/`: blocked-round state per session and repository.
  - `patches/`: patch ids already passed or put to the user.
- `schema/findings.schema.json`: the single findings contract. It is passed to `claude --json-schema` and `codex --output-schema`, quoted in the prompt, and enforced again by `parseReview` for reviewers without schema support.

## Invariants

Each of these exists because breaking it caused, or would cause, a real failure:

- **Zero runtime dependencies.** Use Node built-ins only; the plugin runs from the install cache with no `npm install`.
- **Fail open, loudly.** A missing CLI, a timeout, unusable output or a crash never blocks the user's command. It emits a `systemMessage` for the user and `additionalContext` telling the agent the change went unreviewed.
- **Never emit `permissionDecision: "allow"`.** It skips the user's own permission prompt. A pass means no decision. A hand-over to the user means `ask`.
- **Reviewers are truly read-only.**
  - Claude needs `--tools Read,Grep,Glob` together with `--restricted --strict-mcp-config --disable-slash-commands`. `--allowedTools` alone only pre-approves tools; it restricts nothing. The child would then inherit the user's Bash allow rules, and an injected diff could run commands.
  - Codex runs under `--sandbox read-only --ephemeral`.
  - Gemini runs under `--approval-mode default`.
  - Never add `--yolo`, `--dangerously-skip-permissions` or similar flags.
- **Reviewers run with `SECOND_LOOK=off`**, so they can never re-enter this hook.
- **Off-schema output is an incomplete review, not a clean one.** `parseReview` validates every field and throws. A single malformed finding once crashed formatting, after the result had already been cached as a pass.
- **The diff reaches reviewers over stdin only,** inside delimiter tags carrying a fresh random nonce. A static `END DIFF` marker can be forged by a diff line.
- **The reviewed diff must be the landed diff.** Commands that run other steps before the gated one are denied with instructions to split them. Pathspecs, `-a`, `--amend`, pushes of other refs and `--base` all change the scope; see `toTarget` and `resolveRange`.
- **Retries cannot game the round cap.** An unchanged diff (`diffKey`) returns the stored verdict without advancing the round counter.
- **The agent must not reach the bypass.**
  - The `second-look-allow` path appears only in `systemMessage`, never in text the agent sees.
  - Any tool call that references the file is denied.
  - The file is checked and consumed only when a block is about to happen.
  - Resolve it with `git rev-parse --git-path`, because `.git` is a file in linked worktrees.
- **The cache key covers everything that shapes the result:** plugin version, reviewer names, models and the full prompt arguments. The block threshold is not part of it, because the decision is recomputed from cached findings.
- **One vendor never blocks alone in the light tier.** A second vendor must confirm the findings through the `verify` prompt.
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
