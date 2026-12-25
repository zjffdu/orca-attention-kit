import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { pathKey, type Facts, type Workspace } from './attention-facts.ts';

export type Input = Record<string, unknown>;
export function check(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new Error(reason);
}
export function text(value: unknown, key: string, limit = 160) {
  check(typeof value === 'string' && value.trim() && value.trim().length <= limit &&
    !/[\x00-\x1f\x7f]/.test(value), 'Invalid ' + key);
  return value.trim();
}
export function choice<const T extends string>(v: unknown, key: string, values: readonly T[]): T {
  check(typeof v === 'string' && values.includes(v as T), 'Invalid ' + key);
  return v as T;
}
export function amount(v: unknown, key: string, integer = false) {
  check(typeof v === 'number' && Number.isFinite(v) && v >= 0 &&
    (!integer || Number.isSafeInteger(v)), 'Invalid ' + key);
  return v;
}
function strings(value: unknown, key: string, max: number, length = 120): string[] {
  check(Array.isArray(value) && value.length <= max, 'Invalid ' + key);
  return value.map(v => text(v, key, length));
}
function id(value: unknown, pattern: RegExp, key: string) {
  check(typeof value === 'string' && pattern.test(value), 'Invalid ' + key);
  return value;
}
export const taskId = (v: unknown) => id(v, /^[a-z0-9][a-z0-9._-]{0,63}$/, 'taskId');
export const decisionId = (v: unknown) => id(v, /^dec-[0-9]{8}-[a-f0-9]{8}$/, 'decisionId');
export function taskKey(item: { worktreeKey: string; taskId: string }) {
  return id(item.worktreeKey, /^[a-f0-9]{16}$/, 'worktreeKey') + '--' + taskId(item.taskId);
}
export function handoffFields(data: Input) {
  return { mode: choice(data.mode, 'mode', ['delivery', 'exploration']), goal: text(data.goal, 'goal'),
    boundaries: strings(data.boundaries, 'boundaries', 5, 200),
    escalateWhen: strings(data.escalateWhen, 'escalateWhen', 5, 200), doneWhen: strings(data.doneWhen, 'doneWhen', 5, 200) };
}
export function narrative(data: Input) {
  return { status: choice(data.status, 'status', ['in_progress', 'blocked_on_decision', 'ready_for_review', 'paused', 'done']),
    goal: text(data.goal, 'goal', 120), nextActionForHuman: data.nextActionForHuman === '' ? '' :
      text(data.nextActionForHuman, 'nextActionForHuman', 140),
    doneSummary: strings(data.doneSummary, 'doneSummary', 3), risks: strings(data.risks, 'risks', 2),
    claimedChecks: strings(data.claimedChecks, 'claimedChecks', 3) };
}
export function decisionFields(data: Input) {
  const severity = choice(data.severity, 'severity', ['P0_blocking', 'P1_batch', 'P2_fyi']);
  const options = strings(data.options ?? [], 'options', 4, 200);
  const fyi = severity === 'P2_fyi';
  check((fyi || options.length >= 2) && new Set(options).size === options.length, 'Expected 2..4 distinct options');
  const field = (key: string, max: number) => fyi && (data[key] === undefined || data[key] === '') ?
    '' : text(data[key], key, max);
  const recommendedOption = field('recommendedOption', 200);
  check((fyi && !recommendedOption) || options.includes(recommendedOption), 'Invalid recommendedOption');
  return { severity, title: text(data.title, 'title', 100), question: field('question', 280), options, recommendedOption,
    rationale: field('rationale', 200), impactScope: field('impactScope', 140),
    supersedesId: data.supersedesId === undefined ? undefined : decisionId(data.supersedesId) };
}
export function metricFields(data: Input) {
  const recordedAt = text(data.recordedAt, 'recordedAt');
  check(Number.isFinite(Date.parse(recordedAt)), 'Invalid recordedAt');
  return { schemaVersion: 1 as const, recordedAt, cohort: choice(data.cohort, 'cohort', ['baseline', 'treatment']),
    taskId: taskId(data.taskId), size: choice(data.size, 'size', ['S', 'M', 'L']),
    repoName: text(data.repoName, 'repoName', 255), humanMinutes: amount(data.humanMinutes, 'humanMinutes'),
    kitOverheadMinutes: amount(data.kitOverheadMinutes, 'kitOverheadMinutes'),
    unplannedInterrupts: amount(data.unplannedInterrupts, 'unplannedInterrupts', true),
    contextRecoverySec: amount(data.contextRecoverySec, 'contextRecoverySec'),
    reworkCount: amount(data.reworkCount, 'reworkCount', true), escapedDefects: amount(data.escapedDefects, 'escapedDefects', true),
    defectWindowHours: amount(data.defectWindowHours, 'defectWindowHours'),
    note: data.note === undefined ? undefined : text(data.note, 'note', 280) };
}
export type Metric = ReturnType<typeof metricFields>;
type Scoped = { schemaVersion: 1; worktreeKey: string; taskId: string; orcaSessionId: string | null };
type Revision = Scoped & { revision: number };
export type Handoff = Revision & Workspace & ReturnType<typeof handoffFields> & { updatedAt: string };
export type Card = Revision & { facts: Facts; narrative: ReturnType<typeof narrative>; mode: Handoff['mode'] };
export type Decision = Scoped & Workspace & ReturnType<typeof decisionFields> & {
  id: string; createdAt: string; status: 'open' | 'resolved' | 'dismissed' | 'superseded';
  resolution?: { chosenOption: string | null; note?: string; resolvedAt: string;
    promotionProposal: 'none' | 'rule' | 'skill' | 'eval' | 'policy' };
};
type Entities = { handoffs: Handoff; cards: Card; decisions: Decision };
type Folder = keyof Entities;
const random = () => randomBytes(4).toString('hex');
const privateWrite = { flag: 'wx', mode: 0o600 };
const code = (e: unknown) => (e as NodeJS.ErrnoException)?.code;
export function storeHome() {
  const home = resolve(process.env.ATTENTION_HOME || join(process.env.XDG_STATE_HOME ||
    join(homedir(), '.local/state'), 'orca-attention'));
  for (const dir of ['', 'handoffs', 'cards', 'decisions', '.locks']) {
    const path = join(home, dir);
    fs.mkdirSync(path, { mode: 0o700, recursive: true });
    check(fs.lstatSync(path).isDirectory(), 'Unsafe attention directory');
  }
  return home;
}

function read(path: string) {
  check(fs.lstatSync(path).isFile(), 'Expected a regular file');
  return fs.readFileSync(path, 'utf8');
}
function atomic(path: string, data: unknown) {
  const temp = path + '.tmp.' + process.pid + '.' + random();
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + '\n', privateWrite);
    fs.renameSync(temp, path);
  } catch (error) {
    if (code(error) !== 'EEXIST') fs.rmSync(temp, { force: true });
    throw error;
  }
}

// Serialize stale-owner checks so a second reaper cannot unlink a successor's lock.
function inspectLock(path: string): string {
  try {
    const owner = read(path);
    const { host, pid } = JSON.parse(owner);
    if (host === hostname() && Number.isSafeInteger(pid) && pid > 0) {
      try { process.kill(pid, 0); } catch (error) {
        if (code(error) !== 'ESRCH') return String(pid);
        const guard = path + '.reaping';
        try { fs.linkSync(path, guard); } catch { return String(pid); }
        try {
          if (read(guard) === owner && fs.lstatSync(path).ino === fs.lstatSync(guard).ino) fs.unlinkSync(path);
        } finally { fs.unlinkSync(guard); }
      }
    }
    return Number.isSafeInteger(pid) ? String(pid) : 'unknown';
  } catch { return 'unknown'; }
}
export function withLock<T>(home: string, name: string, fn: () => T, timeout = 1500): T {
  const path = join(home, '.locks', id(name, /^[a-z0-9][a-z0-9._-]+$/, 'lock') + '.lock');
  const deadline = performance.now() + timeout;
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  while (true) {
    try {
      fs.writeFileSync(path, JSON.stringify({ pid: process.pid, host: hostname(), createdAt: new Date().toISOString() }), privateWrite);
      break;
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
      const pid = inspectLock(path);
      if (performance.now() >= deadline) throw new Error('LOCK_BUSY ' + name + ' owner PID ' + pid);
      Atomics.wait(sleep, 0, 0, 20);
    }
  }
  try { return fn(); } finally { fs.unlinkSync(path); }
}

function entity<K extends Folder>(home: string, folder: K, key: string): Entities[K] {
  const item = JSON.parse(read(join(home, folder, key + '.json')));
  check(item.schemaVersion === 1 && (item.orcaSessionId === null || typeof item.orcaSessionId === 'string'), 'Invalid record');
  const scope = taskKey(item);
  const location = folder === 'cards' ? item.facts : item;
  check(isAbsolute(location.worktreePath) && pathKey(location.worktreePath) === item.worktreeKey &&
    typeof location.repoName === 'string' && location.repoName && typeof location.branch === 'string', 'Invalid workspace');
  if (folder === 'decisions') {
    check(decisionId(item.id) === key, 'Invalid filename');
    decisionFields(item);
    check(Number.isFinite(Date.parse(item.createdAt)), 'Invalid creation date');
    choice(item.status, 'status', ['open', 'resolved', 'dismissed', 'superseded']);
    check((item.status === 'open') === (item.resolution === undefined), 'Invalid decision state');
    if (item.status !== 'open') {
      const { chosenOption, resolvedAt, promotionProposal } = item.resolution;
      check(Number.isFinite(Date.parse(resolvedAt)) && (item.status === 'resolved' ?
        item.options.includes(chosenOption) : chosenOption === null), 'Invalid decision resolution');
      choice(promotionProposal, 'promotionProposal', ['none', 'rule', 'skill', 'eval', 'policy']);
    }
  } else {
    check(scope === key && Number.isSafeInteger(item.revision) && item.revision >= 1, 'Invalid revision');
    choice(item.mode, 'mode', ['delivery', 'exploration']);
    if (folder === 'handoffs') {
      check(Number.isFinite(Date.parse(item.updatedAt)), 'Invalid handoff date');
      handoffFields(item);
    } else {
      narrative(item.narrative);
      check(Number.isFinite(Date.parse(location.capturedAt)), 'Invalid capture date');
      amount(location.dirtyFiles, 'dirtyFiles', true);
      check(location.headSha === null || typeof location.headSha === 'string', 'Invalid HEAD');
      check(Array.isArray(location.openDecisionIds), 'Invalid decisions');
      location.openDecisionIds.forEach(decisionId);
      const receipt = location.verification;
      choice(receipt.kind, 'verification', ['none', 'e2e_report', 'course_reviewer']);
      if (receipt.kind === 'none') check(receipt.status === 'unknown', 'Invalid unbound verification');
      if (receipt.kind === 'e2e_report') {
        check(receipt.bindingNote === 'artifact_hash_only_no_git_sha' && typeof receipt.passedAllHardGates === 'boolean' &&
          /^[a-f0-9]{64}$/.test(receipt.artifactHash) && receipt.appId && isAbsolute(receipt.path) &&
          Number.isFinite(Date.parse(receipt.generatedAt)), 'Invalid E2E receipt');
      }
      if (receipt.kind === 'course_reviewer') {
        check(receipt.runId && receipt.mode && isAbsolute(receipt.runDir) &&
          (receipt.verdictHashVerified === true ? receipt.status === 'verified_receipt' && typeof receipt.verdict === 'string' :
            receipt.verdictHashVerified === false && receipt.status === 'integrity_mismatch' && receipt.verdict === null),
        'Invalid review receipt');
      }
    }
  }
  return item;
}
export function scan<K extends Folder>(home: string, folder: K, warnings: string[]): Entities[K][] {
  const items: Entities[K][] = [];
  try {
    for (const file of fs.readdirSync(join(home, folder)).sort()) {
      if (!file.endsWith('.json')) continue;
      try { items.push(entity(home, folder, file.slice(0, -5))); }
      catch { warnings.push('Unreadable or invalid ' + folder + '/' + file); }
    }
  } catch { warnings.push('Cannot scan ' + folder); }
  return items;
}

function previous<K extends Folder>(home: string, folder: K, key: string) {
  try { return entity(home, folder, key); }
  catch (error) { if (code(error) !== 'ENOENT') throw error; }
}

export function update<K extends 'handoffs' | 'cards'>(home: string, folder: K, scope: Scoped, expected: number | undefined,
  build: (previous: Entities[K] | undefined, revision: number, handoff?: Handoff) => Entities[K]) {
  const key = taskKey(scope);
  return withLock(home, key, () => {
    const old = previous(home, folder, key);
    const revision = old?.revision ?? 0;
    check(expected === undefined || expected === revision, 'REVISION_CONFLICT current revision ' + revision);
    const handoff = folder === 'cards' ? previous(home, 'handoffs', key) : undefined;
    const owner = old?.orcaSessionId ?? handoff?.orcaSessionId;
    if (folder === 'cards' && owner) check(scope.orcaSessionId === owner, 'CARD_OWNER_CONFLICT use a distinct taskId');
    const record = build(old, revision + 1, handoff);
    atomic(join(home, folder, key + '.json'), record);
    return record;
  });
}

export function createDecision(home: string, data: Omit<Decision, 'id' | 'status' | 'createdAt'>) {
  const create = () => {
    const createdAt = new Date().toISOString();
    for (let attempt = 0; attempt < 10; attempt++) {
      const id = 'dec-' + createdAt.slice(0, 10).replaceAll('-', '') + '-' + random();
      const item: Decision = { ...data, id, status: 'open', createdAt };
      try {
        fs.writeFileSync(join(home, 'decisions', id + '.json'), JSON.stringify(item) + '\n', privateWrite);
        return item;
      } catch (error) { if (code(error) !== 'EEXIST') throw error; }
    }
    throw new Error('Could not allocate a unique decision ID');
  };
  if (!data.supersedesId) return create();
  const prior = decisionId(data.supersedesId);
  return withLock(home, prior, () => {
    const old = entity(home, 'decisions', prior);
    check(taskKey(old) === taskKey(data), 'Cannot supersede another task');
    const next = create();
    // Publish first. An interrupted replacement must leave the old blocker visible.
    if (old.status === 'open') atomic(join(home, 'decisions', prior + '.json'), {
      ...old, status: 'superseded', resolution: { chosenOption: null, note: 'Superseded by ' + next.id,
        promotionProposal: 'none', resolvedAt: next.createdAt },
    });
    return next;
  });
}

export function decide(home: string, id: string, data: Input) {
  return withLock(home, decisionId(id), () => {
    const old = entity(home, 'decisions', id);
    check(old.status === 'open', 'Decision is terminal and immutable');
    const dismiss = data.dismiss === true;
    check(dismiss !== (data.choice !== undefined), 'Specify exactly one of --choice or --dismiss');
    const selected = dismiss ? null : text(typeof data.choice === 'number' ? String(data.choice) : data.choice, 'choice', 200);
    const chosenOption = selected && /^\d+$/.test(selected) ? old.options[Number(selected) - 1] ?? selected : selected;
    check(dismiss || (chosenOption && old.options.includes(chosenOption)), 'Invalid decision option');
    const promotionProposal = choice(data.promote ?? 'none', 'promote', ['none', 'rule', 'skill', 'eval', 'policy']);
    check(!dismiss || promotionProposal === 'none', 'Cannot promote a dismissal');
    const item: Decision = { ...old, status: dismiss ? 'dismissed' : 'resolved', resolution: {
      chosenOption, note: data.note === undefined ? undefined : text(data.note, 'note', 280),
      promotionProposal, resolvedAt: new Date().toISOString(),
    } };
    atomic(join(home, 'decisions', id + '.json'), item);
    const { orcaSessionId, worktreePath, branch, repoName, taskId } = old;
    return { ...item, resumeTarget: { orcaSessionId, worktreePath, branch, repoName, taskId, decisionId: id,
      suggestedMessage: 'Decision ' + id + ' ' + item.status + (chosenOption ? ' — ' + chosenOption : '') } };
  });
}

export function budget(cards: Card[], decisions: Decision[], handoffs: Handoff[], limit: number) {
  const weights = new Map<string, number>();
  const modes = new Map([...cards, ...handoffs].map(item => [taskKey(item), item.mode]));
  function count(item: Card | Decision, blocking = false) {
    const key = taskKey(item);
    const weight = !blocking && modes.get(key) === 'exploration' ? 0.5 : 1;
    weights.set(key, Math.max(weight, weights.get(key) ?? 0));
  }
  for (const item of cards) if (item.narrative.status === 'ready_for_review') count(item);
  for (const item of decisions) {
    if (item.status === 'open' && item.severity !== 'P2_fyi') count(item, item.severity === 'P0_blocking');
  }
  return { load: [...weights.values()].reduce((n, weight) => n + weight, 0), limit };
}

export function appendMetric(home: string, event: Metric) {
  withLock(home, 'metrics.jsonl', () => {
    const path = join(home, 'metrics.jsonl');
    const existing = fs.lstatSync(path, { throwIfNoEntry: false });
    check(!existing || existing.isFile(), 'Invalid metrics file');
    check(!existing?.size || read(path).endsWith('\n'), 'Truncated metrics tail. Repair before appending.');
    fs.appendFileSync(path, JSON.stringify(event) + '\n', { mode: 0o600 });
  });
}
export function metrics(home: string, warnings: string[]) {
  const latest = new Map<string, Metric>();
  let raw: string;
  try { raw = read(join(home, 'metrics.jsonl')); } catch (error) {
    if (code(error) !== 'ENOENT') warnings.push('Cannot read metrics.jsonl');
    return [];
  }
  const lines = raw.split('\n');
  if (lines.pop()) warnings.push('Truncated metrics.jsonl tail');
  lines.forEach((line, i) => {
    try {
      const data = JSON.parse(line);
      check(data.schemaVersion === 1, 'Invalid schema');
      const event = metricFields(data);
      const prior = latest.get(event.taskId);
      if (!prior || Date.parse(event.recordedAt) >= Date.parse(prior.recordedAt)) latest.set(event.taskId, event);
    } catch { warnings.push('Invalid metrics.jsonl line ' + (i + 1)); }
  });
  return [...latest.values()];
}
