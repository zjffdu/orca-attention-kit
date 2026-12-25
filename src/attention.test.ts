import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attention } from './attention.ts';
import { taskKey, withLock } from './attention-store.ts';

const cli = join(import.meta.dirname, 'cli.ts');
let root: string, cwd: string, home: string;
function run(command: string, input?: object) {
  return attention([...command.split(' '), '--cwd', cwd, ...(input ? ['--stdin'] : [])], JSON.stringify(input));
}
const read = (command: string, input?: object) => JSON.parse(run(command + ' --json', input));
function git(...args: string[]) {
  const result = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
    '-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
const request = {
  severity: 'P1_batch', title: 'Scope', question: 'Which?', options: ['small', 'large'],
  recommendedOption: 'small', rationale: 'Less risk', impactScope: 'Pilot',
};
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), 'attention-')));
  cwd = join(root, 'external');
  home = join(root, 'state');
  fs.mkdirSync(cwd);
  vi.stubEnv('ATTENTION_HOME', home);
  vi.stubEnv('ATTENTION_WIP_LIMIT', '3');
  vi.stubEnv('ATTENTION_NO_ORCA', '1');
  vi.stubEnv('ORCA_AGENT_SESSION_ID', ' session-one ');
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('attention store', () => {
  it('checks IDs, writes privately and atomically, isolates tasks and detects stale revisions', () => {
    const first = read('handoff set --goal test --expected-revision 0');
    expect(first).toMatchObject({ revision: 1, taskId: 'main', orcaSessionId: 'session-one' });
    expect(first.worktreeKey).toMatch(/^[a-f0-9]{16}$/);
    const dir = join(home, 'handoffs');
    expect(fs.statSync(dir).mode & 0o777).toBe(0o700);
    expect(read('handoff set --task two --goal second').revision).toBe(1);
    expect(read('handoff set --goal next --expected-revision 1').revision).toBe(2);
    expect(() => read('handoff set --goal stale --expected-revision 1')).toThrow('REVISION_CONFLICT');
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => { throw new Error('fault'); });
    expect(() => read('handoff set --goal oops')).toThrow('fault');
    expect(read('handoff show').goal).toBe('next');
    expect(fs.readdirSync(dir)).toHaveLength(2);
    for (const bad of ['../a', 'A', 'a/b', 'a'.repeat(65), '.', 'a\n']) {
      expect(() => read('handoff set', { taskId: bad, goal: 'bad' })).toThrow();
    }
    expect(() => read('inbox show ../bad')).toThrow();
    expect(() => read('inbox add --supersedes-id ../bad', request)).toThrow();
    expect(() => taskKey({ worktreeKey: '../worktree', taskId: 'main' })).toThrow();
    expect(() => read('handoff set', { taskId: null, goal: 'bad' })).toThrow();
  });

  it('uses the XDG fallback, rejects symlinks in store folders and guards card ownership', () => {
    vi.stubEnv('ATTENTION_HOME', undefined);
    vi.stubEnv('XDG_STATE_HOME', root);
    const state = join(root, 'orca-attention');
    read('handoff set --goal owner');
    expect(fs.statSync(state).mode & 0o777).toBe(0o700);
    vi.stubEnv('ORCA_AGENT_SESSION_ID', 'worker');
    expect(() => read('card update --goal worker')).toThrow('CARD_OWNER_CONFLICT');
    read('card update --task other --goal worker');
    vi.stubEnv('ORCA_AGENT_SESSION_ID', 'session-one');
    expect(() => read('card update --task other --goal owner')).toThrow('CARD_OWNER_CONFLICT');
    fs.renameSync(join(state, 'cards'), join(state, 'original'));
    fs.symlinkSync(cwd, join(state, 'cards'), 'dir');
    expect(() => read('card update')).toThrow('Unsafe attention directory');
  });

  it('refuses a live or foreign PID even with ancient mtime and reaps only local ESRCH', () => {
    read('status');
    const path = join(home, '.locks', 'test.lock');
    for (const [host, pid] of [[hostname(), process.pid], ['foreign', 2147483647]] as const) {
      fs.writeFileSync(path, JSON.stringify({ host, pid, createdAt: '2000-01-01' }));
      fs.utimesSync(path, 1, 1);
      expect(() => withLock(home, 'test', () => 1, 20)).toThrow(new RegExp('LOCK_BUSY.*' + pid));
    }
    fs.writeFileSync(path, JSON.stringify({ host: hostname(), pid: 2147483647, createdAt: 'old' }));
    expect(withLock(home, 'test', () => 42)).toBe(42);
    expect(fs.existsSync(path)).toBe(false);
  });

  it('surfaces invalid JSON and record shapes, bad filenames and truncated metric tails', () => {
    read('status');
    for (const folder of ['cards', 'decisions', 'handoffs']) {
      fs.writeFileSync(join(home, folder, 'invalid.json'), '{');
    }
    fs.writeFileSync(join(home, 'decisions/dec-20261225-abcdef01.json'), '{}');
    fs.writeFileSync(join(home, 'metrics.jsonl'), '{}\n{"partial":');
    const status = read('status');
    expect(status.integrity).toBe('incomplete');
    expect(status.warnings.length).toBeGreaterThanOrEqual(4);
    expect(run('status').split('\n')[0]).toMatch(/INCOMPLETE/);
    expect(read('metric summary').integrity).toBe('incomplete');
    expect(run('metric summary').split('\n')[0]).toMatch(/INCOMPLETE/);
    expect(read('inbox list').integrity).toBe('incomplete');
  });
});

describe('recovery facts', () => {
  it('consults only worktree current from the target cwd and supports offline and unavailable Orca', () => {
    // Run the installed Node binary so OS approval of a new executable cannot consume the IPC timeout.
    fs.writeFileSync(join(cwd, 'worktree'), [
      'require("node:fs").appendFileSync("calls", process.cwd() + " worktree " + process.argv.slice(2).join(" ") + "\\n")',
      'console.log(JSON.stringify({result:{worktree:{identity:{key:"orca-key"}}}}))',
    ].join('\n'));
    vi.stubEnv('ATTENTION_NO_ORCA', '0');
    vi.stubEnv('ORCA_CLI_COMMAND', process.execPath);
    expect(read('card update --goal test').facts.orcaWorktreeKey).toBe('orca-key');
    expect(read('card update --no-orca').facts.orcaWorktreeKey).toBeNull();
    const decision = read('inbox add', request);
    read('inbox decide ' + decision.id, { choice: 'small' });
    expect(fs.readFileSync(join(cwd, 'calls'), 'utf8')).toBe(cwd + ' worktree current --json\n');
    vi.stubEnv('ORCA_CLI_COMMAND', join(root, 'unavailable'));
    expect(read('card update').facts.orcaWorktreeKey).toBeNull();
  });

  it('separates claims and bound receipts, validates lengths and rechecks verdict bytes', () => {
    const card = read('card update', { goal: 'Ship', claimedChecks: ['tests passed'] });
    expect(card.facts.verification).toEqual({ kind: 'none', status: 'unknown' });
    expect(card.narrative.claimedChecks).toEqual(['tests passed']);
    expect(card.facts).toMatchObject({ branch: 'non-git', headSha: null, dirtyFiles: 0, orcaWorktreeKey: null });
    expect(read('card show').liveGit.drift).toBe('non_git');
    expect(run('card show')).toContain('[Agent Summary]');
    expect(() => read('card update', { claimedChecks: ['x'.repeat(121)] })).toThrow();
    expect(() => read('card update', { facts: { verification: { verdict: 'pass' } } })).toThrow();
    const report = { appId: 'course', artifactHash: 'a'.repeat(64), generatedAt: new Date().toISOString(), passedAllHardGates: true };
    fs.writeFileSync(join(cwd, 'report.json'), JSON.stringify(report));
    const bound = read('card update --e2e-report report.json --expected-revision 1');
    expect(bound.facts.verification).toMatchObject({ ...report, bindingNote: 'artifact_hash_only_no_git_sha' });
    expect(bound.facts.verification.headSha).toBeUndefined();
    expect(() => read('card update --expected-revision 1')).toThrow('REVISION_CONFLICT');
    const raw = '{"verdict":"NEEDS REVISION"}\n';
    fs.writeFileSync(join(cwd, 'manifest.json'), JSON.stringify({
      runId: 'one', mode: 'spec', artifactHashes: { 'verdict.json': createHash('sha256').update(raw).digest('hex') },
    }));
    fs.writeFileSync(join(cwd, 'verdict.json'), raw);
    expect(read('card update --review-run .').facts.verification).toMatchObject({
      status: 'verified_receipt', verdict: 'NEEDS REVISION', verdictHashVerified: true,
    });
    fs.writeFileSync(join(cwd, 'verdict.json'), raw.trim());
    expect(read('card update --review-run .').facts.verification).toMatchObject({
      status: 'integrity_mismatch', verdictHashVerified: false,
    });
    expect(run('card show')).toContain('INCOMPLETE');
    expect(read('card update').facts.verification).toEqual({ kind: 'none', status: 'unknown' });
    expect(() => read('card update --review-run . --e2e-report report.json')).toThrow();
  });

  it('runs outside the factory, resolves subdirectories, refreshes drift and open decisions', () => {
    git('init', '-q');
    git('commit', '--allow-empty', '-qm', 'base');
    fs.mkdirSync(join(cwd, 'sub'));
    const result = spawnSync(process.execPath, [cli, 'card', 'update', '--stdin', '--json'], {
      cwd: join(cwd, 'sub'), input: JSON.stringify({ goal: 'Review', status: 'ready_for_review' }), encoding: 'utf8',
    });
    expect(result.stderr).toBe('');
    expect(JSON.parse(result.stdout).facts).toMatchObject({ worktreePath: cwd, headSha: git('rev-parse', 'HEAD') });
    expect(read('card show').liveGit.drift).toBe('clean_match');
    const decision = read('inbox add', request);
    expect(read('card show').liveOpenDecisionIds).toEqual([decision.id]);
    fs.writeFileSync(join(cwd, 'edit'), 'change');
    expect(run('card show')).toContain('[DIRTY_SINCE_CARD]');
    expect(run('status')).toContain('[DIRTY_SINCE_CARD]');
    expect(run('card update')).toContain('[DIRTY_AT_CAPTURE]');
    expect(run('card show')).not.toContain('[DIRTY_SINCE_CARD]');
    git('add', 'edit');
    git('commit', '-qm', 'changed');
    read('inbox decide ' + decision.id + ' --dismiss');
    expect(read('card show').liveOpenDecisionIds).toEqual([]);
    expect(run('card show')).toContain('[STALE_HEAD]');
    expect(read('status').cards[0].liveGit.drift).toBe('stale_head');
    fs.renameSync(cwd, join(root, 'moved'));
    cwd = root;
    expect(run('status')).toContain('[PATH_MISSING]');
  });
});

describe('decision inbox', () => {
  it('uses exclusive creation with collision retry, strict inputs and immutable outcomes', () => {
    for (const severity of ['P0_blocking', 'P1_batch']) {
      for (const bad of [{ options: ['small'] }, { recommendedOption: 'missing' }, { rationale: '' }, { question: '' }, { impactScope: '' }]) {
        expect(() => read('inbox add', { ...request, severity, ...bad })).toThrow();
      }
    }
    const original = fs.writeFileSync;
    let attempts = 0;
    vi.spyOn(fs, 'writeFileSync').mockImplementation((path, data, options) => {
      if (String(path).includes('/decisions/') && String(path).endsWith('.json')) {
        expect(options).toMatchObject({ flag: 'wx' });
        if (!attempts++) throw Object.assign(new Error('collision'), { code: 'EEXIST' });
      }
      original(path, data, options);
    });
    const { id } = read('inbox add', request);
    expect(attempts).toBe(2);
    expect(id).toMatch(/^dec-\d{8}-[a-f0-9]{8}$/);
    vi.stubEnv('ORCA_AGENT_SESSION_ID', 'session-two');
    const cmd = 'inbox decide ' + id;
    expect(() => read(cmd + ' --choice 0')).toThrow();
    const resolved = read(cmd + ' --choice 2 --promote skill');
    expect(resolved.resolution).toMatchObject({ chosenOption: 'large', promotionProposal: 'skill' });
    expect(resolved.resumeTarget).toMatchObject({ orcaSessionId: 'session-one', decisionId: id, worktreePath: cwd, taskId: 'main' });
    expect(() => read(cmd + ' --dismiss')).toThrow(/terminal/i);
    expect(() => read(cmd + ' --dismiss --force')).toThrow();
    const next = read('inbox add', { ...request, supersedesId: id });
    expect(read('inbox show ' + id).status).toBe('resolved');
    const replacement = read('inbox add', { ...request, supersedesId: next.id });
    expect(read('inbox show ' + next.id).status).toBe('superseded');
    expect(run('inbox decide ' + replacement.id + ' --dismiss')).toContain('session-two');
    expect(() => read('inbox decide ' + replacement.id + ' --choice small')).toThrow(/terminal/i);
  });

  it('counts each task once, promotes blockers and hides idle tasks and FYI', () => {
    read('handoff set --mode exploration --goal explore');
    read('card update --status ready_for_review');
    read('inbox add', request);
    read('inbox add', { severity: 'P2_fyi', title: 'FYI' });
    expect(read('status').budget.load).toBe(0.5);
    read('inbox add', { ...request, severity: 'P0_blocking' });
    expect(read('status').budget.load).toBe(1);
    read('card update --task deliver --goal ship --status ready_for_review');
    read('card update --task idle --goal paused --status paused');
    expect(read('status').cards).toHaveLength(2);
    expect(read('status').decisions).toHaveLength(2);
    expect(read('status --all').cards).toHaveLength(3);
    expect(read('status').budget.load).toBe(2);
    expect(read('handoff set --task new --goal next --wip-limit 2').budgetWarning).toContain('OVER_BUDGET');
    expect(read('status --repo other').budget.load).toBe(0);
  });

  it('parses repeated flags, renders a manual relay target and respects the configured budget', () => {
    vi.stubEnv('ORCA_AGENT_SESSION_ID', '');
    vi.stubEnv('ATTENTION_WIP_LIMIT', '1');
    const d = read('inbox add --severity P0_blocking --title Scope --question Which --option A --option B --recommend A --impact Pilot --rationale Cost');
    expect(d.options).toEqual(['A', 'B']);
    expect(run('handoff set --goal work --done test --done build')).toContain('OVER_BUDGET');
    expect(read('handoff show').doneWhen).toEqual(['test', 'build']);
    const reply = read('inbox decide ' + d.id + ' --choice B --note agreed');
    expect(reply.resumeTarget).toMatchObject({ orcaSessionId: null, branch: 'non-git', repoName: 'external' });
    expect(reply.resumeTarget.suggestedMessage).toContain('B');
    expect(read('inbox list --all').decisions).toHaveLength(1);
    expect(read('status').budget.load).toBe(0);
  });

  it('serializes competing CAS writers in independent processes', async () => {
    read('handoff set --goal base');
    const write = (goal: string) => new Promise<string>((resolve, reject) => {
      const p = spawn(process.execPath, [cli, 'handoff', 'set', '--goal', goal, '--expected-revision', '1'], { cwd });
      let error = '';
      p.stderr.on('data', chunk => { error += chunk; });
      p.on('error', reject);
      p.on('close', code => resolve(code ? error.trim() : 'ok'));
    });
    expect((await Promise.all([write('one'), write('two')])).sort()).toEqual([expect.stringContaining('REVISION_CONFLICT'), 'ok']);
    expect(read('handoff show').revision).toBe(2);
  });
});

it('uses latest task events, per-task overhead, sample limits and quality gates', () => {
  const log = (taskId: string, cohort: string, humanMinutes: number, kitOverheadMinutes: number, escapedDefects = 0) =>
    read('metric log', { taskId, cohort, size: 'M', humanMinutes, kitOverheadMinutes, escapedDefects });
  log('t0', 'treatment', 100, 3);
  expect(read('metric summary').verdict).toBe('insufficient_sample');
  for (let i = 0; i < 5; i++) {
    log('b' + i, 'baseline', 20, 0);
    log('t' + i, 'treatment', 10 + i, 5 - i);
  }
  expect(read('metric summary')).toMatchObject({
    baseline: { count: 5 }, treatment: { count: 5, medians: { humanMinutes: 12, kitOverheadMinutes: 3 } },
    netHumanMinutesSaved: 5, qualityNonRegression: true, verdict: 'net_savings',
  });
  read('metric log --task t0 --size L --cohort treatment --human-min 8 --overhead-min 1');
  expect(read('metric summary').verdict).toBe('unmatched_sample');
  read('metric log --task t0 --size M --cohort treatment --human-min 8 --defect-window-hours 24');
  expect(read('metric summary').verdict).toBe('unmatched_sample');
  log('t0', 'treatment', 10, 5, 1);
  const file = join(home, 'metrics.jsonl');
  const older = { ...JSON.parse(fs.readFileSync(file, 'utf8').split('\n')[0]), recordedAt: '2020-01-01T00:00:00Z' };
  fs.appendFileSync(file, JSON.stringify(older) + '\n');
  expect(read('metric summary')).toMatchObject({ qualityNonRegression: false, verdict: 'quality_regression' });
});
