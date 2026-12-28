# Design Principles & Invariants

## Problem Statement

In multi-worktree, multi-agent workflows (Orca), **human attention throughput and verification cost—not token compute—are the bottleneck**. Unscheduled interruptions destroy working context, while opaque agent summaries shift verification burden and rework onto the human.

`orca-attention-kit` treats attention management as a lightweight, reversible experiment designed around four first principles.

---

## First Principles

### FP1 — Attention Is a Bounded Queue
Human review and decision bandwidth is finite and expensive to fragment.
- **Triage interrupts by reversibility and blast radius**: `P0_blocking` pauses and asks once; `P1_batch` logs a recommendation and defers without interrupting; `P2_fyi` never interrupts.
- **Bound cognitive payload**: enforce tight caps on narratives (`goal`, `doneSummary`, `risks`, `options` 2–4 with an explicit recommendation) so decisions take seconds rather than minutes.
- **Make load visible**: surface WIP budget (`delivery` vs `exploration` weighting) before spawning more concurrent work.

### FP2 — Epistemic Separation: Claims ≠ Observations ≠ Receipts
Never treat an LLM self-report as ground truth. The data model separates three distinct evidence layers:
1. **Agent narrative (`narrative`)**: self-reported `doneSummary`, `criteriaChecks` (reconciled against `handoff.doneWhen`), `claimedChecks`, and `howToVerify`.
2. **Live workspace observations (`liveGit`)**: deterministic Git state (`headSha`, `dirtyFiles`, drift flags such as `stale_head` and `DIRTY_SINCE_CARD`) refreshed on read.
3. **Cryptographic disk receipts (`verification`)**: verifiable artifact hashes and verdicts on disk.

Claims and receipts reset on every card update so stale pass badges cannot survive new edits. A hash-verified receipt proves artifact integrity—not necessarily a passing verdict.

### FP3 — 80/20 Split: Conversational Protocol + Deterministic Spine
Optimize each side for what it does well:
- **~80% conversational protocol (`skills/attention-kit/SKILL.md`)**: humans stay in Orca Chat using natural language; no CLI syntax or dashboard operations to memorize.
- **~20% deterministic local CLI (`src/`)**: zero runtime dependencies; owns the invariants LLMs get wrong—PID-checked locks, atomic temp+rename writes, `(worktreeKey, taskId)` scoping, session ownership, CAS `revision` checks, immutable terminal decisions (supersede-only), and fail-safe `integrity: "incomplete"` reporting.
- **Authority stays in Chat**: rendered Trace Studio HTML is a read-only private snapshot; drafts grant no approval, and relay via `orca agent send` happens only when the human explicitly asks.

### FP4 — Self-Falsifying Pilot & Causal Observability
A workflow tool must prove net value rather than assume it.
- **Causal audit separation**: distinguish `current` vs `historical` findings and open P0 ages vs resolved wait times so fixed problems do not mask active risk (and vice versa).
- **Honest net-savings math**: count `kitOverheadMinutes` explicitly against savings, require matched S/M/L cohorts over a fixed 48h defect window, and check both median and mean for rework/escaped defects so small samples cannot hide single-task regressions.
- **Reversible by default**: keep all state outside Git (`$ATTENTION_HOME`) and maintain a clean kill switch.

---

## Mental Model: Software 1.0 Verifying Software 2.0

`orca-attention-kit` does not ask a second LLM to judge the first; it pairs probabilistic agent reasoning with deterministic code guardrails:

| Layer | Owner | Determinism | Role |
|---|---|---|---|
| **Judgment & RSI calibration** | Agent (`SKILL.md`) | Probabilistic | Drafts Handoffs from natural language, triages `P0`/`P1`/`P2`, writes bounded summaries and sharpens future `escalateWhen` anchors via `audit` + `--promote rule`. |
| **Invariants & verification** | CLI (`src/`) | Deterministic | Enforces locks, CAS revisions, closed-union `events.jsonl`, read-only Git fingerprints, raw-byte receipt hashes, `doneWhen` reconciliation and `integrity: "incomplete"` surfacing. |

`card update` acts as a **task checkpoint**: `in_progress`, `paused` and `done` persist state silently for recovery and replay, while only `ready_for_review` and `blocked_on_decision` (with an open `P0_blocking` item) enter the human attention queue in Chat.

---

## Core Invariants (Do Not Break)

1. **No silent degradation**: any unreadable store file, corrupted JSONL line, or failed `events.jsonl` append MUST surface `integrity: "incomplete"` with warnings; never report an empty queue as safe when incomplete.
2. **Evidence honesty**: never conflate `criteriaChecks` or `claimedChecks` with disk receipts, and never treat an intact hash on a failing verdict as a passing close.
3. **Explicit human authority**: decisions are immutable once terminal (`resolved` / `dismissed` / `superseded`); promotion flags (`--promote`) record proposals only and never mutate target repos automatically; HTML drafts never trigger mutations.
4. **Zero-pollution, zero-dependency core**: keep the CLI free of runtime dependencies and keep pilot state and generated HTML outside Git repositories.

---

## Known Pilot Limits & Open Trade-offs

These constraints are accepted for the 1-week pilot and should be addressed before promoting the kit to permanent daily infrastructure:

- **Soft protocol enforcement & empty `doneWhen` (Q1 / Q6)**: Gates 1–3 rely on LLM compliance; omitting `--expected-revision` currently bypasses CAS, missing `ORCA_AGENT_SESSION_ID` disables owner checks, omitted `--task` defaults to `'main'`, and `handoff set` allows `doneWhen: []` (which blinds `reconcileCriteria` unless the agent drafts concrete criteria up front).
- **Receipt scope and review verdicts (Q2 closed)**. `verify run --json -- <cmd> [args...]` captures a private `command_receipt`. Bind it on each `card update --command-receipt <id>` in the same worktree. Only passing commands with matching Git fingerprints qualify. `FAILED_COMMAND_RECEIPT` and `STALE_COMMAND_RECEIPT` distinguish failure from drift or unsupported inputs. Endpoint samples cannot observe edits reverted between samples. Local hashes detect corruption but provide no independent attestation. `e2e_report` remains artifact-only. A hash-verified `course_reviewer` verdict must match the passing allowlist. Other verdicts produce `FAILED_REVIEW_VERDICT` at handback. Legacy events with unknown acceptance cannot establish a verified close.
- **Lagging WIP budget**: `budget()` counts `ready_for_review` cards and open P0/P1 decisions, not active `in_progress` delivery work, so it signals review congestion after the fact rather than capping parallel starts proactively.
- **Dual-write divergence & unclosable promotion backlog**: entity JSON files and `events.jsonl` are written under separate locks without self-healing reconciliation, and because terminal decisions are immutable, `PROMOTION_BACKLOG` remains in `currentCount` indefinitely once raised.
- **Pilot measurement bias**: self-reported timing metrics and sequential Days 1–3 vs Days 4–7 cohorts (`n >= 5`) are vulnerable to estimation noise and task-difficulty drift.

### Next Evolution Candidates (Post-Pilot)

- **D2 — Stricter CLI write guards**: require explicit `--task` (forbidding `'main'` on mutations), require `--expected-revision` on updates, and require `doneWhen.length >= 1` for `delivery` Handoffs (`Q6`).
- **D3 — Leading WIP budget**: include active `in_progress` delivery work in `budget()` to warn before parallel starts saturate human review bandwidth.
- **D4 — Closable promotion backlog**: add an append-only promotion closure event or tracker so applied proposals clear `PROMOTION_BACKLOG` while keeping terminal decisions immutable.
