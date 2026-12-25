#!/usr/bin/env node
import { attention } from './attention.ts';

const usage = `orca-attention <status|trace|audit|render|handoff|card|inbox|metric> ... [--cwd <dir>] [--json]

Commands:
  status [--repo <name>] [--all] [--wip-limit <n>] [--cwd <dir>] [--no-orca] [--json]
  trace [--task <id>] [--repo <name>] [--worktree-key <hex16>]
  audit [--task <id>] [--repo <name>] [--worktree-key <hex16>]
  render [--task <id>] [--repo <name>] [--worktree-key <hex16>] [--all] [--wip-limit <n>]
         [--out <path>] [--title <text>] [--cwd <dir>] [--no-orca] [--json]
  handoff set|show [--stdin] [--task <id>] [--mode delivery|exploration] [--goal <text>] ...
  card update|show [--stdin] [--task <id>] [--status <state>] [--how-to-verify <text>] [--e2e-report <path>|--review-run <dir>] ...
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
