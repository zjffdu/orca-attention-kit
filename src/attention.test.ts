import { Script } from 'node:vm';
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

describe('pilot observability', () => {
  const stream = () => join(home, 'events.jsonl');
  const rows = () => fs.readFileSync(stream(), 'utf8').trimEnd().split('\n').map(line => JSON.parse(line));
  const replace = (items: object[]) => fs.writeFileSync(stream(), items.map(item => JSON.stringify(item) + '\n').join(''));
  const trace = () => read('trace --task main');
  const blocker = { ...request, severity: 'P0_blocking' };
  const finding = (code: string) => read('audit').findings.find((f: { code: string }) => f.code === code);
  const report = () => fs.writeFileSync(join(cwd, 'pass.json'), JSON.stringify({
    appId: 'demo', artifactHash: 'b'.repeat(64), generatedAt: new Date().toISOString(), passedAllHardGates: true,
  }));

  it('normalizes legacy cards, reconciles extras and enforces CLI > flat > nested with explicit resets', () => {
    read('handoff set --goal goal --done first --done second');
    const card = read('card update');
    const path = join(home, 'cards', taskKey(card) + '.json');
    const legacy = JSON.parse(fs.readFileSync(path, 'utf8'));
    delete legacy.narrative.howToVerify;
    delete legacy.narrative.criteriaChecks;
    fs.writeFileSync(path, JSON.stringify(legacy));
    expect(read('card show')).toMatchObject({ narrative: { howToVerify: '', criteriaChecks: [] }, unmatchedCount: 2 });
    const checks = [{ criterion: 'first', status: 'met', evidence: 'manual' }, { criterion: 'extra', status: 'partial' }];
    report();
    const next = read('card update --how-to-verify cli --e2e-report pass.json', {
      narrative: { howToVerify: 'nested', criteriaChecks: [] }, howToVerify: 'flat', criteriaChecks: checks,
      claimedChecks: ['test'], status: 'ready_for_review',
    });
    expect(next.narrative).toMatchObject({ howToVerify: 'cli', criteriaChecks: checks });
    expect(next.criteriaStatus).toEqual([{ ...checks[0], extra: false },
      { criterion: 'second', status: 'unchecked', extra: false }, { ...checks[1], extra: true }]);
    expect(rows().at(-1).data).toMatchObject({ handoffRevision: 1, criteriaUnmatchedCount: 1, hasHowToVerify: true });
    expect(read('status').cards[0].unmatchedCount).toBe(1);
    expect(run('card show')).toContain('[Criteria (self-reported)]');
    expect(run('card show')).toContain('[How to verify] cli');
    expect(read('card update')).toMatchObject({ narrative: { howToVerify: 'cli', criteriaChecks: checks, claimedChecks: [] },
      facts: { verification: { kind: 'none' } } });
    expect(read('card update', { narrative: { howToVerify: 'nested' }, howToVerify: 'flat' }).narrative.howToVerify).toBe('flat');
    expect(read('card update', { narrative: { criteriaChecks: [], howToVerify: '' } }).narrative)
      .toMatchObject({ criteriaChecks: [], howToVerify: '' });
    for (const bad of [null, {}, [checks[0], { ...checks[0], criterion: ' first ' }],
      [{ criterion: 'a', status: 'unchecked' }], [{ ...checks[0], evidence: 'x'.repeat(141) }],
      Array.from({ length: 6 }, (_, i) => ({ criterion: String(i), status: 'met' }))]) {
      expect(() => read('card update', { criteriaChecks: bad })).toThrow();
    }
    expect(() => read('card update', { howToVerify: 'x'.repeat(141) })).toThrow();
    expect(() => read('card update --criteria-checks test')).toThrow();
  });

  it('fsyncs redacted lines, scopes decisions to their owner and rejects extraneous event fields', () => {
    const flush = vi.spyOn(fs, 'fsyncSync');
    read('handoff set --goal private-goal');
    const d = read('inbox add', { ...request, title: 'private-title', options: ['private-option', 'b'], recommendedOption: 'b' });
    vi.stubEnv('ORCA_AGENT_SESSION_ID', 'other');
    const result = JSON.parse(attention(['inbox', 'decide', d.id, '--cwd', root, '--choice', '1', '--json']));
    expect(result.status).toBe('resolved');
    expect(flush.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(fs.statSync(stream()).mode & 0o777).toBe(0o600);
    expect(fs.readFileSync(stream(), 'utf8')).not.toMatch(/private-|chosenOption|verdict/);
    const items = rows();
    expect(items[2]).toMatchObject({ event: 'inbox.decide', worktreeKey: d.worktreeKey, repoName: d.repoName,
      taskId: d.taskId, orcaSessionId: 'session-one', data: { chosenIndex: 1 } });
    items[0].data.goal = 'private-goal';
    items[1].data.severity = 'bad';
    items[2].raw = true;
    replace(items);
    expect(read('status').warnings).toEqual([1, 2, 3].map(i => 'Invalid events.jsonl line ' + i));
  });

  it('commits despite a broken stream or flush failure and exposes partial or snapshot-only history', () => {
    read('handoff set --goal start');
    fs.appendFileSync(stream(), '{"private":');
    const card = read('card update --status paused');
    expect(card.integrity).toBe('incomplete');
    expect(read('card show').revision).toBe(1);
    expect(read('status').warnings).toEqual(['Truncated events.jsonl line 2']);
    expect(trace()).toMatchObject({ coverage: 'partial', spans: [] });
    replace([]);
    expect(trace()).toMatchObject({ coverage: 'snapshot_only', events: [], spans: [], totalDurationSec: 0 });
    vi.spyOn(fs, 'fsyncSync').mockImplementationOnce(() => { throw new Error('private'); });
    expect(read('card update').integrity).toBe('incomplete');
    expect(read('card show').revision).toBe(2);
    expect(trace().coverage).toBe('partial');
  });

  it('keeps committed revisions ordered across concurrent processes', async () => {
    const write = () => new Promise<void>((resolve, reject) => {
      const p = spawn(process.execPath, [cli, 'handoff', 'set', '--goal', 'work'], { cwd });
      p.on('error', reject);
      p.on('close', code => code ? reject(new Error('exit ' + code)) : resolve());
    });
    await Promise.all(Array.from({ length: 5 }, write));
    expect(rows().map(e => e.data.revision)).toEqual([1, 2, 3, 4, 5]);
    const items = rows();
    items[1].ts = '2000-01-01T00:00:00.000Z';
    replace(items);
    expect(trace()).toMatchObject({ coverage: 'complete', clockSkew: true });
    expect(trace().spans[0]).toMatchObject({ durationSec: 0, clockSkew: true });
    replace(items.filter(e => e.data.revision !== 3));
    expect(trace().coverage).toBe('partial');
  });

  it('tracks overlapping blockers, implicit closure and missing decision outcomes', () => {
    const a = read('inbox add', blocker);
    const b = read('inbox add', blocker);
    read('inbox add', { ...request, supersedesId: a.id });
    read('inbox decide ' + b.id + ' --dismiss');
    expect(rows()[2].data.supersededOpen).toBe(true);
    expect(trace().coverage).toBe('complete');
    expect(trace().spans.map((s: { kind: string }) => s.kind)).toEqual(['human_wait', 'human_wait', 'human_wait']);
    replace(rows().slice(0, -1));
    expect(trace().coverage).toBe('partial');
    expect(trace().coverageNotes.join(' ')).toContain(b.id);
  });

  it('avoids false closure and idle spans, guards equal times and retains verified closures', () => {
    read('card update --goal work');
    read('card update --status done');
    read('card update --status paused');
    read('card update --status in_progress');
    report();
    read('card update --status done --e2e-report pass.json');
    read('metric log --cohort treatment --human-min 2');
    replace(rows().map(e => ({ ...e, ts: '2026-01-01T00:00:00.000Z' })));
    const result = trace();
    expect(result.totalDurationSec).toBe(0);
    expect(result.spans.map((s: { kind: string }) => s.kind)).toEqual(['agent_work', 'verified_close']);
    expect(result.spans.every((s: { widthPct: number }) => s.widthPct === 0)).toBe(true);
    expect(result.metric.humanMinutes).toBe(2);
  });

  it('filters repo before cwd, separates same-name worktrees and refuses ambiguous legacy metric joins', () => {
    const first = read('handoff set --goal first');
    read('metric log --cohort baseline --human-min 1');
    const other = join(root, 'second');
    fs.mkdirSync(other);
    cwd = other;
    read('handoff set --goal second');
    read('metric log --cohort treatment --human-min 2');
    expect(read('metric summary').warnings).toContain('Ambiguous metric taskId across repos/worktrees: main');
    expect(read('trace --task main --repo external')).toMatchObject({ taskKey: taskKey(first), metric: { humanMinutes: 1 } });
    expect(trace().metric.humanMinutes).toBe(2);
    cwd = join(other, 'external');
    fs.mkdirSync(cwd);
    read('handoff set --goal third');
    const legacy = read('metric log --cohort treatment --human-min 3');
    const file = join(home, 'metrics.jsonl');
    const record = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').at(-1)!);
    delete record.worktreeKey;
    fs.writeFileSync(file, JSON.stringify(record) + '\n');
    cwd = root;
    expect(() => read('trace --task main --repo external')).toThrow(/ambiguous/i);
    const exact = read('trace --task main --worktree-key ' + legacy.worktreeKey);
    expect(exact.metric).toBeNull();
    expect(exact.warnings.join(' ')).toMatch(/ambiguous/i);
    expect(read('trace').tasks).toHaveLength(3);
    expect(() => read('trace --worktree-key bad')).toThrow();
  });

  it('distinguishes current from prior hits and resets rework tracking on each new review', () => {
    const h = read('handoff set --goal work --done test');
    read('card update --status ready_for_review', { criteriaChecks: [{ criterion: 'other', status: 'met' }] });
    for (const code of ['EMPTY_BOUNDARY', 'UNVERIFIED_DONE', 'UNCHECKED_DONE_WHEN', 'MISSING_VERIFY_HINT']) {
      expect(finding(code)).toMatchObject({ currentCount: 1, currentTasks: [taskKey(h)], historicalCount: 0 });
    }
    read('handoff set --boundary scope');
    report();
    read('card update --status ready_for_review --e2e-report pass.json --how-to-verify manual',
      { criteriaChecks: [{ criterion: 'test', status: 'unverified' }] });
    read('card update --status in_progress');
    expect(finding('REWORK_AFTER_UNVERIFIED')?.historicalCount ?? 0).toBe(0);
    read('card update --status ready_for_review');
    read('card update --status in_progress');
    expect(finding('REWORK_AFTER_UNVERIFIED').currentCount).toBe(1);
    read('card update --status ready_for_review --e2e-report pass.json');
    read('card update --status in_progress');
    for (const code of ['EMPTY_BOUNDARY', 'UNCHECKED_DONE_WHEN', 'MISSING_VERIFY_HINT', 'REWORK_AFTER_UNVERIFIED']) {
      expect(finding(code)).toMatchObject({ currentCount: 0, historicalCount: 1, historicalTasks: [taskKey(h)] });
    }
  });

  it('separates resolved waits from open ages and reports promotion and integrity issues', () => {
    const d = read('inbox add', blocker);
    read('inbox decide ' + d.id + ' --choice 1 --promote skill');
    const open = read('inbox add', blocker);
    for (const item of [d, open]) {
      const path = join(home, 'decisions', item.id + '.json');
      const record = JSON.parse(fs.readFileSync(path, 'utf8'));
      record.createdAt = new Date((record.resolution ? Date.parse(record.resolution.resolvedAt) : Date.now()) -
        (record.resolution ? 2 : 21) * 60000).toISOString();
      fs.writeFileSync(path, JSON.stringify(record));
    }
    fs.writeFileSync(join(cwd, 'manifest.json'), JSON.stringify({ runId: 'one', mode: 'spec', artifactHashes: {} }));
    fs.writeFileSync(join(cwd, 'verdict.json'), '{}');
    read('card update --goal work --review-run .');
    expect(finding('INTEGRITY_MISMATCH').severity).toBe('critical');
    expect(finding('PROMOTION_BACKLOG').currentCount).toBe(1);
    expect(finding('P0_WAIT_STATS')).toMatchObject({ severity: 'warn', resolvedCount: 1, resolvedMedianMinutes: 2, openCount: 1 });
    expect(finding('P0_WAIT_STATS').openMaxAgeMinutes).toBeGreaterThanOrEqual(21);
  });

  it('flags unmet required doneWhen checks and failed E2E hard gates separately across lifecycle and extras', () => {
    const h = read('handoff set --goal ship --boundary scope --done check-a --done check-b');
    report();
    const failReport = () => fs.writeFileSync(join(cwd, 'fail.json'), JSON.stringify({
      appId: 'demo', artifactHash: 'c'.repeat(64), generatedAt: new Date().toISOString(), passedAllHardGates: false,
    }));
    failReport();

    // Non-handback states may honestly record partial/unverified criteria and failing E2E diagnostics without acceptance alerts.
    for (const status of ['in_progress', 'blocked_on_decision', 'paused']) {
      read('card update --status ' + status + ' --e2e-report fail.json --how-to-verify run-check', {
        criteriaChecks: [{ criterion: 'check-a', status: 'partial' }, { criterion: 'check-b', status: 'unverified' }],
      });
      expect(trace().currentCodes).toEqual([]);
      expect(trace().historicalCodes).toEqual([]);
    }

    // Missing required criterion + extra met criterion -> UNCHECKED_DONE_WHEN only (no UNMET_DONE_WHEN, no verified_close).
    const missing = read('card update --status done --e2e-report pass.json --how-to-verify run-check', {
      criteriaChecks: [{ criterion: 'check-a', status: 'met' }, { criterion: 'extra-ok', status: 'met' }],
    });
    expect(missing).toMatchObject({ unmatchedCount: 1, unmetCount: 0 });
    expect(trace().currentCodes).toEqual(['UNCHECKED_DONE_WHEN']);
    expect(trace().spans.some((s: { kind: string }) => s.kind === 'verified_close')).toBe(false);

    // Matched required criterion marked unverified (with passing E2E and howToVerify) -> UNMET_DONE_WHEN only.
    const unverified = read('card update --status ready_for_review --e2e-report pass.json --how-to-verify run-check', {
      criteriaChecks: [{ criterion: 'check-a', status: 'met' }, { criterion: 'check-b', status: 'unverified' }],
    });
    expect(unverified).toMatchObject({ unmatchedCount: 0, unmetCount: 1 });
    expect(rows().at(-1).data).toMatchObject({ criteriaUnmatchedCount: 0, criteriaUnmetCount: 1 });
    expect(trace().currentCodes).toEqual(['UNMET_DONE_WHEN']);
    expect(finding('UNMET_DONE_WHEN')).toMatchObject({ currentCount: 1, currentTasks: [taskKey(h)], historicalCount: 0 });
    expect(finding('UNCHECKED_DONE_WHEN')).toMatchObject({ currentCount: 0, historicalCount: 1 });
    expect(finding('UNVERIFIED_DONE').currentCount).toBe(0);
    expect(finding('FAILED_E2E_GATES').currentCount).toBe(0);

    // Matched required criterion marked partial on done -> UNMET_DONE_WHEN and never verified_close.
    read('card update --status done --e2e-report pass.json --how-to-verify run-check', {
      criteriaChecks: [{ criterion: 'check-a', status: 'partial' }, { criterion: 'check-b', status: 'met' }],
    });
    expect(trace().currentCodes).toEqual(['UNMET_DONE_WHEN']);
    expect(trace().spans.some((s: { kind: string }) => s.kind === 'verified_close')).toBe(false);

    // Failed E2E hard gates with all required criteria met -> FAILED_E2E_GATES only; store stays complete (not integrity_mismatch).
    read('card update --status ready_for_review --e2e-report fail.json --how-to-verify run-check', {
      criteriaChecks: [{ criterion: 'check-a', status: 'met' }, { criterion: 'check-b', status: 'met' }],
    });
    expect(trace().currentCodes).toEqual(['FAILED_E2E_GATES']);
    expect(finding('FAILED_E2E_GATES')).toMatchObject({ currentCount: 1, currentTasks: [taskKey(h)], historicalCount: 0 });
    expect(finding('UNMET_DONE_WHEN')).toMatchObject({ currentCount: 0, historicalCount: 1 });
    expect(finding('UNVERIFIED_DONE').currentCount).toBe(0);
    expect(finding('INTEGRITY_MISMATCH').currentCount).toBe(0);
    expect(read('audit').integrity).toBe('complete');

    // Failed E2E hard gates on done + unmet criterion -> both separately identified, never verified_close.
    read('card update --status done --e2e-report fail.json --how-to-verify run-check', {
      criteriaChecks: [{ criterion: 'check-a', status: 'met' }, { criterion: 'check-b', status: 'partial' }],
    });
    expect(trace().currentCodes).toEqual(['FAILED_E2E_GATES', 'UNMET_DONE_WHEN']);
    expect(trace().spans.some((s: { kind: string }) => s.kind === 'verified_close')).toBe(false);

    // Extra partial/unverified criteria do not block pass once all required doneWhen are met and E2E passes.
    read('card update --status in_progress');
    const passed = read('card update --status done --e2e-report pass.json --how-to-verify run-check', {
      criteriaChecks: [
        { criterion: 'check-a', status: 'met' },
        { criterion: 'check-b', status: 'met' },
        { criterion: 'bonus-extra', status: 'partial' },
        { criterion: 'bonus-unverified', status: 'unverified' },
      ],
    });
    expect(passed).toMatchObject({ unmatchedCount: 0, unmetCount: 0 });
    expect(trace().currentCodes).toEqual([]);
    expect(trace().historicalCodes).toEqual(expect.arrayContaining(['UNCHECKED_DONE_WHEN', 'UNMET_DONE_WHEN', 'FAILED_E2E_GATES']));
    expect(trace().spans.at(-1)).toMatchObject({ kind: 'verified_close' });
    for (const code of ['UNCHECKED_DONE_WHEN', 'UNMET_DONE_WHEN', 'FAILED_E2E_GATES']) {
      expect(finding(code)).toMatchObject({ currentCount: 0, historicalCount: 1, historicalTasks: [taskKey(h)] });
    }

    // Verified course_reviewer receipt with negative verdict stays distinct from integrity_mismatch and FAILED_E2E_GATES.
    const raw = '{"verdict":"NEEDS REVISION"}\n';
    fs.writeFileSync(join(cwd, 'manifest.json'), JSON.stringify({
      runId: 'rev-1', mode: 'spec', artifactHashes: { 'verdict.json': createHash('sha256').update(raw).digest('hex') },
    }));
    fs.writeFileSync(join(cwd, 'verdict.json'), raw);
    read('card update --status ready_for_review --review-run . --how-to-verify run-check', {
      criteriaChecks: [{ criterion: 'check-a', status: 'met' }, { criterion: 'check-b', status: 'met' }],
    });
    expect(trace().currentCodes).toEqual([]);
    expect(finding('INTEGRITY_MISMATCH').currentCount).toBe(0);
    expect(finding('FAILED_E2E_GATES').currentCount).toBe(0);
  });

  it('stays compatible with legacy card.update events lacking criteriaUnmetCount and rejects malformed counts', () => {
    const h = read('handoff set --goal compat --boundary scope --done req');
    fs.writeFileSync(join(cwd, 'fail.json'), JSON.stringify({
      appId: 'demo', artifactHash: 'd'.repeat(64), generatedAt: new Date().toISOString(), passedAllHardGates: false,
    }));
    read('card update --status ready_for_review --e2e-report fail.json --how-to-verify run', {
      criteriaChecks: [{ criterion: 'req', status: 'partial' }],
    });

    // Simulate a legacy events.jsonl card.update written before criteriaUnmetCount existed.
    const items = rows();
    delete items[1].data.criteriaUnmetCount;
    replace(items);

    const legacyTrace = trace();
    expect(legacyTrace.integrity).toBe('complete');
    expect(legacyTrace.warnings).toEqual([]);
    expect(legacyTrace.coverage).toBe('complete');
    // Current snapshot still detects both UNMET_DONE_WHEN and FAILED_E2E_GATES; legacy event detects FAILED_E2E_GATES.
    expect(legacyTrace.currentCodes).toEqual(['FAILED_E2E_GATES', 'UNMET_DONE_WHEN']);
    expect(legacyTrace.historicalCodes).toEqual([]);
    expect(finding('UNMET_DONE_WHEN')).toMatchObject({ currentCount: 1, currentTasks: [taskKey(h)], historicalCount: 0 });
    expect(finding('FAILED_E2E_GATES')).toMatchObject({ currentCount: 1, currentTasks: [taskKey(h)], historicalCount: 0 });

    // After fixing on a new revision, legacy event retains historical FAILED_E2E_GATES with clean parsing.
    report();
    read('card update --status done --e2e-report pass.json --how-to-verify run', {
      criteriaChecks: [{ criterion: 'req', status: 'met' }],
    });
    expect(read('audit')).toMatchObject({ integrity: 'complete', warnings: [] });
    expect(finding('FAILED_E2E_GATES')).toMatchObject({ currentCount: 0, historicalCount: 1, historicalTasks: [taskKey(h)] });
    expect(finding('UNMET_DONE_WHEN')).toMatchObject({ currentCount: 0, historicalCount: 0 });

    // Malformed criteriaUnmetCount values or extraneous fields on legacy events are rejected.
    const bad = rows();
    bad[1].data.unknownField = 1;
    bad[2].data.criteriaUnmetCount = 2; // exceeds doneWhenCount (1)
    replace(bad);
    expect(read('status').warnings).toEqual(['Invalid events.jsonl line 2', 'Invalid events.jsonl line 3']);
  });
});

describe('observability CLI edge cases', () => {
  it('replays a native CLI task with an edited handoff and detects a lost handoff event', () => {
    const invoke = (...args: string[]) => {
      const p = spawnSync(process.execPath, [cli, ...args, '--cwd', cwd, '--json'], { encoding: 'utf8' });
      expect(p.stderr).toBe('');
      expect(p.status).toBe(0);
      return JSON.parse(p.stdout);
    };
    const h = invoke('handoff', 'set', '--goal', 'demo', '--task', 'smoke', '--done', 'first');
    invoke('card', 'update', '--task', 'smoke', '--status', 'ready_for_review', '--how-to-verify', 'run locally');
    invoke('handoff', 'set', '--task', 'smoke', '--done', 'second');
    const result = invoke('trace', '--task', 'smoke', '--worktree-key', h.worktreeKey);
    expect(result).toMatchObject({ taskKey: taskKey(h), coverage: 'complete', eventCount: 3,
      card: { criteriaStatus: [{ criterion: 'second', status: 'unchecked' }] } });
    expect(result.spans.at(-1)).toMatchObject({ kind: 'review_gap', live: true });
    const path = join(home, 'events.jsonl');
    const lines = fs.readFileSync(path, 'utf8').split('\n');
    fs.writeFileSync(path, lines.slice(1).join('\n'));
    expect(invoke('trace', '--task', 'smoke').coverageNotes).toContain('Missing handoff context for card 1');
    expect(invoke('audit', '--repo', h.repoName, '--task', 'smoke')).toMatchObject({ integrity: 'incomplete', taskCount: 1 });
  });

  it('detects an outcome published before its add and never treats it as a live blocker', () => {
    const d = read('inbox add', { ...request, severity: 'P0_blocking' });
    read('inbox decide ' + d.id + ' --choice 1');
    const path = join(home, 'events.jsonl');
    fs.writeFileSync(path, fs.readFileSync(path, 'utf8').trim().split('\n').reverse().join('\n') + '\n');
    const result = read('trace --task main');
    expect(result.coverage).toBe('partial');
    expect(result.spans.some((span: { live: boolean }) => span.live)).toBe(false);
  });

  it('joins a unique legacy row, checks same-repo collisions, and keeps metric-only traces idle', () => {
    const one = read('metric log --task score --cohort baseline --human-min 4');
    read('metric log --task score --cohort baseline --human-min 5');
    expect(read('trace --task score')).toMatchObject({ spans: [], totalDurationSec: 0, metric: { humanMinutes: 5 } });
    const file = join(home, 'metrics.jsonl');
    const legacy = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n')[1]);
    delete legacy.worktreeKey;
    fs.appendFileSync(file, JSON.stringify({ ...legacy, humanMinutes: 6 }) + '\n');
    expect(read('trace --task score').metric.humanMinutes).toBe(6);
    cwd = join(root, 'sibling', 'external');
    fs.mkdirSync(cwd, { recursive: true });
    read('metric log --task score --cohort baseline --human-min 7');
    expect(read('metric summary').warnings).toEqual(['Ambiguous metric taskId across repos/worktrees: score']);
    expect(read('trace --task score --worktree-key ' + one.worktreeKey).metric.humanMinutes).toBe(5);
  });

  it('does not log failed CAS writes, follow event symlinks, or leak raw reviewer verdicts', () => {
    const raw = '{"verdict":"private-review"}';
    fs.writeFileSync(join(cwd, 'manifest.json'), JSON.stringify({ runId: 'demo', mode: 'spec',
      artifactHashes: { 'verdict.json': createHash('sha256').update(raw).digest('hex') } }));
    fs.writeFileSync(join(cwd, 'verdict.json'), raw);
    read('card update --goal demo');
    read('card update --status done --review-run .');
    expect(() => read('card update --expected-revision 0')).toThrow('REVISION_CONFLICT');
    const path = join(home, 'events.jsonl');
    const rawEvents = fs.readFileSync(path, 'utf8');
    expect(rawEvents).not.toContain('private-review');
    expect(read('trace --task main')).toMatchObject({ eventCount: 2, spans: [{ kind: 'verified_close' }] });
    fs.renameSync(path, join(home, 'backup'));
    fs.symlinkSync(join(home, 'backup'), path);
    expect(read('card update')).toMatchObject({ revision: 3, integrity: 'incomplete' });
    expect(fs.readFileSync(join(home, 'backup'), 'utf8')).toBe(rawEvents);
  });
});

class TestNode {
  children: TestNode[] = [];
  className = '';
  textContent = '';
  style = {};
  checked = false;
  onclick?: () => void;
  onchange?: () => void;
  append(...children: TestNode[]) { this.children.push(...children); }
  replaceChildren(...children: TestNode[]) { this.children = children; }
  setAttribute() {}
  scrollIntoView() {}
  get nodes(): TestNode[] { return [this, ...this.children.flatMap(c => c.nodes)]; }
  get text() { return this.nodes.map(c => c.textContent).join(' '); }
  click(label: string) {
    const node = this.nodes.find(c => c.onclick && c.text.includes(label));
    expect(node, label).toBeDefined();
    node!.onclick!();
  }
}
function mount(html: string) {
  const root = new TestNode(), data = new TestNode(), title = new TestNode();
  data.textContent = html.match(/<script id="ak-data" type="application\/json">([^<]*)<\/script>/)![1];
  const script = new Script(html.match(/<script>([\s\S]*?)<\/script>/)![1]);
  script.runInNewContext({ document: {
    createElement: () => new TestNode(),
    getElementById: (id: string) => id === 'ak-data' ? data : id === 'ak-title' ? title : root,
  } });
  return { root, title, data: JSON.parse(data.textContent) };
}

describe('Trace Studio', () => {
  it('returns standalone HTML, JSON metadata and a usable empty state', () => {
    const raw = run('render');
    expect(raw.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(raw).not.toMatch(/100vh|:root|https?:\/\/|innerHTML|fetch\(|NaN|Infinity/);
    expect(mount(raw).root.text).toContain('No matching tasks');
    const result = read('render');
    expect(result).toMatchObject({ taskCount: 0, openDecisionCount: 0, findingCount: 0,
      truncated: false, integrity: 'complete', defaultTaskKey: null });
    expect(result.bytes).toBe(Buffer.byteLength(result.html));
    expect(result.bytes).toBeLessThan(512 * 1024);
  });

  it('embeds hostile titles, data and warnings only as text and never prefixes the document', () => {
    const payload = '</script><img src=x onerror=alert(1)>&\u2028\u2029end';
    read('card update', { goal: payload, howToVerify: 'file:///private/demo.png', claimedChecks: [payload] });
    fs.writeFileSync(join(home, 'cards', '<bad&file>.json'), 'bad');
    const html = attention(['render', '--title', payload, '--cwd', cwd]);
    expect(html.startsWith('<!DOCTYPE html>')).toBe(true);
    expect(html).not.toMatch(/<img|<bad&file>|[\u2028\u2029]|file:\/\/|session-one/);
    const { title, root } = mount(html);
    expect(title.text).toBe(payload);
    expect(root.text).toContain('INCOMPLETE');
    expect(root.text).toContain('<bad&file>.json');
    expect(root.text).toContain(payload);
    expect(read('render').integrity).toBe('incomplete');
  });

  it('switches scoped tasks, expands choices, drafts replies and navigates from audit to Gate 3', () => {
    const h = read('handoff set --task beta --goal inspect --done criteria');
    read('card update --task beta --status ready_for_review --how-to-verify preview', {
      criteriaChecks: [{ criterion: 'criteria', status: 'met' }], claimedChecks: ['reviewed'],
    });
    read('inbox add --task alpha', { ...request, severity: 'P0_blocking', title: 'Blocker' });
    read('inbox add --task beta', { ...request, title: 'Tradeoff' });
    read('inbox add --task beta', { severity: 'P2_fyi', title: 'FYI item' });
    const output = read('render --wip-limit 4');
    expect(output).toMatchObject({ taskCount: 2, openDecisionCount: 2 });
    const { root, data } = mount(output.html);
    expect(data.budget).toEqual({ load: 2, limit: 4 });
    expect(root.text).toContain('LIVE');
    expect(root.text).not.toContain('FYI item');
    root.click('Blocker');
    expect(root.text).toContain('Less risk');
    root.click('A · small');
    root.click('Tradeoff');
    root.click('B · large');
    expect(root.text).toContain('1 选 A，2 选 B');
    root.click('UNVERIFIED_DONE');
    for (const label of ['[Criteria (self-reported)]', 'criteria', '[How to verify]', 'preview', '[Unverified claim]', 'reviewed']) {
      expect(root.text).toContain(label);
    }
    root.click('handoff.set');
    expect(root.text).toContain('boundaryCount');
    expect(mount(read('render --all').html).root.text).toContain('FYI item');
    expect(read('render --task beta --worktree-key ' + h.worktreeKey)).toMatchObject({
      defaultTaskKey: taskKey(h), taskCount: 1, openDecisionCount: 1,
    });
    expect(read('render --repo missing').taskCount).toBe(0);
    expect(read('inbox list').decisions).toHaveLength(3);
  });

  it('surfaces UNMET_DONE_WHEN and FAILED_E2E_GATES in Trace Studio audit matrix and inspector', () => {
    read('handoff set --task gate3 --goal verify --boundary scope --done req-a');
    fs.writeFileSync(join(cwd, 'fail.json'), JSON.stringify({
      appId: 'demo', artifactHash: 'e'.repeat(64), generatedAt: new Date().toISOString(), passedAllHardGates: false,
    }));
    read('card update --task gate3 --status ready_for_review --e2e-report fail.json --how-to-verify run', {
      criteriaChecks: [{ criterion: 'req-a', status: 'unverified', evidence: 'pending check' }],
    });
    const output = read('render');
    expect(output).toMatchObject({ integrity: 'complete', findingCount: 2 });
    const { root } = mount(output.html);
    expect(root.text).toContain('FAILED_E2E_GATES');
    expect(root.text).toContain('UNMET_DONE_WHEN');
    root.click('FAILED_E2E_GATES');
    expect(root.text).toContain('Fix failing hard gates and attach a passing report.');
    expect(root.text).toContain('E2E · hard gates failed · artifact hash only, no Git SHA');
    root.click('UNMET_DONE_WHEN');
    expect(root.text).toContain('Verify and satisfy each required doneWhen criterion.');
    expect(root.text).toContain('criteriaUnmetCount');
    expect(root.text).toContain('unverified');
  });

  it('shows snapshot-only, skew and partial coverage without inventing duration', () => {
    read('card update --goal task');
    read('card update --status done');
    const path = join(home, 'events.jsonl');
    const [first, last] = fs.readFileSync(path, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    last.ts = '2000-01-01T00:00:00.000Z';
    fs.writeFileSync(path, JSON.stringify(first) + '\n' + JSON.stringify(last) + '\n');
    const skew = mount(run('render'));
    expect(skew.root.text).toContain('Clock skew');
    expect(skew.root.text).not.toMatch(/NaN|Infinity/);
    expect(skew.data.tasks[0].spans[0].widthPct).toBe(0);
    fs.writeFileSync(path, JSON.stringify(last) + '\n');
    expect(mount(run('render')).root.text).toContain('Trace · partial');
    fs.writeFileSync(path, '');
    expect(mount(run('render')).root.text).toContain('Snapshot only · no recorded events');
  });

  it('publishes an exclusive private sibling and rejects existing, symlinked and store destinations', () => {
    const link = vi.spyOn(fs, 'linkSync');
    const result = read('render --out view.html');
    const path = join(cwd, 'view.html');
    expect(link).toHaveBeenCalledOnce();
    expect(result.path).toBe(path);
    expect(result.html).toBeUndefined();
    const original = fs.readFileSync(path, 'utf8');
    expect(fs.statSync(path).mode & 0o777).toBe(0o600);
    expect(Buffer.byteLength(original)).toBe(result.bytes);
    expect(() => read('render --out view.html')).toThrow(/EEXIST/);
    expect(fs.readFileSync(path, 'utf8')).toBe(original);
    expect(fs.readdirSync(cwd)).toEqual(['view.html']);
    fs.symlinkSync(cwd, join(root, 'alias'));
    fs.symlinkSync(path, join(cwd, 'existing.html'));
    for (const bad of ['.bad.html', 'out.json', 'new/view.html', '../alias/view.html', '../state/output.html',
      '../state/cards/output.html', 'existing.html']) expect(() => read('render --out ' + bad)).toThrow();
    expect(() => attention(['render', '--cwd', cwd, '--out', ' view.html '])).toThrow('Invalid output path');
    expect(fs.readFileSync(path, 'utf8')).toBe(original);
    expect(run('render --out second.html').split('\n')).toHaveLength(1);
  });

  it('trims inactive history, preserves active traces and refuses oversized active payloads', () => {
    read('metric log --task old --cohort treatment --human-min 1');
    read('metric log --task recent --cohort treatment --human-min 2');
    read('card update --goal active');
    const path = join(home, 'events.jsonl');
    const [metric, recent, active] = fs.readFileSync(path, 'utf8').trim().split('\n');
    fs.writeFileSync(path, (metric + '\n').repeat(4000) + recent + '\n' + active + '\n');
    const result = read('render --all');
    expect(result.truncated).toBe(true);
    expect(result.bytes).toBeLessThan(512 * 1024);
    const { root, data } = mount(result.html);
    expect(data.tasks.map((task: { taskId: string; events: unknown[] }) => [task.taskId, task.events.length]))
      .toEqual([['main', 1], ['recent', 1], ['old', 0]]);
    expect(root.text).toContain('History trimmed');
    expect(root.text).toContain('active');
    const event = JSON.parse(metric);
    event.taskId = 'main';
    fs.writeFileSync(path, active + '\n' + (JSON.stringify(event) + '\n').repeat(4000));
    expect(() => read('render --out too-big.html')).toThrow(/RENDER_SIZE_LIMIT_EXCEEDED.*--repo.*--task/);
    expect(fs.existsSync(join(cwd, 'too-big.html'))).toBe(false);
  });
});
