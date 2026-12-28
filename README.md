# orca-attention-kit

> **[EXPERIMENTAL · 1-WEEK PILOT]** Standalone, zero-runtime-dependency Chat-First attention management kit for multi-worktree / multi-repo Orca agent workflows.

## Architecture

See [`DESIGN.md`](DESIGN.md) for the kit's first principles, invariants and known pilot trade-offs.

- **~80% Skill protocol** ([`skills/attention-kit/SKILL.md`](skills/attention-kit/SKILL.md) + [`skills/session-rsi/SKILL.md`](skills/session-rsi/SKILL.md)): teaches Orca Chat agents (Gemini, Codex, Claude) how to set pre-run `Handoff` boundaries, triage interruptions (`P0_blocking` / `P1_batch` / `P2_fyi`), write bounded `Recovery Card` summaries, handle natural-language batch approvals, relay decisions via `orca agent send` only when explicitly asked, and run evidence-gated end-of-session RSI distillation when `done` flags friction.
- **~20% deterministic CLI** (`src/cli.ts`): agent-called local tool providing cross-worktree shared state (`$ATTENTION_HOME` or `~/.local/state/orca-attention`, mode `0700`, zero git pollution), live `git` drift checks, optional disk-receipt SHA verification, `(worktreeKey, taskId)` ownership & `revision` CAS, PID-checked locks, and 1-week matched before/after pilot summaries.

## Usage (Agent-Called Backend)

Humans stay in Orca Chat and speak natural language (e.g., “看下待办”, “1 选 A 沉淀规则，2 选 A，通知它们继续”). Agents invoke:

```bash
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts status --cwd "$(pwd)" --json
```

## Verify a command and attach the receipt

From the kit directory, choose a target package and use the same private `ATTENTION_HOME` outside Git for both commands. Put all kit flags before `--`. The child gets every argument after it literally, runs in the selected directory without a shell, and inherits your environment. Use a trusted command that leaves the workspace unchanged.

```sh
target=/path/to/your/package
node src/cli.ts verify run --cwd "$target" --label "Package tests" --timeout-ms 300000 --json -- pnpm test
# Set receipt_id to the returned id. Revision 0 creates a new card.
node src/cli.ts card update --cwd "$target" --task package-tests --goal "Check package tests" \
  --status ready_for_review --expected-revision 0 --how-to-verify "Run pnpm test" \
  --command-receipt "$receipt_id" --json
```

Read `passed`, `exitCode`, `signal` and `timedOut` in the result. A successful CLI invocation can record a failed check. Timeouts default to five minutes (1–3,600,000 ms allowed). Launch errors and combined output above 16 MiB produce no receipt. Files in `$ATTENTION_HOME/receipts/` record the executable basename, argument count, hashes, output byte counts, timing and workspace identity. Keep executable names and optional labels free of secrets. Arguments and output are never saved as text.

- Use exactly one receipt source when attaching evidence. The JSON input key is `commandReceipt`. Reattach the ID on `done` and every other update that needs evidence. Omitted receipts and `claimedChecks` reset.
- Clean and dirty worktrees can match. The kit compares HEAD, Git status, staged and unstaged diffs, and non-ignored untracked files before and after execution and again at binding. Edits restored between samples are invisible. Submodules, hidden index entries, nested repos, special files, untracked files above 16 MiB and diffs above 32 MiB prevent a match. Non-Git runs can be recorded but cannot produce a verified close.
- `FAILED_COMMAND_RECEIPT` means the command failed. `STALE_COMMAND_RECEIPT` means the workspace changed or could not be verified at binding. Live drift after closing leaves the historical result intact.
- `--review-run` checks the verdict hash independently of acceptance. Only PASS, PASSED, APPROVE, APPROVED, ACCEPT, ACCEPTED and READY pass after trimming and ignoring case. Other intact verdicts trigger `FAILED_REVIEW_VERDICT` on review or completion. Legacy events with unknown acceptance cannot establish a verified close.

## Replay and review

Run these examples from the kit directory with Node 22.18+ and the same `ATTENTION_HOME` as the pilot.

```bash
node src/cli.ts trace --json
node src/cli.ts trace --task orbit-hints-07 --json
node src/cli.ts audit --json
node src/cli.ts render --out "$HOME/attention-review.html" --json
```

- `trace` lists task keys or replays one timeline (including `rsiSuggested` and `rsiReasons`). Use `--repo` and `--worktree-key` to narrow the scope. A `snapshot_only` task has no event history. A `partial` trace has detectable gaps.
- Closing a task with `card update --status done` also returns `rsiSuggested` and `rsiReasons` when the task experienced `rework`, a `P0_blocking` decision, or Gate 1/3 anomalies—acting as a deterministic trigger for `session-rsi` while staying silent on smooth runs.
- `audit` separates current and historical findings, including missing or unmet/unverified `doneWhen` checks, failed E2E hard gates, verification hints and rework. Open P0 ages and resolved wait times are measured separately.
- `render` produces a self-contained Trace Studio HTML snapshot. Use a fresh filename outside the store or omit `--out` for stdout. Add `--all` for FYIs and closed decisions. Inspect warnings and `truncated`. If the snapshot exceeds the inline limit, narrow it with `--repo` or `--task`. Drafts require explicit approval in Chat.

Successful handoff, card, inbox and metric writes append structured metadata to `$ATTENTION_HOME/events.jsonl`. An append failure leaves the primary save intact and reports incomplete integrity. Re-read before retrying a write. Keep generated HTML private because it contains task and decision text.

## Development & Verification

```bash
pnpm install
pnpm typecheck
pnpm test
```

## Kill Switch

If the 1-week pilot does not prove `verdict: "net_savings"` without quality regression:

```bash
rm -f ~/.agents/skills/attention-kit ~/.agents/skills/session-rsi
rm -rf /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit
```
