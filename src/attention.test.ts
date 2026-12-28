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
    expect(trace().currentCodes).toEqual(['FAILED_REVIEW_VERDICT']);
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
    expect(replay()).toMatchObject({ eventCount: 2, currentCodes: expect.arrayContaining(['FAILED_REVIEW_VERDICT']),
      spans: [{ kind: 'agent_work' }] });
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

function execArgv(args: string[], dir = cwd) {
  return JSON.parse(attention(['verify', 'run', '--cwd', dir, '--json', ...args]));
}
function verify(script = '', ...args: string[]) {
  return execArgv(['--', process.execPath, '-e', script, '--', ...args]);
}
function initRepo() {
  git('init', '-b', 'non-git');
  fs.writeFileSync(join(cwd, 'tracked'), 'initial');
  git('add', '.');
  git('commit', '-m', 'initial');
}
const bind = (id: string, status = 'done') =>
  read('card update --goal demo --how-to-verify rerun --status ' + status + ' --command-receipt ' + id);
const receiptFile = (id: string) => join(home, 'receipts', id + '.json');
const replay = () => read('trace --task main');
const closes = () => replay().spans.some((s: { kind: string }) => s.kind === 'verified_close');

describe('command verification', () => {
  it('runs verbatim in a nested package, frames raw bytes and closes with private evidence', () => {
    initRepo();
    const nested = join(cwd, 'pkg');
    fs.mkdirSync(nested);
    const args = ['--json', 'a b', '', ';touch surprise', '$(touch surprise)', '`touch surprise`'];
    const script = 'if (process.cwd() !== ' + JSON.stringify(nested) +
      ' || JSON.stringify(process.argv.slice(1)) !== ' + JSON.stringify(JSON.stringify(args)) +
      ') process.exit(3); process.stdout.write(Buffer.from([255])); process.stderr.write(Buffer.from([0]))';
    const inventory = () => fs.readdirSync(join(cwd, '.git/objects'), { recursive: true }).sort();
    const before = inventory();
    const r = execArgv(['--', process.execPath, '-e', script, '--', ...args], nested);
    expect(r).toMatchObject({ integrity: 'complete', warnings: [], cwd: nested, branch: 'non-git', isGit: true,
      headSha: git('rev-parse', 'HEAD'), dirtyFiles: 0, exitCode: 0, signal: null, timedOut: false,
      passed: true, stdoutBytes: 1, stderrBytes: 1, durationMs: expect.any(Number) });
    const digest = (a: number, b: number) => createHash('sha256').update('stdout:1\n').update(Buffer.from([a]))
      .update('\nstderr:1\n').update(Buffer.from([b])).digest('hex');
    expect(r.outputSha256).toBe(digest(255, 0));
    for (const [a, b] of [[254, 0], [255, 1]]) {
      expect(verify('process.stdout.write(Buffer.from([' + a + ']));process.stderr.write(Buffer.from([' + b + ']))')
        .outputSha256).toBe(digest(a, b));
    }
    expect(git('status', '--porcelain')).toBe('');
    expect(inventory()).toEqual(before);
    expect(fs.statSync(receiptFile(r.id)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(join(home, 'receipts')).mode & 0o777).toBe(0o700);
    read('handoff set --goal demo --boundary pkg --done checks');
    read('card update --status ready_for_review --how-to-verify rerun', {
      commandReceipt: r.id, criteriaChecks: [{ criterion: 'checks', status: 'met' }],
    });
    expect(bind(r.id).facts.verification).toMatchObject({ receiptId: r.id, bindingStatus: 'matched', passed: true });
    expect(closes()).toBe(true);
    expect(replay().currentCodes).toEqual([]);
    expect(read('audit')).toMatchObject({ integrity: 'complete', warnings: [] });
    fs.writeFileSync(join(cwd, 'tracked'), 'after');
    expect(read('card show').liveGit.contentDrift).toBe('changed');
    expect(closes()).toBe(true);
  });
});

describe('workspace fingerprint', () => {
  it.each(['unstaged', 'staged', 'deleted', 'added', 'untracked edit', 'untracked deletion', 'HEAD'])(
    'checks dirty bytes and detects %s drift before done', (change) => {
      initRepo();
      const file = join(cwd, 'tracked'), other = join(cwd, 'other');
      fs.writeFileSync(file, 'dirty');
      if (change === 'staged') git('add', 'tracked');
      else fs.writeFileSync(other, 'private');
      const objects = () => fs.readdirSync(join(cwd, '.git/objects'), { recursive: true }).sort();
      const before = objects(), index = fs.readFileSync(join(cwd, '.git/index'));
      const r = verify();
      expect(objects()).toEqual(before);
      expect(fs.readFileSync(join(cwd, '.git/index'))).toEqual(index);
      expect(fs.readFileSync(file, 'utf8')).toBe('dirty');
      if (change !== 'staged') expect(fs.readFileSync(other, 'utf8')).toBe('private');
      const ready = bind(r.id, 'ready_for_review');
      expect(ready.facts.verification.bindingStatus).toBe('matched');
      expect(ready.liveGit.contentDrift).toBe('unchanged');
      switch (change) {
        case 'unstaged': fs.writeFileSync(file, 'other'); break;
        case 'staged': fs.writeFileSync(file, 'other'); git('add', 'tracked'); break;
        case 'deleted': fs.unlinkSync(file); break;
        case 'added': fs.writeFileSync(join(cwd, 'new'), 'added'); break;
        case 'untracked edit': fs.writeFileSync(other, 'another'); break;
        case 'untracked deletion': fs.unlinkSync(other); break;
        case 'HEAD': git('commit', '--allow-empty', '-m', 'change'); break;
      }
      expect(bind(r.id).facts.verification).toMatchObject({ bindingStatus: 'stale',
        staleReason: change === 'HEAD' ? 'head_changed' : 'workspace_changed' });
      expect(replay().currentCodes).toEqual(['STALE_COMMAND_RECEIPT']);
      expect(closes()).toBe(false);
      expect(mount(run('render')).root.text).toContain('STALE_COMMAND_RECEIPT');
    }, 15000);

  it('preserves a passing dirty close and distinguishes unavailable live comparisons', () => {
    initRepo();
    const file = join(cwd, 'other');
    fs.writeFileSync(file, 'a');
    read('card update --goal demo');
    const r = verify();
    expect(bind(r.id).liveGit.contentDrift).toBe('unchanged');
    expect(closes()).toBe(true);
    fs.writeFileSync(file, 'b');
    expect(run('card show')).toContain('[DIRTY_CONTENT_CHANGED]');
    expect(run('status --all')).toContain('[DIRTY_CONTENT_CHANGED]');
    expect(mount(run('render')).root.text).toContain('content changed');
    fs.truncateSync(file, 16 * 1024 * 1024 + 1);
    expect(read('card show').liveGit.contentDrift).toBe('unavailable');
    expect(run('trace --task main')).toContain('[DIRTY_CONTENT_UNAVAILABLE]');
    expect(mount(run('render')).root.text).toContain('content check unavailable');
    expect(closes()).toBe(true);
    expect(bind(r.id).facts.verification.staleReason).toBe('fingerprint_unsupported');
    expect(bind(verify().id).facts.verification.staleReason).toBe('fingerprint_unsupported');
    expect(read('card update').integrity).toBe('complete');
  }, 20000);

  it.each(['tracked', 'new'])('rejects a command that edits %s during the run', name => {
    initRepo();
    const r = verify('require("node:fs").writeFileSync("' + name + '","changed")');
    expect(r).toMatchObject({ passed: true, mutatedDuringRun: true });
    expect(bind(r.id).facts.verification.staleReason).toBe('mutated_during_run');
    expect(replay().currentCodes).toContain('STALE_COMMAND_RECEIPT');
  });

  it.each(['--assume-unchanged', '--skip-worktree', 'submodule', 'nested', 'fifo'])(
    'fails closed for %s without blocking normal cards', kind => {
      initRepo();
      if (kind === 'submodule') git('update-index', '--add', '--cacheinfo', '160000,' + git('rev-parse', 'HEAD') + ',sub');
      else if (kind === 'nested') git('init', 'inner');
      else if (kind === 'fifo') expect(spawnSync('mkfifo', [join(cwd, 'pipe')]).status).toBe(0);
      else git('update-index', kind, 'tracked');
      const r = verify();
      expect(r).toMatchObject({ workspaceSha256: null, fingerprintComplete: false });
      expect(bind(r.id).facts.verification).toMatchObject({ bindingStatus: 'stale', staleReason: 'fingerprint_unsupported' });
      expect(read('card update').integrity).toBe('complete');
    }, 10000);

  it('does not invoke cached textconv on either diff', () => {
    initRepo();
    fs.writeFileSync(join(cwd, '.gitattributes'), 'tracked diff=probe\n');
    git('config', 'diff.probe.textconv', 'touch textconv-used && cat');
    git('config', 'diff.probe.cachetextconv', 'true');
    fs.writeFileSync(join(cwd, 'tracked'), 'staged');
    git('add', 'tracked');
    fs.writeFileSync(join(cwd, 'tracked'), 'unstaged');
    const objects = () => fs.readdirSync(join(cwd, '.git/objects'), { recursive: true }).sort();
    const before = objects();
    expect(bind(verify().id).facts.verification.bindingStatus).toBe('matched');
    expect(fs.existsSync(join(cwd, 'textconv-used'))).toBe(false);
    expect(objects()).toEqual(before);
  }, 10000);

  it('captures inside the lock after a contending edit', async () => {
    initRepo();
    const r = verify();
    const lock = join(home, '.locks', r.worktreeKey + '--main.lock');
    fs.writeFileSync(lock, JSON.stringify({ host: hostname(), pid: process.pid }));
    const child = spawn(process.execPath, [cli, 'card', 'update', '--goal', 'demo', '--status', 'done',
      '--command-receipt', r.id, '--json'], { cwd });
    let output = '';
    child.stdout.on('data', chunk => output += chunk);
    const done = new Promise(resolve => child.on('close', resolve));
    await new Promise(resolve => setTimeout(resolve, 750));
    fs.writeFileSync(join(cwd, 'tracked'), 'during wait');
    fs.unlinkSync(lock);
    expect(await done).toBe(0);
    expect(JSON.parse(output).facts.verification.bindingStatus).toBe('stale');
    expect(replay().currentCodes).toContain('STALE_COMMAND_RECEIPT');
  }, 10000);
});

describe('receipt trust boundaries', () => {
  it('rejects another worktree at the same commit and conflicting receipt inputs without writing', () => {
    initRepo();
    const r = verify();
    const sibling = join(root, 'sibling');
    git('worktree', 'add', '--detach', sibling, 'HEAD');
    const before = read('card update --goal demo');
    const log = join(home, 'events.jsonl'), history = fs.readFileSync(log);
    expect(() => attention(['card', 'update', '--goal', 'demo', '--cwd', sibling, '--command-receipt', r.id]))
      .toThrow('another worktree');
    for (const flag of ['--review-run', '--e2e-report']) {
      expect(() => read('card update ' + flag + ' .', { commandReceipt: r.id })).toThrow('Bind only one');
      expect(() => read('card update ' + flag + ' . --command-receipt ' + r.id)).toThrow('Bind only one');
    }
    expect(fs.readdirSync(join(home, 'cards'))).toEqual([taskKey(before) + '.json']);
    expect(read('card show').revision).toBe(before.revision);
    expect(fs.readFileSync(log)).toEqual(history);
    read('card update', { commandReceipt: r.id, claimedChecks: ['claim'] });
    expect(read('card update')).toMatchObject({ narrative: { claimedChecks: [] },
      facts: { verification: { kind: 'none', status: 'unknown' } } });
    expect(replay().events[1].data).toMatchObject({ verificationKind: 'command_receipt', claimedChecksCount: 1 });
  }, 12000);

  it('refuses missing, swapped, truncated, tampered, linked and nonregular receipts', () => {
    const a = verify(), b = verify();
    const file = receiptFile(a.id), other = receiptFile(b.id);
    const original = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const invalid of ['../' + a.id, 'rcpt-11111111-00000000']) expect(() => bind(invalid)).toThrow();
    for (const bad of ['{', '{}', fs.readFileSync(other, 'utf8'), JSON.stringify({ ...original, durationMs: 123456 })]) {
      fs.writeFileSync(file, bad);
      expect(() => bind(a.id)).toThrow();
    }
    fs.unlinkSync(file);
    fs.symlinkSync(other, file);
    expect(() => bind(a.id)).toThrow();
    fs.unlinkSync(file);
    fs.linkSync(other, file);
    expect(() => bind(b.id)).toThrow('Unsafe');
    fs.unlinkSync(file);
    expect(spawnSync('mkfifo', [file]).status).toBe(0);
    const result = spawnSync(process.execPath, [cli, 'card', 'update', '--goal', 'demo', '--command-receipt', a.id],
      { cwd, encoding: 'utf8', timeout: 3000, killSignal: 'SIGKILL' });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('Unsafe command receipt');
    expect(fs.readdirSync(join(home, 'cards'))).toEqual([]);
  });

  it('publishes privately under umask 000 and cleans failed publication', () => {
    const cliRun = spawnSync(process.execPath, ['-e',
      'process.umask(0); import(process.argv[1])',
      cli, 'verify', 'run', '--json', '--', process.execPath, '-e', ''], { cwd, encoding: 'utf8' });
    expect(cliRun.stderr).toBe('');
    const r = JSON.parse(cliRun.stdout);
    expect(fs.statSync(receiptFile(r.id)).mode & 0o777).toBe(0o600);
    expect(fs.statSync(join(home, 'receipts')).mode & 0o777).toBe(0o700);
    vi.spyOn(fs, 'linkSync').mockImplementationOnce(() => { throw new Error('publish fault'); });
    expect(() => verify()).toThrow('publish fault');
    expect(fs.readdirSync(join(home, 'receipts'))).toEqual([r.id + '.json']);
  });

  it('rejects valid-format substitutions and derived flips on card reread', () => {
    initRepo();
    const r = verify();
    fs.writeFileSync(join(cwd, 'tracked'), 'drift');
    const card = bind(r.id);
    const path = join(home, 'cards', taskKey(card) + '.json');
    const initial = fs.readFileSync(path, 'utf8');
    for (const patch of [{ commandSha256: 'b'.repeat(64) }, { receiptId: 'rcpt-22222222-aaaaaaaa' },
      { bindingStatus: 'matched', staleReason: 'none' }, { passed: false }]) {
      const row = JSON.parse(initial);
      Object.assign(row.facts.verification, patch);
      fs.writeFileSync(path, JSON.stringify(row));
      expect(read('card show')).toMatchObject({ card: null, integrity: 'incomplete', warnings: [expect.stringMatching(/invalid cards/)] });
      expect(read('audit').integrity).toBe('incomplete');
    }
  }, 12000);

  it('keeps the primary revision and flags a dropped append on a healthy observed stream', () => {
    read('handoff set --goal demo');
    const r = verify();
    const log = join(home, 'events.jsonl');
    const prior = fs.readFileSync(log);
    fs.chmodSync(log, 0o644);
    const card = bind(r.id);
    expect(card).toMatchObject({ revision: 1, integrity: 'incomplete', warnings: [expect.stringMatching(/Primary record/)] });
    fs.chmodSync(log, 0o600);
    expect(fs.readFileSync(log)).toEqual(prior);
    expect(read('card show').revision).toBe(1);
    for (const cmd of ['status', 'trace --task main', 'audit']) {
      expect(read(cmd)).toMatchObject({ integrity: 'incomplete', warnings: [expect.stringContaining('Card revision differs')] });
    }
  });

  it('binds outside Git without granting closure and detects git init at the same path', () => {
    const r = verify();
    expect(r).toMatchObject({ isGit: false, headSha: null, workspaceSha256: null });
    read('card update --goal demo');
    expect(bind(r.id).facts.verification.bindingStatus).toBe('non_git');
    expect(closes()).toBe(false);
    expect(replay().currentCodes).toEqual([]);
    git('init', '-b', 'non-git');
    expect(bind(r.id).facts.verification).toMatchObject({ bindingStatus: 'stale', staleReason: 'fingerprint_unsupported' });
    expect(replay().currentCodes).toEqual(['STALE_COMMAND_RECEIPT']);
    expect(read('audit').integrity).toBe('complete');
  });
});

describe('command execution and privacy', () => {
  it('rejects invalid invocation, missing executables, permissions errors, and combined stream overflow', () => {
    const denied = join(root, 'nonexec');
    fs.writeFileSync(denied, 'no');
    for (const invalid of [[], ['--'], ['--', ''], ['extra', '--', 'x'], ['--timeout-ms', '0', '--', 'x']]) {
      expect(() => execArgv(invalid)).toThrow();
    }
    expect(() => execArgv(['--', join(root, 'missing')])).toThrow('ENOENT');
    expect(() => execArgv(['--', denied])).toThrow('EACCES');
    expect(() => verify('for (const s of [process.stdout, process.stderr]) s.write(Buffer.alloc(9*1024*1024))'))
      .toThrow('16 MiB');
    expect(fs.readdirSync(join(home, 'receipts'))).toEqual([]);
  });

  it.each(['exit', 'signal', 'timeout'])('records honest %s failures, then separates repaired history', kind => {
    initRepo();
    read('card update --goal demo');
    const r = kind === 'timeout' ? execArgv(['--timeout-ms', '250', '--', process.execPath, '-e',
      'process.on("SIGTERM",()=>{});setInterval(()=>{},1000)']) :
      verify(kind === 'exit' ? 'process.exit(7)' : 'process.kill(process.pid,"SIGTERM")');
    expect(r).toMatchObject({ passed: false, timedOut: kind === 'timeout', exitCode: kind === 'exit' ? 7 : null,
      signal: kind === 'exit' ? null : kind === 'signal' ? 'SIGTERM' : 'SIGKILL' });
    for (const status of ['ready_for_review', 'done']) {
      expect(bind(r.id, status).integrity).toBe('complete');
      expect(replay().currentCodes).toEqual(['FAILED_COMMAND_RECEIPT']);
      expect(closes()).toBe(false);
    }
    expect(run('card show')).toContain('timedOut=' + r.timedOut);
    expect(run('trace --task main')).toContain('signal=' + r.signal);
    expect(mount(run('render')).root.text).toContain('exit=' + r.exitCode);
    expect(run('audit')).toContain('FAILED_COMMAND_RECEIPT · current=1');
    read('card update --status in_progress');
    bind(verify().id);
    expect(closes()).toBe(true);
    expect(run('audit')).toContain('FAILED_COMMAND_RECEIPT · current=0 · historical=1');
  }, 20000);

  const tree = `
    const c = require('node:child_process').spawn(process.execPath,
      ['-e', 'process.on("SIGTERM",()=>{});setTimeout(()=>{},10000)'], {stdio:'inherit'});
    require('node:fs').writeFileSync(process.argv[1], JSON.stringify([process.pid,c.pid]));
    process.on('SIGTERM',()=>{});
    setTimeout(()=>{},10000);`;
  it.each(['timeout', 'parent', 'group'])('reaps a resistant command and grandchild on %s', async route => {
    const marker = join(root, 'children');
    const p = spawn(process.execPath, [cli, 'verify', 'run', '--timeout-ms', route === 'timeout' ? '1000' : '6000',
      '--json', '--', process.execPath, '-e', tree, marker], { cwd, detached: true });
    let output = '';
    p.stdout.on('data', chunk => output += chunk);
    const closed = new Promise(resolve => p.on('close', resolve));
    await vi.waitFor(() => expect(fs.existsSync(marker)).toBe(true), { timeout: 3000 });
    const pids: number[] = JSON.parse(fs.readFileSync(marker, 'utf8'));
    if (route !== 'timeout') process.kill(route === 'group' ? -p.pid! : p.pid!, 'SIGTERM');
    await closed;
    if (route === 'timeout') expect(JSON.parse(output)).toMatchObject({ timedOut: true, passed: false });
    else expect(fs.readdirSync(join(home, 'receipts'))).toEqual([]);
    await vi.waitFor(() => {
      for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
    }, { timeout: 3000 });
  }, 12000);

  it('redacts echoed arguments and streams, escapes labels and rejects event free text', () => {
    const secret = 'synthetic-private-arg';
    const hostile = '</script><img src=x onerror=alert(1)>';
    const r = execArgv(['--label', hostile, '--', process.execPath, '-e',
      'console.log(process.argv[1]); console.error("synthetic-private-err")', secret]);
    bind(r.id);
    const html = run('render');
    expect(html).not.toContain(hostile);
    expect(Buffer.byteLength(html)).toBeLessThan(512 * 1024);
    expect(mount(html).root.text).toContain(hostile);
    for (const body of [html, fs.readFileSync(receiptFile(r.id), 'utf8'), JSON.stringify(r),
      ...fs.readdirSync(home, { recursive: true }).map(f => join(home, String(f)))
        .filter(f => fs.statSync(f).isFile()).map(f => fs.readFileSync(f, 'utf8'))]) {
      expect(body).not.toMatch(/synthetic-private|console\.log/);
    }
    const log = join(home, 'events.jsonl'), raw = fs.readFileSync(log, 'utf8');
    expect(raw).not.toMatch(/commandSummary|onerror|executable|verdict/);
    const event = JSON.parse(raw);
    for (const patch of [{ command: 'extra' }, { verificationStatus: 'private' }, { verificationPassed: null }]) {
      fs.writeFileSync(log, JSON.stringify({ ...event, data: { ...event.data, ...patch } }) + '\n');
      expect(read('audit')).toMatchObject({ integrity: 'incomplete', warnings: ['Invalid events.jsonl line 1'] });
    }
  });
});

describe('review verdicts', () => {
  it.each(['PASS', ' approved ', 'NEEDS REVISION', 'NOT APPROVED', 'FAIL', 'private-review'])(
    'distinguishes integrity and acceptance for %s, including legacy events', verdict => {
      const pass = verdict === 'PASS' || verdict === ' approved ';
      const bytes = JSON.stringify({ verdict });
      fs.writeFileSync(join(cwd, 'manifest.json'), JSON.stringify({ runId: 'rev', mode: 'spec',
        artifactHashes: { 'verdict.json': createHash('sha256').update(bytes).digest('hex') } }));
      fs.writeFileSync(join(cwd, 'verdict.json'), bytes);
      read('handoff set --goal demo --boundary demo --done req');
      for (const status of ['ready_for_review', 'done']) {
        const card = read('card update --review-run . --how-to-verify check', {
          status, criteriaChecks: [{ criterion: 'req', status: 'met' }],
        });
        expect(card.facts.verification).toMatchObject({ status: 'verified_receipt', verdictHashVerified: true });
        expect(replay().currentCodes).toEqual(pass ? [] : ['FAILED_REVIEW_VERDICT']);
      }
      expect(closes()).toBe(pass);
      if (!pass) {
        expect(mount(run('render')).root.text).toContain('FAILED_REVIEW_VERDICT');
        expect(run('card show')).toContain('failed');
      }
      const file = join(home, 'events.jsonl'), raw = fs.readFileSync(file, 'utf8');
      expect(raw).not.toContain(verdict);
      const legacy = raw.replace(/"verificationPassed":(true|false)/g, '"verificationPassed":null');
      fs.writeFileSync(file, legacy);
      expect(closes()).toBe(false);
      expect(replay()).toMatchObject({ integrity: 'complete', historicalCodes: [],
        currentCodes: pass ? [] : ['FAILED_REVIEW_VERDICT'] });
      fs.writeFileSync(file, raw);
      fs.writeFileSync(join(cwd, 'verdict.json'), '{}');
      read('card update --review-run .');
      expect(replay().currentCodes).toEqual(['INTEGRITY_MISMATCH']);
      if (!pass) expect(run('audit')).toContain('FAILED_REVIEW_VERDICT · current=0 · historical=1');
    }, 10000);
});

it('fails closed for oversized tracked diffs without imposing that cap on ordinary updates', () => {
  initRepo();
  fs.writeFileSync(join(cwd, 'tracked'), Buffer.alloc(33 * 1024 * 1024, 97));
  const r = verify();
  expect(r).toMatchObject({ fingerprintComplete: false, workspaceSha256: null });
  expect(bind(r.id).facts.verification.staleReason).toBe('fingerprint_unsupported');
  expect(read('card update').integrity).toBe('complete');
}, 20000);

it('keeps stale history after a fresh rerun and hashes symlink targets without following them', () => {
  initRepo();
  const link = join(cwd, 'link');
  fs.symlinkSync('absent', link);
  const r = verify();
  fs.unlinkSync(link);
  fs.symlinkSync('another', link);
  expect(bind(r.id, 'ready_for_review').facts.verification.bindingStatus).toBe('stale');
  bind(verify().id);
  expect(replay()).toMatchObject({ currentCodes: [], historicalCodes: ['STALE_COMMAND_RECEIPT'] });
  expect(closes()).toBe(true);
  expect(run('audit')).toContain('STALE_COMMAND_RECEIPT · current=0 · historical=1');
}, 10000);

it('documents the receipt flow, delimiter and findings across CLI help and workflow docs', () => {
  const help = spawnSync(process.execPath, [cli, '--help'], { encoding: 'utf8' });
  expect(help.status).toBe(0);
  const docs = ['README.md', 'DESIGN.md', 'skills/attention-kit/SKILL.md'].map(file =>
    fs.readFileSync(join(import.meta.dirname, '..', file), 'utf8'));
  for (const body of [help.stdout, ...docs]) {
    expect(body).toMatch(/verify run .* -- /);
    for (const term of ['--command-receipt', 'FAILED_COMMAND_RECEIPT', 'STALE_COMMAND_RECEIPT', 'FAILED_REVIEW_VERDICT']) {
      expect(body).toContain(term);
    }
  }
  for (const body of [help.stdout, docs[0], docs[2]]) expect(body).toContain('rsiSuggested');
  const rsiSkill = fs.readFileSync(join(import.meta.dirname, '..', 'skills/session-rsi/SKILL.md'), 'utf8');
  for (const term of ['name: session-rsi', 'R1', 'R2', 'R3', 'R4', 'Software 1.0', 'Software 2.0']) {
    expect(rsiSkill).toContain(term);
  }
});

describe('deterministic RSI trigger signal (O2)', () => {
  it('stays silent on smooth runs (even with P1_batch promotion or missing verify hint) and omits rsiSuggested before done', () => {
    initRepo();
    const r = verify();
    read('handoff set --task smooth --goal ok --boundary scope --done tests');
    const p1 = read('inbox add --task smooth', { ...request, severity: 'P1_batch' });
    read('inbox decide ' + p1.id + ' --choice 1 --promote rule');
    const ready = read('card update --task smooth --status ready_for_review --command-receipt ' + r.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    expect(ready.rsiSuggested).toBeUndefined();
    const done = read('card update --task smooth --status done --command-receipt ' + r.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    expect(done).toMatchObject({ rsiSuggested: false, rsiReasons: [] });
    expect(read('trace --task smooth')).toMatchObject({ rsiSuggested: false, rsiReasons: [] });
    expect(run('trace --task smooth')).not.toContain('[RSI suggested]');
  }, 15000);

  it('triggers on rework and historical failures on done and trace text/JSON', () => {
    initRepo();
    read('handoff set --task friction --goal fix --boundary scope --done tests');
    const failed = verify('process.exit(1)');
    read('card update --task friction --status ready_for_review --how-to-verify rerun --command-receipt ' + failed.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    read('card update --task friction --status in_progress');
    const passed = verify();
    const doneText = run('card update --task friction --status done --how-to-verify rerun --command-receipt ' + passed.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    expect(doneText).toContain('[RSI suggested]');
    expect(doneText).toContain('rework');
    expect(doneText).toContain('FAILED_COMMAND_RECEIPT');
    const traced = read('trace --task friction');
    expect(traced).toMatchObject({ rsiSuggested: true, rsiReasons: ['rework', 'FAILED_COMMAND_RECEIPT'] });
    expect(run('trace --task friction')).toContain('[RSI suggested] rework, FAILED_COMMAND_RECEIPT');
  }, 15000);

  it('triggers on P0_blocking decisions even when closed cleanly without rework', () => {
    initRepo();
    const r = verify();
    read('handoff set --task p0task --goal align --boundary scope --done tests');
    const p0 = read('inbox add --task p0task', { ...request, severity: 'P0_blocking' });
    read('inbox decide ' + p0.id + ' --choice 1');
    const done = read('card update --task p0task --status done --how-to-verify rerun --command-receipt ' + r.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    expect(done).toMatchObject({ rsiSuggested: true, rsiReasons: ['p0_blocking'] });
    expect(read('trace --task p0task')).toMatchObject({ rsiSuggested: true, rsiReasons: ['p0_blocking'] });
  }, 15000);

  it('triggers on pure rework after a passing review even when closing directly to verified_close', () => {
    initRepo();
    const r = verify();
    read('handoff set --task pure-rework --goal refine --boundary scope --done tests');
    read('card update --task pure-rework --status ready_for_review --how-to-verify rerun --command-receipt ' + r.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    read('card update --task pure-rework --status in_progress');
    const done = read('card update --task pure-rework --status done --how-to-verify rerun --command-receipt ' + r.id, {
      criteriaChecks: [{ criterion: 'tests', status: 'met' }],
    });
    expect(done).toMatchObject({ rsiSuggested: true, rsiReasons: ['rework'] });
    expect(read('trace --task pure-rework')).toMatchObject({ rsiSuggested: true, rsiReasons: ['rework'] });
  }, 15000);
});
