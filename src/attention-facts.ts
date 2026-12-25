import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const pathKey = (path: string) => sha(path).slice(0, 16);

function git(cwd: string, ...args: string[]) {
  const result = spawnSync('git', args, {
    cwd, shell: false, timeout: 3000, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024,
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_OPTIONAL_LOCKS: '0' },
  });
  if (result.error) throw new Error('Git fact collection failed: ' + result.error.message);
  return result.status === 0 ? result.stdout.trimEnd() : null;
}

export function workspace(targetDir: string) {
  const target = realpathSync(targetDir);
  if (!statSync(target).isDirectory()) throw new Error('Expected a directory for --cwd');
  const top = git(target, 'rev-parse', '--show-toplevel');
  const worktreePath = top ? realpathSync(top) : target;
  const common = top && git(target, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const repoName = basename(common && basename(common) === '.git' ? dirname(common) : worktreePath) || '/';
  const branch = top ? git(target, 'symbolic-ref', '--short', '-q', 'HEAD') || 'detached' : 'non-git';
  return { worktreePath, worktreeKey: pathKey(worktreePath), repoName, branch,
    orcaSessionId: process.env.ORCA_AGENT_SESSION_ID?.trim() || null };
}

export type Workspace = ReturnType<typeof workspace>;

function snapshot(path: string, isGit: boolean) {
  if (!isGit) return { headSha: null, dirtyFiles: 0 };
  const headSha = git(path, 'rev-parse', '--verify', 'HEAD');
  const status = git(path, 'status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
  if (status === null) throw new Error('Unable to read git status');
  return { headSha, dirtyFiles: status.split('\0').filter(Boolean).length };
}

function orcaKey(cwd: string, skip: boolean): string | null {
  if (skip || process.env.ATTENTION_NO_ORCA === '1') return null;
  try {
    const result = spawnSync(process.env.ORCA_CLI_COMMAND || 'orca', ['worktree', 'current', '--json'],
      { cwd, shell: false, timeout: 1500, encoding: 'utf8' });
    const key = result.status === 0 && JSON.parse(result.stdout).result?.worktree?.identity?.key;
    return typeof key === 'string' && key ? key : null;
  } catch { return null; }
}

function receipt(cwd: string, e2e?: string, review?: string) {
  if (e2e && review) throw new Error('Bind only one receipt');
  if (e2e) {
    const path = resolve(cwd, e2e);
    const { appId, artifactHash, generatedAt, passedAllHardGates } = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof appId !== 'string' || !appId.trim() || typeof artifactHash !== 'string' ||
        !/^[a-f0-9]{64}$/.test(artifactHash) || typeof generatedAt !== 'string' ||
        !Number.isFinite(Date.parse(generatedAt)) || typeof passedAllHardGates !== 'boolean') {
      throw new Error('Invalid E2E report');
    }
    return { kind: 'e2e_report', path, appId, artifactHash, generatedAt, passedAllHardGates,
      bindingNote: 'artifact_hash_only_no_git_sha' } as const;
  }
  if (review) {
    const runDir = resolve(cwd, review);
    const manifest = JSON.parse(readFileSync(join(runDir, 'manifest.json'), 'utf8'));
    const raw = readFileSync(join(runDir, 'verdict.json'));
    const { runId, mode } = manifest;
    const verdictHashVerified = sha(raw) === manifest.artifactHashes?.['verdict.json'];
    const verdict = verdictHashVerified ? JSON.parse(raw.toString('utf8')).verdict : null;
    if (typeof runId !== 'string' || !runId || typeof mode !== 'string' || !mode ||
        (verdictHashVerified && (typeof verdict !== 'string' || !verdict))) throw new Error('Invalid review receipt');
    return { kind: 'course_reviewer', runDir, runId, mode, verdict, verdictHashVerified,
      generatedAt: typeof manifest.generatedAt === 'string' ? manifest.generatedAt : null,
      status: verdictHashVerified ? 'verified_receipt' : 'integrity_mismatch' } as const;
  }
  return { kind: 'none', status: 'unknown' } as const;
}

export function collectFacts(cwd: string, space: Workspace, openDecisionIds: string[],
  skipOrca: boolean, e2e?: string, review?: string) {
  const { worktreePath, branch, repoName } = space;
  const state = snapshot(worktreePath, branch !== 'non-git');
  return { capturedAt: new Date().toISOString(), worktreePath, repoName, branch, ...state,
    diffShortstat: state.headSha ? git(worktreePath, 'diff', '--no-ext-diff', '--shortstat', 'HEAD', '--')?.trim() || null : null,
    verification: receipt(cwd, e2e, review), openDecisionIds, orcaWorktreeKey: orcaKey(cwd, skipOrca) };
}
export type Facts = ReturnType<typeof collectFacts>;

export function liveSnapshot(path: string) {
  if (!statSync(path, { throwIfNoEntry: false })?.isDirectory()) return null;
  const top = git(path, 'rev-parse', '--show-toplevel');
  const isGit = !!top && realpathSync(top) === path;
  return { ...snapshot(path, isGit), isGit };
}

export function liveGit(facts: Facts, current: ReturnType<typeof liveSnapshot>) {
  const drift = !current ? 'path_missing' : !current.isGit ? 'non_git' :
    facts.headSha !== current.headSha ? 'stale_head' :
    current.dirtyFiles || facts.dirtyFiles ? 'stale_dirty' : 'clean_match';
  return { headSha: current?.headSha ?? null, dirtyFiles: current?.dirtyFiles ?? 0, drift };
}
