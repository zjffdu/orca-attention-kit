# orca-attention-kit

> **[EXPERIMENTAL · 1-WEEK PILOT]** Standalone, zero-runtime-dependency Chat-First attention management kit for multi-worktree / multi-repo Orca agent workflows.

## Architecture

- **~80% Skill protocol** ([`skills/attention-kit/SKILL.md`](skills/attention-kit/SKILL.md)): teaches Orca Chat agents (Gemini, Codex, Claude) how to set pre-run `Handoff` boundaries, triage interruptions (`P0_blocking` / `P1_batch` / `P2_fyi`), write bounded `Recovery Card` summaries, handle natural-language batch approvals, and relay decisions via `orca agent send` only when explicitly asked.
- **~20% deterministic CLI** (`src/cli.ts`): agent-called local tool providing cross-worktree shared state (`$ATTENTION_HOME` or `~/.local/state/orca-attention`, mode `0700`, zero git pollution), live `git` drift checks, optional disk-receipt SHA verification, `(worktreeKey, taskId)` ownership & `revision` CAS, PID-checked locks, and 1-week matched before/after pilot summaries.

## Usage (Agent-Called Backend)

Humans stay in Orca Chat and speak natural language (e.g., “看下待办”, “1 选 A 沉淀规则，2 选 A，通知它们继续”). Agents invoke:

```bash
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts status --cwd "$(pwd)" --json
```

## Replay and review

Run these examples from the kit directory with Node 22.18+ and the same `ATTENTION_HOME` as the pilot.

```bash
node src/cli.ts trace --json
node src/cli.ts trace --task orbit-hints-07 --json
node src/cli.ts audit --json
node src/cli.ts render --out attention-review.html --json
```

- `trace` lists task keys or replays one timeline. Use `--repo` and `--worktree-key` to narrow the scope. A `snapshot_only` task has no event history. A `partial` trace has detectable gaps.
- `audit` separates current and historical findings, including missing or unmet/unverified `doneWhen` checks, failed E2E hard gates, verification hints and rework. Open P0 ages and resolved wait times are measured separately.
- `render` produces a self-contained Trace Studio HTML snapshot. Use a fresh filename outside the store or omit `--out` for stdout. Add `--all` for FYIs and closed decisions. Inspect warnings and `truncated`. If the snapshot exceeds the inline limit, narrow it with `--repo` or `--task`. Drafts require explicit approval in Chat.

Successful mutations append structured metadata to `$ATTENTION_HOME/events.jsonl`. An append failure leaves the primary save intact and reports incomplete integrity. Re-read before retrying a write. Keep generated HTML private because it contains task and decision text.

## Development & Verification

```bash
pnpm install
pnpm typecheck
pnpm test
```

## Kill Switch

If the 1-week pilot does not prove `verdict: "net_savings"` without quality regression:

```bash
rm -f ~/.agents/skills/attention-kit
rm -rf /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit
```
