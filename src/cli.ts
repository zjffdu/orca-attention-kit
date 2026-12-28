#!/usr/bin/env node
import { attention } from './attention.ts';

const usage = `orca-attention <status|trace|audit|render|verify|handoff|card|inbox|metric> ... [--cwd <dir>] [--json]

Commands:
  status [--repo <name>] [--all] [--wip-limit <n>] [--cwd <dir>] [--no-orca] [--json]
  trace [--task <id>] [--repo <name>] [--worktree-key <hex16>]
  audit [--task <id>] [--repo <name>] [--worktree-key <hex16>]
  render [--task <id>] [--repo <name>] [--worktree-key <hex16>] [--all] [--wip-limit <n>]
         [--out <path>] [--title <text>] [--cwd <dir>] [--no-orca] [--json]
  verify run [--cwd <dir>] [--timeout-ms <ms>] [--label <text>] [--no-orca] [--json] -- <cmd> [args...]
  handoff set|show [--stdin] [--task <id>] [--mode delivery|exploration] [--goal <text>] ...
  card update|show [--stdin] [--task <id>] [--status <state>] [--how-to-verify <text>] [--e2e-report <path>|--review-run <dir>|--command-receipt <id>] ...
    Rebind at most one receipt per update. A command must pass and match the Git workspace.
    Reviews require an intact hash and PASS, PASSED, APPROVE, APPROVED, ACCEPT, ACCEPTED or READY.
    Audit codes include FAILED_COMMAND_RECEIPT, STALE_COMMAND_RECEIPT and FAILED_REVIEW_VERDICT.
    Closing with --status done also reports rsiSuggested and rsiReasons when friction occurred.
  inbox add|list|show|decide ...
  metric log|summary ...`;

try {
  const argv = process.argv.slice(2);
  if (argv[0] === '--') argv.shift();
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log(usage);
  } else {
    const result = attention(argv);
    if (argv[0] === 'render' && result.startsWith('<!DOCTYPE html>')) process.stdout.write(result);
    else console.log(result);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
