---
name: session-rsi
description: >-
  Run an evidence-gated, anti-sycophancy end-of-session Recursive Self-Improvement (RSI)
  review across any repository to shift recurring failures left into Software 1.0 hard gates
  (tests, CLI checks) or lean Software 2.0 soft gates (SKILL.md, AGENTS.md, DESIGN.md).
  Use when the user asks "收尾复盘", "这个session有什么可以沉淀", "沉淀一下", "session RSI",
  "end-of-session distillation", "distill lessons", or when orca-attention-kit reports
  `rsiSuggested: true` on `card update --status done`.
---

# Session RSI — Shift-Left End-of-Session Distillation

Distill only net-new, high-recurrence lessons from a completed session without bloating project docs or inventing work. Zero candidates is a valid, healthy result.

## R1 — Event-Driven Trigger Gate

Run this review **only** when the session had at least one concrete friction signal (regardless of task size):

- Rework, rejected review/design, or a late verification failure (`rework`, `FAILED_*`, `STALE_*`)
- A misclassification, scope surprise, or alignment miss (`P0_blocking`, unmet `doneWhen`)
- A human-overridden implicit taste/design decision (a default surfaced at handback that the user explicitly corrected — never trigger on uncontested choices that were merely listed)
- A counterintuitive technical trap or non-trivial architectural trade-off

If the session was smooth with none of these signals, report **0 items to distill** and stop.

## R2 — Anti-Sycophancy, Evidence-Gated Extraction (Default = 0)

Before proposing any candidate:

1. **Check existing coverage first**: inspect the actual codebase, tests, and docs (`rg` / file reads). If an existing test, linter, or CLI validation already catches the failure mode, **do not duplicate it as prose** in `AGENTS.md` or `SKILL.md`.
2. **Normalize returning 0 items**: never pad a list to look thorough.
3. **Require a 4-tuple for every candidate** (drop any item missing one):
   - **Failure / friction**: concrete mistake or surprise observed in this session
   - **Evidence**: exact `file:line`, commit hash, or test/command output
   - **Next trigger**: specific condition under which this will recur
   - **Counter-argument**: why it might *not* be worth persisting (existing coverage, one-off rarity, or maintenance cost)

## R3 — Software 1.0 vs 2.0 Sink Routing (Prefer Hard Over Soft)

Apply the 4-question filter to choose the right sink:

| Filter | Prefer **Software 1.0 (Hard Gate)** | Prefer **Software 2.0 (Soft Gate)** |
|---|---|---|
| **Formalizability** | Expressible as an unambiguous predicate (`true/false`) | Depends on business semantics or judgment |
| **False-positive cost** | Near-zero false positives (hard invariant) | Hard-coding would block legitimate work |
| **Blast radius** | Silent corruption, privacy/security leak, or false green | Reversible, low-cost, easy to fix later |
| **Stability** | Proven across runs and stable | Still experimental / evolving |

Route each surviving candidate strictly in this priority order:

1. **Software 1.0 Hard Gate** *(default whenever formalizable)*: a fail-first regression test, CLI/schema validation, or lint check. Never write prose instructions for an invariant a 10-line test or validator can enforce.
2. **1.0 Structure + 2.0 Semantics Split**: when semantics are fuzzy (e.g., severity triage), lock structure in 1.0 and keep only semantic judgment in 2.0.
3. **Software 2.0 Soft Gate**:
   - `SKILL.md`: repeatable multi-step judgment/interaction workflows
   - `AGENTS.md`: minimal pre-edit redlines + pointers to code/tests (never repeat test assertions verbatim)
4. **Context / Trade-off Memory (non-gate)**: `DESIGN.md` or ADR for *Why*, non-goals, and explicitly labeled `Assumed` evolution ideas.
5. **Cross-repo personal habits**: recommend `/learn` rather than polluting a single repo.
6. **Target-repo write boundary**: default write scope is strictly the **current target repository** being worked on. If a candidate targets a shared cross-repo kit or global skill (e.g., `orca-attention-kit`, `~/.agents/skills/*`, `~/.gemini/skills/*`) during a project task, label it `[SHARED-KIT PROPOSAL]` and output it as a separate proposal only — never edit shared kit/skill repositories as a side effect of a project session.

**Degraded-mode honesty**: if time constraints force documenting something that belongs in 1.0, mark it explicitly as `[TODO: harden in CLI/test]` rather than presenting it as closed.

## Human Gate (Required Before Any Edit)

Present a compact numbered P0/P1/P2 table (showing ID, target sink, 1-line summary, evidence, and counter-argument) — or state **0 items**. Wait for the user's explicit selection (e.g., `1 写测试，2 跳过`) before modifying any repository file.

## R4 — Compile-Down & 5-Task Falsification Window

- Treat newly added doc/skill rules as **provisional**. Across the next ~5 similar tasks, check whether the same failure class recurred or whether the rule earned its context cost.
- **Compile down & prune**: when a 2.0 Soft Gate graduates into a 1.0 Hard Gate (test or validator), delete or compress the superseded prose. Before adding a line to a dense instruction file (`AGENTS.md`, `SKILL.md`), check whether a stale or redundant rule can be merged or removed.
