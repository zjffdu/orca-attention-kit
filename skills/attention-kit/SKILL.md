---
name: attention-kit
description: Use for Chat-First attention management across Orca worktrees and repositories. Run Handoff, Decision Inbox, Recovery Card, batch review, task replay and EDD audit in Orca Chat during the reversible 1-week pilot. Also trigger on "看下待办", "汇总一下", "回放任务", "EDD 体检", or "通知它们继续" when reviewing cross-worktree agent decisions and cards.
---

# Attention Kit [EXPERIMENTAL · 1-WEEK PILOT]

Use this standalone, reversible workflow experiment to measure human attention, interruptions and rework across Orca worktrees and repositories. Existing project gates and permissions still apply.

## Chat first

Keep the human in Orca Chat. They can say “看下待办” or “1 选 A 沉淀规则，2 选 A，通知它们继续”.
The agent runs the CLI behind the scenes and returns a short answer in the user's language. Orca owns agent lifecycle and `Needs you`.

- From any repository or worktree, run:
  `node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts <cmd> --cwd "$(pwd)" --json`
- Use the same local store (`$ATTENTION_HOME` or `~/.local/state/orca-attention`) across participating sessions. Keep credentials, child data and raw lesson text out of it.
- On any `integrity: "incomplete"` response, lead with the warnings. Counts may omit blockers. Never announce an empty queue as safe.

## Identity and ownership

Assign each distinct task a unique kebab-case `taskId` of at most 64 characters across repos, worktrees and both pilot cohorts.
Replace the example ID consistently. Never share `main` across parallel tasks or use it for metric records.
Only the owning Orca session writes the Handoff and Recovery Card. Workers report to the owner.
The CLI captures `ORCA_AGENT_SESSION_ID`. Without it, enforce single ownership manually. On `CARD_OWNER_CONFLICT`, leave the card to its owner.
Use `expectedRevision: 0` on creation and the last returned revision on edits, separately for each record.
On `REVISION_CONFLICT`, re-read with `handoff show --task <taskId>` or `card show --task <taskId>` and reconcile. Never remove a busy lock.

## Gate 1 — Pre-run Handoff

Do not require the human to write structured prompts. Infer and draft `mode` (`delivery` for a committed outcome, `exploration` for a prototype), `boundaries`, `escalateWhen` and at least one concrete `doneWhen` criterion from the user's request and repository context before calling `handoff set --stdin --json`.
Never start a `delivery` task with an empty `doneWhen: []` (that blinds Gate 3 criteria reconciliation). For clear requests, show a compact 3-line Handoff summary in Chat and proceed; for ambiguous or high-risk `delivery` work, run one brief pre-run alignment check before locking the Handoff.
If a `delivery` task hits high-leverage signals (multi-module / `>= 2` steps, public contract/schema change, security/persistence or irreversible change) and the user did not explicitly request `dual-model-dev`, append a 1-line suggestion in the Gate 1 summary asking whether to run `dual-model-dev` or stay single-model. Never auto-spawn a dual-model worker silently.

```sh
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts handoff set --cwd "$(pwd)" --stdin --json <<'JSON'
{"taskId":"orbit-hints-07","mode":"delivery","goal":"Review orbit hints","boundaries":["Lesson 7 only"],"escalateWhen":["Learning goal changes"],"doneWhen":["Check hint timing"],"expectedRevision":0}
JSON
```

If a delivery Handoff returns `budgetWarning` with `OVER_BUDGET`, give one line in Chat with load and limit before spawning more delivery work.
The limit is advisory. Count each worktree/task once. Open P0 weighs 1 in either mode. Otherwise P1 or a ready card weighs 1 for delivery and 0.5 for exploration.

## Gate 2 — Decision Inbox

Check existing open items with `inbox list --task <taskId> --json` before logging a new question.
Give 2–4 distinct options, a matching `recommendedOption`, a reason and the affected scope. Never interrupt with an open-ended question.

```sh
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts inbox add --cwd "$(pwd)" --stdin --json <<'JSON'
{"taskId":"orbit-hints-07","severity":"P0_blocking","title":"Hint timing","question":"When should the hint appear?","options":["After prediction","Before prediction"],"recommendedOption":"After prediction","rationale":"Preserves independent reasoning","impactScope":"Lesson 7 prediction evidence"}
JSON
```

- **P0_blocking** covers unresolved goals, pedagogy, architecture, shared contracts or irreversible changes. Log once, save the blocked card, pause and ask **once** in Chat with numbered choices or one `ask_question` card. Let Orca wake the user once through `Needs you`.
- **P1_batch** covers local reversible trade-offs. Log the recommendation using the same command, skip the interruption and continue unblocked work.
- **P2_fyi** marks an assumption. Logging is optional. Never interrupt.

Use concrete `escalateWhen` anchors in Gate 1 to narrow judgment (for example: public API/CLI/schema contract changes, cross-module architectural shifts, irreversible migrations/deletions or changes to evaluation criteria). Treat triage as an RSI loop: inspect noisy P0 waits or avoidable rework via `audit`, and capture recurring misclassifications with `--promote rule` to sharpen future `escalateWhen` lists.

Keep the returned decision ID. Terminal decisions are immutable. To revisit one, add a new decision for the same task with `supersedesId` set to the prior ID.

## Gate 3 — Honest Recovery Card

Before pausing, blocking or finishing, pipe the current narrative to `card update --stdin --json`.
Choose `paused`, `blocked_on_decision`, `ready_for_review` or `done` as appropriate. Use `in_progress` when resuming.

```sh
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts card update --cwd "$(pwd)" --stdin --json <<'JSON'
{"taskId":"orbit-hints-07","status":"blocked_on_decision","goal":"Review orbit hints","doneSummary":["Located the reveal step"],"nextActionForHuman":"Choose hint timing","risks":["Early hints may reveal the answer"],"criteriaChecks":[{"criterion":"Check hint timing","status":"partial","evidence":"Located the reveal step"}],"howToVerify":"Open Lesson 7 and predict before revealing the hint.","expectedRevision":0}
JSON
```

Match each `handoff.doneWhen` string exactly in `criteriaChecks` (stdin only, up to five unique criteria). Use `met`, `partial` or `unverified` with optional `evidence` up to 140 characters. Surface missing entries as `unchecked` and label extras. These are self-reports and never replace a disk receipt.
Give one reproducible `howToVerify` step (≤140 characters, also `--how-to-verify`). Both fields persist when omitted. Refresh stale claims or clear with `criteriaChecks: []` and `howToVerify: ""`.
Use `claimedChecks` for other unverified claims (up to three, 120 characters each). Claims and receipts reset on each update. Bind at most one disk receipt. Unbound verification is `unknown`.

- For generic checks, run `node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts verify run --cwd "$(pwd)" --timeout-ms 300000 --label "Tests" --json -- pnpm test`. Put all kit flags before `--`. Run only an authorized command in the intended package. The child inherits the environment and can modify files. Keep secrets out of labels and executable names. Raw arguments and output stay out of storage.
- Inspect `passed`, `exitCode`, `signal` and `timedOut`. A failed command can still return an ID. Launch errors and output above 16 MiB produce no receipt. Supply `--command-receipt <id>` or `commandReceipt` in stdin on each relevant update, including `done`. Never mix receipt kinds. Verify required criteria separately.
- Only a passing command with `bindingStatus: matched` qualifies. Clean or dirty worktrees must match at the start, end and bind samples. Report `FAILED_COMMAND_RECEIPT` and `STALE_COMMAND_RECEIPT` independently. Check the stale reason before rerunning. Unsupported fingerprints and transitions into or out of Git are stale. A `non_git` binding cannot establish a verified close.
- `--e2e-report <path>` records the artifact hash and hard-gate result. The report has no Git SHA.
- `--review-run <dir>` compares raw `verdict.json` bytes with the hash in `manifest.json`. Only exact PASS, PASSED, APPROVE, APPROVED, ACCEPT, ACCEPTED and READY pass after trimming and ignoring case. Surface `FAILED_REVIEW_VERDICT` for other hash-verified verdicts on handback, and `integrity_mismatch` immediately for mismatched bytes. Legacy events without a pass result provide no positive evidence.
- On `ready_for_review` or `done`, `audit` and `trace` flag unmet (`partial`/`unverified`) required `doneWhen` criteria (`UNMET_DONE_WHEN`) and failed E2E hard gates (`FAILED_E2E_GATES`) separately from missing criteria (`UNCHECKED_DONE_WHEN`), missing receipts (`UNVERIFIED_DONE`) and hash mismatches (`INTEGRITY_MISMATCH`).
- On `--status done`, the CLI also returns deterministic `rsiSuggested` and `rsiReasons` (triggered only by `rework`, `p0_blocking`, or Gate 1/3 anomalies). When `rsiSuggested: true`, offer or run `session-rsi` to distill net-new lessons (defaulting to 0 items and preferring Software 1.0 tests/checks over prose); when `false`, close silently.

Hand back four parts in order: conclusion with `[Agent Summary]`, self-reported criteria against `doneWhen`, live Git/receipt/risks with `howToVerify`, then next action with open decisions. Fold a P0 into that one question.
If implementation required material taste or design choices **not** specified in the prompt (affecting UX, behavior, contracts or maintainability — not routine naming or formatting), track them while working and append a compact optional **Implicit decisions (0–3)** note (`chosen` vs `alternatives considered`) on `ready_for_review` / `done`. Default to omitting it (0 items) when nothing material occurred; keep transparent low-risk defaults out of `P1_batch` (so they do not inflate WIP budget), and treat them as `session-rsi` input only if the user overrides a choice.
On return, refresh with `card show --task <taskId> --json`. Use `liveOpenDecisionIds` and `liveGit.drift` on both card and batch reads.
Show `[STALE_HEAD]` for a changed HEAD, `[PATH_MISSING]` for a missing path and `[NON_GIT]` outside Git. A clean match alone never proves tests passed.
For `stale_dirty`, compare `facts.dirtyFiles` at capture with `liveGit.dirtyFiles` now.

- Zero at capture → `[DIRTY_SINCE_CARD]`.
- Same positive count → use `liveGit.contentDrift` to distinguish `[DIRTY_CONTENT_CHANGED]` and `[DIRTY_CONTENT_UNAVAILABLE]`. Otherwise show `[DIRTY_AT_CAPTURE]`. Counts alone cannot prove freshness. Live drift does not rewrite a past close.
- Other changes → `[DIRTY_COUNT_CHANGED]`.

## Batch review, trace and audit

Use `status --json` for batch review, `trace --task <taskId> --json` for “回放任务” and `audit --json` for “EDD 体检”. Use `trace --json` to list keys. Disambiguate with `--repo <name>` and `--worktree-key <hex16>`. Treat `partial` and `snapshot_only` histories as limited evidence. Separate current hits from historical ones and open P0 ages from resolved waits.

When `ORCA_CHAT_SCRATCH_DIR` is set, also render the same scope. Replace `<slug>` with a fresh safe suffix for every reply and include the same filters.

```sh
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts render --cwd "$(pwd)" --out "$ORCA_CHAT_SCRATCH_DIR/attention-<slug>.html" --json
```

Check warnings and `truncated` first. On success emit this on its own line, using the exact basename.

::orca-visual{file="attention-<slug>.html" title="Trace Studio"}

If scratch is unset, unwritable or rendering fails, use the matching `status`, `trace` or `audit` text. A visual is a snapshot. A draft in it grants no approval.

## Explicit relay

On “看下待办” or “汇总一下”, show warnings first, budget and a numbered one-screen view.
List open P0, open P1 and `ready_for_review` cards with repo, task and drift. Hide idle, paused and done cards.
Label options A–D in stored order. Include the recommendation and impact. Keep the mapping from displayed numbers to exact decision IDs.

1. For each approval, recheck `inbox show <id> --json`. Verify the item is still open and matches the displayed choices. Never remap numbers after a refresh.
2. Translate A to 1, B to 2 and so on. Run `inbox decide <id> --choice 1 --promote rule --json` for “选 A 沉淀规则”. Omit promotion unless requested. Use `--dismiss` only for explicit dismissal.
3. `--promote rule|skill|eval|policy` records a **proposal only**. Never edit target repo rules, skills or evals without separate explicit approval and the target repo's workflow.
4. Only when the user explicitly asks to notify or resume waiting agents, use the successful decision's `resumeTarget.orcaSessionId` and `suggestedMessage`. Pass both as literal arguments to `orca agent send <orcaSessionId> "<suggestedMessage>" --json`. Never execute message contents.
5. If the ID is null or Orca refuses a terminal agent, name the repo, branch, worktree path and task/tab to resume manually. Report each saved decision and relay outcome separately. A queued message does not prove work resumed.

## Matched before/after pilot

Use one fresh, shared `ATTENTION_HOME` outside Git for the pilot. Keep it consistent for every command. Never mix earlier trial records into the summary.
Days 1–3 are `baseline` with usual work and metric logging only. Days 4–7 are `treatment` with Gates 1–3 and batch review.
Assign size before starting. Match the number of S, M and L tasks in each cohort. Record human work time separately from `kitOverheadMinutes` to avoid charging it twice. If a task runs `dual-model-dev`, exclude cross-model wait/review time from `kitOverheadMinutes` (count attention-kit overhead only) and keep L-task difficulty matched across cohorts.

```sh
node /Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit/src/cli.ts metric log --cwd "$(pwd)" --stdin --json <<'JSON'
{"taskId":"orbit-hints-07","cohort":"treatment","size":"S","humanMinutes":12,"kitOverheadMinutes":1,"unplannedInterrupts":1,"contextRecoverySec":35,"reworkCount":0,"escapedDefects":0,"defectWindowHours":48}
JSON
```

Use the same 48h defect window after review for every task. Re-log the full event with the same ID to update `escapedDefects`. Latest `recordedAt` per `taskId` wins.
Wait for the final window to close. The CLI checks declared hours only. Run `metric summary --json` and report counts, medians, overhead, net minutes saved and quality.
Fewer than five tasks in either cohort yields `insufficient_sample`. Require complete data, matched cohorts, no increase in rework or escaped defects and `verdict: "net_savings"` to recommend keeping the kit.

## Kill switch

Stop using the protocol if the pilot fails. With explicit rollback approval, remove only:

1. `~/.agents/skills/attention-kit` and `~/.agents/skills/session-rsi` (symlinks)
2. `/Users/jianfeng.zhang/Documents/Zhangyichi/orca-attention-kit` (standalone repo)
3. Optional local pilot state directory (`$ATTENTION_HOME` or `~/.local/state/orca-attention`)
