import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs, { readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';

const sha = (data: Buffer | string) => createHash('sha256').update(data).digest('hex');
export const pathKey = (path: string) => sha(path).slice(0, 16);

function gitRun(cwd: string, args: string[], maxBuffer: number) {
  const result = spawnSync('git', args, {
    cwd, shell: false, timeout: 3000, maxBuffer,
    env: { ...process.env, GIT_DIR: undefined, GIT_WORK_TREE: undefined, GIT_INDEX_FILE: undefined, GIT_OPTIONAL_LOCKS: '0' },
  });
  return result;
}

function git(cwd: string, ...args: string[]) {
  const result = gitRun(cwd, args, 8 * 1024 * 1024);
  if (result.error) throw new Error('Git fact collection failed: ' + result.error.message);
  return result.status === 0 ? result.stdout.toString().trimEnd() : null;
}

export function workspace(targetDir: string) {
  const target = realpathSync(targetDir);
  if (!statSync(target).isDirectory()) throw new Error('Expected a directory for --cwd');
  const top = git(target, 'rev-parse', '--show-toplevel');
  const worktreePath = top ? realpathSync(top) : target;
  const common = top && git(target, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  const repoName = basename(common && basename(common) === '.git' ? dirname(common) : worktreePath) || '/';
  const branch = top ? git(target, 'symbolic-ref', '--short', '-q', 'HEAD') || 'detached' : 'non-git';
  return { worktreePath, worktreeKey: pathKey(worktreePath), repoName, branch, isGit: !!top,
    orcaSessionId: process.env.ORCA_AGENT_SESSION_ID?.trim() || null };
}

export type Workspace = ReturnType<typeof workspace>;

export type PersistedWorkspace = Omit<Workspace, 'isGit'>;
export function persistedWorkspace({ isGit: _isGit, ...space }: Workspace): PersistedWorkspace {
  return space;
}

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
  skipOrca: boolean, e2e?: string, review?: string, command?: CommandReceipt) {
  const { worktreePath, branch, repoName } = space;
  const orcaWorktreeKey = orcaKey(cwd, skipOrca);
  const deep = command && workspaceState(worktreePath, space.isGit);
  const { headSha, dirtyFiles } = deep ?? snapshot(worktreePath, space.isGit);
  return { capturedAt: new Date().toISOString(), worktreePath, repoName, branch, headSha, dirtyFiles,
    diffShortstat: headSha ? git(worktreePath, 'diff', '--no-ext-diff', '--no-textconv', '--shortstat', 'HEAD', '--')?.trim() || null : null,
    verification: command && deep ? bindCommand(command, space.isGit, deep) : receipt(cwd, e2e, review),
    openDecisionIds, orcaWorktreeKey };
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

export function isPassingReviewVerdict(verdict: string | null) {
  return verdict !== null && ['PASS', 'PASSED', 'APPROVE', 'APPROVED', 'ACCEPT', 'ACCEPTED', 'READY']
    .includes(verdict.trim().toUpperCase());
}

const maxBytes = 16 * 1024 * 1024;
function frame(hash: ReturnType<typeof createHash>, bytes: Buffer | string) {
  hash.update(String(Buffer.byteLength(bytes)) + ':').update(bytes);
}

export function workspaceState(path: string, isGit: boolean) {
  const headSha = isGit ? git(path, 'rev-parse', '--verify', 'HEAD') : null;
  let dirtyFiles = 0;
  const unsupported = (unsupportedReason: string) =>
    ({ headSha, dirtyFiles, workspaceSha256: null, fingerprintComplete: false, unsupportedReason });
  if (!isGit) return unsupported('non_git');
  function gitBuffer(...args: string[]) {
    const result = gitRun(path, args, 2 * maxBytes);
    if (result.error) throw result.error;
    if (result.status !== 0) throw new Error('Cannot fingerprint Git workspace');
    return result.stdout;
  }
  const raw = gitBuffer('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
  const entries = raw.toString().split('\0').filter(Boolean);
  dirtyFiles = entries.length;
  if (!Buffer.from(raw.toString()).equals(raw)) return unsupported('invalid_path');
  if (gitBuffer('ls-files', '--stage', '-z').toString().split('\0').some(s => s.startsWith('160000 '))) {
    return unsupported('submodule');
  }
  if (gitBuffer('ls-files', '-v', '-z').toString().split('\0').some(s => /^[Sa-z] /.test(s))) {
    return unsupported('hidden_index_flag');
  }
  // Git omits sockets and FIFOs from porcelain, even with --untracked-files=all.
  const ignored = new Set(gitBuffer('ls-files', '--others', '--ignored', '--directory', '--exclude-standard', '-z')
    .toString().split('\0'));
  const directories = [''];
  for (const dir of directories) {
    for (const entry of fs.readdirSync(join(path, dir), { withFileTypes: true })) {
      const relative = join(dir, entry.name);
      if (relative === '.git' || ignored.has(relative + '/') || ignored.has(relative)) continue;
      if (entry.name === '.git') return unsupported('nested_repo');
      if (entry.isDirectory()) directories.push(relative);
      else if (!entry.isFile() && !entry.isSymbolicLink()) return unsupported('special_file');
    }
  }
  const hash = createHash('sha256');
  frame(hash, headSha ?? 'UNBORN');
  frame(hash, raw);
  const diff = ['diff', '--binary', '--no-ext-diff', '--no-textconv'];
  try {
    frame(hash, gitBuffer(...diff, '--cached', ...(headSha ? ['HEAD'] : []), '--'));
    frame(hash, gitBuffer(...diff, '--'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOBUFS') return unsupported('diff_too_large');
    throw error;
  }
  const buffer = Buffer.allocUnsafe(64 * 1024);
  for (const item of entries.filter(e => e.startsWith('?? ')).sort()) {
    const name = item.slice(3);
    if (name.endsWith('/')) return unsupported('nested_repo');
    const full = join(path, name);
    const stat = fs.lstatSync(full);
    frame(hash, name);
    if (stat.isSymbolicLink()) {
      frame(hash, 'symlink');
      frame(hash, fs.readlinkSync(full, 'buffer'));
      continue;
    }
    if (!stat.isFile()) return unsupported('special_file');
    const fd = fs.openSync(full, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    try {
      const file = fs.fstatSync(fd);
      if (!file.isFile()) return unsupported('special_file');
      if (file.size > maxBytes) return unsupported('file_too_large');
      frame(hash, 'file');
      frame(hash, (file.mode & 0o777).toString(8));
      hash.update(file.size + ':');
      let total = 0, n;
      while ((n = fs.readSync(fd, buffer))) {
        total += n;
        if (total > file.size) return unsupported('changed_during_read');
        hash.update(buffer.subarray(0, n));
      }
      if (total !== file.size) return unsupported('changed_during_read');
    } finally { fs.closeSync(fd); }
  }
  return { headSha, dirtyFiles, workspaceSha256: hash.digest('hex'), fingerprintComplete: true, unsupportedReason: null };
}

// The CLI stays synchronous while this process drains both streams and owns the child group.
const supervisor = String.raw`
const { argv, cwd, timeoutMs, maxBytes, parentPid } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const child = require('node:child_process').spawn(argv[0], argv.slice(1),
  { cwd, shell: false, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
let timedOut = false, overflowed = false, spawnErrorCode = null, total = 0;
function stop() {
  if (child.pid) {
    try {
      if (process.platform === 'win32') child.kill('SIGKILL');
      else process.kill(-child.pid, 'SIGKILL');
    } catch (err) { if (err.code !== 'ESRCH') throw err; }
  }
  child.stdout.destroy();
  child.stderr.destroy();
}
function clear() {
  clearTimeout(deadline);
  clearInterval(watch);
}
function cancel(code) {
  clear();
  stop();
  process.exit(code);
}
process.on('SIGINT', () => cancel(130));
process.on('SIGTERM', () => cancel(143));
const watch = setInterval(() => {
  if (process.ppid !== parentPid) cancel(143);
  try { process.kill(parentPid, 0); } catch (err) { if (err.code === 'ESRCH') cancel(143); }
}, 100);
const deadline = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
function capture(stream) {
  const chunks = [];
  stream.on('data', chunk => {
    total += chunk.length;
    if (total > maxBytes) { overflowed = true; stop(); return; }
    chunks.push(chunk);
  });
  return chunks;
}
const out = capture(child.stdout), err = capture(child.stderr);
child.on('error', error => { spawnErrorCode = error.code || 'SPAWN_ERROR'; clear(); });
child.on('close', (exitCode, signal) => {
  clear();
  const hash = require('node:crypto').createHash('sha256');
  function digest(prefix, chunks) {
    const size = chunks.reduce((n, c) => n + c.length, 0);
    hash.update(prefix + size + '\n');
    for (const chunk of chunks) hash.update(chunk);
    return size;
  }
  const stdoutBytes = digest('stdout:', out), stderrBytes = digest('\nstderr:', err);
  process.stdout.write(JSON.stringify({ exitCode, signal, timedOut, overflowed, spawnErrorCode,
    stdoutBytes, stderrBytes, outputSha256: hash.digest('hex') }));
});`;

type CommandResult = {
  exitCode: number | null; signal: string | null; timedOut: boolean; overflowed: boolean; spawnErrorCode: string | null;
  stdoutBytes: number; stderrBytes: number; outputSha256: string;
};
export function runVerifiedCommand(cwd: string, space: Workspace, argv: string[], timeoutMs: number, label?: string) {
  if (!argv[0]) throw new Error('Expected a command after --');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 3_600_000) throw new Error('Invalid timeout-ms');
  const execCwd = realpathSync(cwd);
  const executable = basename(argv[0]).replace(/[\x00-\x1f\x7f]/g, '?').slice(0, 80).trim() || '?';
  const argCount = argv.length - 1;
  const argsHash = createHash('sha256');
  for (const arg of argv) frame(argsHash, arg);
  const summary = label ? label + ' (' + executable + ', ' + argCount + ' args)' :
    executable + (argCount ? ' (' + argCount + ' args)' : '');
  const { worktreePath, worktreeKey, repoName, branch, isGit } = space;
  const before = workspaceState(worktreePath, isGit);
  const startedAt = new Date().toISOString(), start = performance.now();
  const result = spawnSync(process.execPath, ['-e', supervisor], { encoding: 'utf8', maxBuffer: 1024 * 1024,
    input: JSON.stringify({ argv, cwd: execCwd, timeoutMs, maxBytes, parentPid: process.pid }) });
  const durationMs = Math.round(performance.now() - start), finishedAt = new Date().toISOString();
  if (result.error || result.signal || result.status !== 0) throw new Error('Command supervisor failed');
  let response: CommandResult;
  try { response = JSON.parse(result.stdout); } catch { throw new Error('Invalid supervisor response'); }
  const { spawnErrorCode, overflowed, exitCode, signal, timedOut, stdoutBytes, stderrBytes, outputSha256 } = response;
  if (spawnErrorCode) throw new Error('Command execution failed (' + spawnErrorCode + '): ' + executable);
  if (overflowed) throw new Error('Command output exceeded 16 MiB limit');
  if (overflowed !== false || spawnErrorCode !== null) throw new Error('Invalid supervisor response');
  const after = workspaceState(worktreePath, isGit);
  const fingerprintComplete = before.fingerprintComplete && after.fingerprintComplete;
  return { schemaVersion: 1 as const, kind: 'command_receipt' as const, worktreePath, worktreeKey, repoName,
    branch, cwd: execCwd, executable, argCount, commandSha256: argsHash.digest('hex'), commandSummary: summary.slice(0, 160).trim(),
    startedAt, finishedAt, durationMs, exitCode, signal, timedOut, passed: !timedOut && signal === null && exitCode === 0,
    stdoutBytes, stderrBytes, outputSha256, isGit, headSha: before.headSha, dirtyFiles: before.dirtyFiles,
    workspaceSha256: fingerprintComplete ? before.workspaceSha256 : null, fingerprintComplete,
    mutatedDuringRun: fingerprintComplete && before.workspaceSha256 !== after.workspaceSha256 };
}
export type CommandReceipt = ReturnType<typeof runVerifiedCommand> & { id: string; receiptSha256: string };

type Captured = { headSha: string | null; dirtyFiles: number; workspaceSha256: string | null };
export function commandBinding(r: CommandReceipt, isGit: boolean, state: Captured) {
  if (!isGit && !r.isGit) return { bindingStatus: 'non_git', staleReason: 'none' } as const;
  const reason = isGit !== r.isGit || !r.fingerprintComplete || !state.workspaceSha256 ? 'fingerprint_unsupported' :
    r.mutatedDuringRun ? 'mutated_during_run' : r.headSha !== state.headSha ? 'head_changed' :
      r.dirtyFiles !== state.dirtyFiles || r.workspaceSha256 !== state.workspaceSha256 ? 'workspace_changed' : 'none';
  return { bindingStatus: reason === 'none' ? 'matched' : 'stale', staleReason: reason } as const;
}
function bindCommand(r: CommandReceipt, isGit: boolean, state: Captured) {
  const { id, branch, worktreePath: _path, worktreeKey: _key, repoName: _repo, schemaVersion: _version, ...fields } = r;
  return { ...fields, receiptId: id, receiptBranch: branch, status: 'verified_receipt' as const,
    capturedIsGit: isGit, capturedWorkspaceSha256: state.workspaceSha256, ...commandBinding(r, isGit, state) };
}

export function receiptText(v: Extract<Facts['verification'], { kind: 'command_receipt' | 'course_reviewer' }>) {
  if (v.kind === 'course_reviewer') return 'Review · ' + v.status + (v.verdictHashVerified ?
    (isPassingReviewVerdict(v.verdict) ? ' · passed · ' : ' · failed · ') + v.verdict : '');
  return ['Command', v.receiptId, v.commandSummary, v.passed ? 'passed' : 'failed',
    'exit=' + v.exitCode, 'signal=' + v.signal, 'timedOut=' + v.timedOut, v.bindingStatus,
    ...(v.staleReason === 'none' ? [] : [v.staleReason])].join(' · ');
}
