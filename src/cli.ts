#!/usr/bin/env node
import { attention } from './attention.ts';

const usage = `orca-attention <status|handoff|card|inbox|metric> ... [--cwd <dir>] [--json]

Commands:
  status [--repo <name>] [--all] [--wip-limit <n>] [--cwd <dir>] [--no-orca] [--json]
  handoff set|show [--stdin] [--task <id>] [--mode delivery|exploration] [--goal <text>] ...
  card update|show [--stdin] [--task <id>] [--status <state>] [--e2e-report <path>|--review-run <dir>] ...
  inbox add|list|show|decide ...
  metric log|summary ...`;

try {
  const argv = process.argv.slice(2);
  if (argv[0] === '--') argv.shift();
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') {
    console.log(usage);
  } else {
    console.log(attention(argv));
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
