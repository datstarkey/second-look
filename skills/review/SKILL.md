---
name: review
description: Run an adversarial code review of local changes with external models (Claude Opus, Codex, Gemini) in parallel. Use when the user asks for a second look, second opinion, adversarial review, cross-model review, or a codex/gemini review of uncommitted changes, a branch, or a commit.
argument-hint: "[uncommitted|staged|branch [base]|commit <sha>] [focus]"
allowed-tools: Bash(node:*) Read Grep Glob
---

# second-look review

Run the review engine from the repository root:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review.mjs" --scope <scope> [--base <ref>] [--commit <sha>] [--focus "<text>"] [--providers codex,gemini,claude] [--tier full|light|auto]
```

- `--scope`: `uncommitted` (default: tracked changes plus untracked files), `staged`, `branch` (against `--base`, default the remote's default branch), or `commit` (needs `--commit`).
- `--tier`: `full` (default) runs every installed reviewer. `light` runs the first one. `auto` lets the risk triage decide and may skip docs/style-only changes.
- `--focus`: pass any focus the user named (security, performance, a specific concern).
- Use the user's arguments: `$ARGUMENTS`. Ask only if the scope is genuinely unclear.

Set the Bash `timeout` to 600000: reviewers can take several minutes.

## Reporting

- Present findings grouped by severity (critical, important, minor, nit), keeping the provider and `file:line` on each.
- Where reviewers agree, say so, but agreement is not proof. Where they disagree, show both.
- Keep your own assessment separate from the reviewers' findings, and check a finding against the code before calling it real.
- An `INCOMPLETE` reviewer is a failed review, not a clean one. Report its error.
- If the report lists missing agent instructions, pass the `ln -s` (or `mklink`) commands on to the user. Do not create the links unless they ask.
- Do not apply fixes unless the user asks.
