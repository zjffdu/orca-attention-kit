# Working on orca-attention-kit

This standalone pilot pairs an Orca Chat workflow with a local TypeScript CLI.
See [DESIGN.md](DESIGN.md) for the first principles, invariants and known pilot limits.
Keep the CLI free of runtime dependencies. Node runs the ESM source directly,
so use explicit `.ts` imports and type-only imports for types.

## Where to make changes

- [SKILL.md](skills/attention-kit/SKILL.md) defines the chat workflow, interruption rules, approvals and relay. Keep decisions in Chat. Only relay via `orca agent send` when the user explicitly asks.
- [src/cli.ts](src/cli.ts) handles help, output and exit status. [src/attention.ts](src/attention.ts) parses flags and stdin, dispatches commands and formats results.
- [src/attention-store.ts](src/attention-store.ts) validates and persists records. [src/attention-facts.ts](src/attention-facts.ts) collects workspace identity, Git state, Orca context and disk receipts.
- [src/attention-observability.ts](src/attention-observability.ts) builds traces and audits. [src/attention-render.ts](src/attention-render.ts) produces private, self-contained HTML snapshots.

When changing a command or its JSON contract, update the affected help text,
skill instructions, [README examples](README.md) and [tests](src/attention.test.ts) together.

## State and evidence

- Scope handoffs and cards by `(worktreeKey, taskId)`. Preserve per-task locking, atomic writes, card ownership and separate revision checks for each record. Terminal decisions are immutable.
- Keep `verify run` execution outside locks, and run `card update` receipt loading, `worktreeKey` checks and `workspaceState` fingerprinting inside the per-task lock before committing.
- Keep workspace inspection strictly read-only (`GIT_OPTIONAL_LOCKS=0`, `--no-textconv` on deep diffs) and use explicit `isGit` detection rather than `branch !== 'non-git'`. Keep ordinary unbound `card update` on lightweight `snapshot()` without imposing the 32 MiB diff cap.
- Store command receipts privately under `$ATTENTION_HOME/receipts/` (`0700`/`0600`, atomic temp + `fsyncSync` + exclusive `linkSync`), open receipt and untracked files with `O_NOFOLLOW | O_NONBLOCK` + `fstatSync`, and validate `receiptSha256` and derived bindings on card reread.
- Never persist raw command arguments or stdout/stderr into `$ATTENTION_HOME` or HTML; hash streams with incremental raw `Buffer` framing, keep `events.jsonl` a free-text-free closed union, and reap detached command process groups on timeout, output overflow, signals and parent-PID loss.
- A failed append to `events.jsonl` can leave the primary write committed. Surface `integrity: "incomplete"` and warnings (including dropped appends on healthy observed streams in `status`). Re-read the record before retrying.
- Keep agent claims, live Git observations and disk receipts distinct. A verified receipt can contain a failing verdict. A draft in Trace Studio grants no approval.
- Keep pilot data and generated HTML outside Git. Use synthetic fixtures and never put credentials or personal data in test records.

## Local checks

Use Node.js 22.18+ and pnpm 11.3.0. Run `pnpm install --frozen-lockfile` on a fresh checkout.
Add regression cases to `src/attention.test.ts` using its temporary store and `run` or `read` helpers.

```sh
pnpm typecheck
pnpm test
```

Even `status` creates store directories. For a manual smoke test, isolate the
store and skip Orca discovery. Expect complete integrity and no warnings.

```sh
(
  state=$(mktemp -d) || exit 1
  ATTENTION_HOME="$state" node src/cli.ts status --no-orca --json
)
```
