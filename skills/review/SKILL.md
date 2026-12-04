---
name: review
description: Run an adversarial code review of local changes with external models (Claude Opus, Codex, Gemini) in parallel. Use when the user asks for a second look, second opinion, adversarial review, cross-model review, or a codex/gemini review of uncommitted changes, a branch, or a commit.
argument-hint: "[uncommitted|staged|branch [base]|commit <sha>] [focus]"
allowed-tools: Bash(node:*) Read Grep Glob
context: fork
---

# second-look review

You run in the background, without the conversation. Your final message is the report that goes back to the user.

Run the review engine from the repository root:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review.mjs" --scope <scope> [--base <ref>] [--commit <sha>] [--focus "<text>"] [--providers codex,gemini,claude] [--tier full|light|auto]
```

- `--scope`: `uncommitted` (default: tracked changes plus untracked files), `staged`, `branch` (against `--base`, default the remote's default branch), or `commit` (needs `--commit`).
- `--tier`: `full` (default) runs every installed reviewer. `light` runs the first one. `auto` lets the risk triage decide and may skip docs/style-only changes.
- `--focus`: pass any focus the user named (security, performance, a specific concern).
- Use the user's arguments: `$ARGUMENTS`. You cannot ask questions: if the scope is unclear, use `uncommitted` and say so in the report.

A review can take up to 15 minutes, longer than a Bash call may run. Start the command with `run_in_background: true`, wait for the notification that it finished, then read its output. Do not poll it or start it again.

## Reporting

- Present findings grouped by severity (critical, important, minor, nit), keeping the provider and `file:line` on each.
- Where reviewers agree, say so, but agreement is not proof. Where they disagree, show both.
- Keep your own assessment separate from the reviewers' findings, and check a finding against the code before calling it real.
- An `INCOMPLETE` reviewer is a failed review, not a clean one. Report its error.
- If the report lists missing agent instructions, include the `ln -s` (or `mklink`) commands in your report.
- Do not edit any file or create any link: the user decides what to fix.
