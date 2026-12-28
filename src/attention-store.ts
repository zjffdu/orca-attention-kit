import fs from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { commandBinding, isPassingReviewVerdict, pathKey, type CommandReceipt, type Facts,
  type PersistedWorkspace, type Workspace } from './attention-facts.ts';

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
export const worktreeKey = (v: unknown) => id(v, /^[a-f0-9]{16}$/, 'worktreeKey');
export function taskKey(item: { worktreeKey: string; taskId: string }) {
  return worktreeKey(item.worktreeKey) + '--' + taskId(item.taskId);
}
export function handoffFields(data: Input) {
  return { mode: choice(data.mode, 'mode', ['delivery', 'exploration']), goal: text(data.goal, 'goal'),
    boundaries: strings(data.boundaries, 'boundaries', 5, 200),
    escalateWhen: strings(data.escalateWhen, 'escalateWhen', 5, 200), doneWhen: strings(data.doneWhen, 'doneWhen', 5, 200) };
}
export function narrative(data: Input) {
  const { criteriaChecks = [], howToVerify = '' } = data;
  check(Array.isArray(criteriaChecks) && criteriaChecks.length <= 5, 'Invalid criteriaChecks');
  const checks = criteriaChecks.map(item => {
    check(item && typeof item === 'object' && !Array.isArray(item) &&
      Object.keys(item).every(k => ['criterion', 'status', 'evidence'].includes(k)), 'Invalid criteriaChecks entry');
    return { criterion: text(item.criterion, 'criterion', 200),
      status: choice(item.status, 'criteria status', ['met', 'partial', 'unverified']),
      ...(item.evidence === undefined || item.evidence === '' ? {} : { evidence: text(item.evidence, 'evidence', 140) }) };
  });
  check(new Set(checks.map(c => c.criterion)).size === checks.length, 'Duplicate criterion');
  return { status: choice(data.status, 'status', ['in_progress', 'blocked_on_decision', 'ready_for_review', 'paused', 'done']),
    criteriaChecks: checks, howToVerify: howToVerify === '' ? '' : text(howToVerify, 'howToVerify', 140),
    goal: text(data.goal, 'goal', 120), nextActionForHuman: data.nextActionForHuman === '' ? '' :
      text(data.nextActionForHuman, 'nextActionForHuman', 140),
    doneSummary: strings(data.doneSummary, 'doneSummary', 3), risks: strings(data.risks, 'risks', 2),
    claimedChecks: strings(data.claimedChecks, 'claimedChecks', 3) };
}
export function reconcileCriteria(handoff: Handoff | undefined, card: Card) {
  const required = handoff?.doneWhen ?? [];
  const checks = card.narrative.criteriaChecks;
  const matched = required.map(criterion => {
    const match = checks.find(c => c.criterion === criterion);
    return { ...(match ?? { criterion, status: 'unchecked' as const }), extra: false };
  });
  const extra = checks.filter(c => !required.includes(c.criterion)).map(c => ({ ...c, extra: true }));
  return {
    criteriaStatus: [...matched, ...extra],
    unmatchedCount: matched.filter(c => c.status === 'unchecked').length,
    unmetCount: matched.filter(c => c.status === 'partial' || c.status === 'unverified').length,
  };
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
function metricData(data: Input) {
  return { cohort: choice(data.cohort, 'cohort', ['baseline', 'treatment']), size: choice(data.size, 'size', ['S', 'M', 'L']),
    humanMinutes: amount(data.humanMinutes, 'humanMinutes'),
    kitOverheadMinutes: amount(data.kitOverheadMinutes, 'kitOverheadMinutes'),
    unplannedInterrupts: amount(data.unplannedInterrupts, 'unplannedInterrupts', true),
    contextRecoverySec: amount(data.contextRecoverySec, 'contextRecoverySec'),
    reworkCount: amount(data.reworkCount, 'reworkCount', true), escapedDefects: amount(data.escapedDefects, 'escapedDefects', true),
    defectWindowHours: amount(data.defectWindowHours, 'defectWindowHours') };
}
export function metricFields(data: Input) {
  const recordedAt = text(data.recordedAt, 'recordedAt');
  check(Number.isFinite(Date.parse(recordedAt)), 'Invalid recordedAt');
  return { schemaVersion: 1 as const, recordedAt, ...metricData(data), taskId: taskId(data.taskId),
    repoName: text(data.repoName, 'repoName', 255),
    worktreeKey: data.worktreeKey === undefined ? undefined : worktreeKey(data.worktreeKey),
    note: data.note === undefined ? undefined : text(data.note, 'note', 280) };
}
export type Metric = ReturnType<typeof metricFields>;
type Scoped = { schemaVersion: 1; worktreeKey: string; taskId: string; orcaSessionId: string | null };
type Revision = Scoped & { revision: number };
export type Handoff = Revision & PersistedWorkspace & ReturnType<typeof handoffFields> & { updatedAt: string };
export type Card = Revision & { facts: Facts; narrative: ReturnType<typeof narrative>; mode: Handoff['mode'] };
export type Decision = Scoped & PersistedWorkspace & ReturnType<typeof decisionFields> & {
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
  for (const dir of ['', 'handoffs', 'cards', 'decisions', 'receipts', '.locks']) {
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
      Object.assign(item, handoffFields(item));
    } else {
      item.narrative = narrative(item.narrative);
      check(Number.isFinite(Date.parse(location.capturedAt)), 'Invalid capture date');
      amount(location.dirtyFiles, 'dirtyFiles', true);
      check(location.headSha === null || typeof location.headSha === 'string', 'Invalid HEAD');
      check(Array.isArray(location.openDecisionIds), 'Invalid decisions');
      location.openDecisionIds.forEach(decisionId);
      const receipt = location.verification;
      choice(receipt.kind, 'verification', ['none', 'e2e_report', 'course_reviewer', 'command_receipt']);
      if (receipt.kind === 'command_receipt') {
        const { receiptId, receiptBranch, capturedIsGit, capturedWorkspaceSha256, bindingStatus, staleReason, status, ...fields } = receipt;
        const command = { ...fields, id: receiptId, branch: receiptBranch, schemaVersion: 1,
          worktreePath: location.worktreePath, worktreeKey: item.worktreeKey, repoName: location.repoName };
        validateCommand(command);
        check(status === 'verified_receipt' && typeof capturedIsGit === 'boolean' &&
          (capturedWorkspaceSha256 === null || (capturedIsGit && isDigest(capturedWorkspaceSha256))) &&
          (capturedIsGit || (location.headSha === null && !location.dirtyFiles)), 'Invalid capture');
        const binding = commandBinding(command, capturedIsGit, { headSha: location.headSha,
          dirtyFiles: location.dirtyFiles, workspaceSha256: capturedWorkspaceSha256 });
        check(binding.bindingStatus === bindingStatus && binding.staleReason === staleReason, 'Invalid command binding');
      }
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

export function cardEvent(card: Card, handoff?: Handoff) {
  const { revision, mode, facts, narrative } = card;
  const v = facts.verification;
  const criteria = reconcileCriteria(handoff, card);
  return { event: 'card.update', data: { revision, mode, status: narrative.status, headSha: facts.headSha,
    dirtyFiles: facts.dirtyFiles, openDecisionCount: facts.openDecisionIds.length, verificationKind: v.kind,
    verificationStatus: v.kind === 'e2e_report' ? 'artifact_hash_only' :
      v.kind === 'command_receipt' ? v.bindingStatus : v.status,
    verificationPassed: v.kind === 'e2e_report' ? v.passedAllHardGates : v.kind === 'command_receipt' ? v.passed :
      v.kind === 'course_reviewer' && v.verdictHashVerified ? isPassingReviewVerdict(v.verdict) : null,
    claimedChecksCount: narrative.claimedChecks.length, criteriaCheckedCount: narrative.criteriaChecks.length,
    criteriaUnmatchedCount: criteria.unmatchedCount, criteriaUnmetCount: criteria.unmetCount,
    doneWhenCount: handoff?.doneWhen.length ?? 0,
    handoffRevision: handoff?.revision ?? null, hasHowToVerify: !!narrative.howToVerify } } as const;
}

export function update<K extends 'handoffs' | 'cards', P extends ReturnType<typeof eventPayload>>(
  home: string, folder: K, scope: Scoped, expected: number | undefined,
  build: (previous: Entities[K] | undefined, revision: number, handoff?: Handoff) => Entities[K],
  warnings: string[], summarize: (record: Entities[K], handoff?: Handoff) => P) {
  const key = taskKey(scope);
  return withLock(home, key, () => {
    const old = previous(home, folder, key);
    const revision = old?.revision ?? 0;
    check(expected === undefined || expected === revision, 'REVISION_CONFLICT current revision ' + revision);
    const handoff = folder === 'cards' ? previous(home, 'handoffs', key) : undefined;
    const owner = old?.orcaSessionId ?? handoff?.orcaSessionId;
    if (folder === 'cards' && owner) check(scope.orcaSessionId === owner, 'CARD_OWNER_CONFLICT use a distinct taskId');
    const record = build(old, revision + 1, handoff);
    const payload = summarize(record, handoff);
    atomic(join(home, folder, key + '.json'), record);
    const source: Card | Handoff = record;
    if ('facts' in source) appendEvent(home, warnings, source, source.facts.repoName, source.facts.capturedAt, payload);
    else appendEvent(home, warnings, source, source.repoName, source.updatedAt, payload);
    return { record, handoff, payload };
  });
}

export function createDecision(home: string, data: Omit<Decision, 'id' | 'status' | 'createdAt'>, warnings: string[]) {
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
  function log(item: Decision, supersededOpen: boolean) {
    appendEvent(home, warnings, item, item.repoName, item.createdAt, { event: 'inbox.add', data: {
      decisionId: item.id, severity: item.severity, optionCount: item.options.length,
      supersedesId: item.supersedesId ?? null, supersededOpen,
    } });
    return item;
  }
  if (!data.supersedesId) return log(create(), false);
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
    return log(next, old.status === 'open');
  });
}

export function decide(home: string, id: string, data: Input, warnings: string[]) {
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
    const resolvedAt = item.resolution!.resolvedAt;
    appendEvent(home, warnings, item, item.repoName, resolvedAt, { event: 'inbox.decide', data: {
      decisionId: id, severity: item.severity, status: dismiss ? 'dismissed' : 'resolved',
      chosenIndex: chosenOption === null ? null : old.options.indexOf(chosenOption) + 1, promotionProposal,
      waitSec: Math.max(0, Date.parse(resolvedAt) - Date.parse(old.createdAt)) / 1000,
    } });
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

export function appendMetric(home: string, event: Metric, space: Workspace, warnings: string[]) {
  withLock(home, 'metrics.jsonl', () => {
    const path = join(home, 'metrics.jsonl');
    const existing = fs.lstatSync(path, { throwIfNoEntry: false });
    check(!existing || existing.isFile(), 'Invalid metrics file');
    check(!existing?.size || read(path).endsWith('\n'), 'Truncated metrics tail. Repair before appending.');
    fs.appendFileSync(path, JSON.stringify(event) + '\n', { mode: 0o600 });
    appendEvent(home, warnings, { ...space, schemaVersion: 1, taskId: event.taskId }, event.repoName, event.recordedAt,
      { event: 'metric.log', data: metricData(event) });
  });
}
export function metricRows(home: string, warnings: string[]) {
  const rows: Metric[] = [];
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
      rows.push(metricFields(data));
    } catch { warnings.push('Invalid metrics.jsonl line ' + (i + 1)); }
  });
  return rows;
}
export function metrics(home: string, warnings: string[]) {
  const latest = new Map<string, Metric>();
  const keys = new Map<string, string>();
  const ambiguous = new Set<string>();
  for (const row of metricRows(home, warnings)) {
    const prior = latest.get(row.taskId);
    const key = keys.get(row.taskId);
    if ((prior && prior.repoName !== row.repoName) || (key && row.worktreeKey && key !== row.worktreeKey)) {
      ambiguous.add(row.taskId);
    }
    if (row.worktreeKey) keys.set(row.taskId, row.worktreeKey);
    if (!prior || Date.parse(row.recordedAt) >= Date.parse(prior.recordedAt)) latest.set(row.taskId, row);
  }
  for (const task of ambiguous) warnings.push('Ambiguous metric taskId across repos/worktrees: ' + task);
  return [...latest.values()];
}

// Parse into a closed union. Both writers and readers reject unknown fields, including free text.
function object(value: unknown): Input {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected object');
  return value as Input;
}
function count(v: unknown, max = Number.MAX_SAFE_INTEGER, min = 0) {
  const n = amount(v, 'count', true);
  check(n >= min && n <= max, 'Count out of range');
  return n;
}
function flag(v: unknown) {
  check(typeof v === 'boolean', 'Expected boolean');
  return v;
}
function eventPayload(name: unknown, d: Input) {
  const mode = () => choice(d.mode, 'mode', ['delivery', 'exploration']);
  const severity = () => choice(d.severity, 'severity', ['P0_blocking', 'P1_batch', 'P2_fyi']);
  const revision = () => count(d.revision, Number.MAX_SAFE_INTEGER, 1);
  switch (name) {
    case 'handoff.set':
      check(amount(d.budgetLimit, 'limit') > 0, 'Invalid limit');
      return { event: name, data: { revision: revision(), mode: mode(), boundaryCount: count(d.boundaryCount, 5),
        escalateWhenCount: count(d.escalateWhenCount, 5), doneWhenCount: count(d.doneWhenCount, 5),
        budgetLoad: amount(d.budgetLoad, 'load'), budgetLimit: amount(d.budgetLimit, 'limit'), overBudget: flag(d.overBudget) } } as const;
    case 'card.update': {
      const verificationKind = choice(d.verificationKind, 'kind', ['none', 'course_reviewer', 'e2e_report', 'command_receipt']);
      const verificationStatus = choice(d.verificationStatus, 'verificationStatus',
        ['unknown', 'artifact_hash_only', 'verified_receipt', 'integrity_mismatch', 'matched', 'stale', 'non_git']);
      const verificationPassed = d.verificationPassed === null ? null : flag(d.verificationPassed);
      check(verificationKind === 'e2e_report' ? verificationStatus === 'artifact_hash_only' && verificationPassed !== null :
        verificationKind === 'command_receipt' ? ['matched', 'stale', 'non_git'].includes(verificationStatus) && verificationPassed !== null :
        verificationKind === 'none' ? verificationStatus === 'unknown' && verificationPassed === null :
        verificationStatus === 'verified_receipt' || (verificationStatus === 'integrity_mismatch' && verificationPassed === null),
      'Invalid verification');
      const doneWhenCount = count(d.doneWhenCount, 5);
      const criteriaCheckedCount = count(d.criteriaCheckedCount, 5);
      const criteriaUnmatchedCount = count(d.criteriaUnmatchedCount, doneWhenCount);
      const criteriaUnmetCount = d.criteriaUnmetCount === undefined ? undefined :
        count(d.criteriaUnmetCount, Math.min(doneWhenCount - criteriaUnmatchedCount, criteriaCheckedCount));
      return { event: name, data: { revision: revision(), mode: mode(), status: choice(d.status, 'status',
        ['in_progress', 'blocked_on_decision', 'ready_for_review', 'paused', 'done']),
        headSha: d.headSha === null ? null : id(d.headSha, /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/, 'headSha'),
        dirtyFiles: count(d.dirtyFiles), openDecisionCount: count(d.openDecisionCount),
        verificationKind, verificationStatus, verificationPassed, claimedChecksCount: count(d.claimedChecksCount, 3),
        criteriaCheckedCount, criteriaUnmatchedCount,
        ...(criteriaUnmetCount === undefined ? {} : { criteriaUnmetCount }),
        doneWhenCount, handoffRevision: d.handoffRevision === null ? null : count(d.handoffRevision, Number.MAX_SAFE_INTEGER, 1),
        hasHowToVerify: flag(d.hasHowToVerify) } } as const;
    }
    case 'inbox.add':
      check(!d.supersededOpen || d.supersedesId !== null, 'Invalid supersession');
      return { event: name, data: { decisionId: decisionId(d.decisionId), severity: severity(),
        optionCount: count(d.optionCount, 4, d.severity === 'P2_fyi' ? 0 : 2),
        supersedesId: d.supersedesId === null ? null : decisionId(d.supersedesId), supersededOpen: flag(d.supersededOpen) } } as const;
    case 'inbox.decide': {
      const status = choice(d.status, 'status', ['resolved', 'dismissed']);
      check(status === 'resolved' ? d.chosenIndex !== null : d.chosenIndex === null && d.promotionProposal === 'none',
        'Invalid resolution');
      return { event: name, data: { decisionId: decisionId(d.decisionId), severity: severity(), status,
        chosenIndex: d.chosenIndex === null ? null : count(d.chosenIndex, 4, 1),
        promotionProposal: choice(d.promotionProposal, 'promotion', ['none', 'skill', 'rule', 'policy', 'eval']),
        waitSec: amount(d.waitSec, 'waitSec') } } as const;
    }
    case 'metric.log': return { event: name, data: metricData(d) } as const;
    default: throw new Error('Invalid event');
  }
}
function parseEvent(value: unknown) {
  const raw = object(value);
  const data = object(raw.data);
  const payload = eventPayload(raw.event, data);
  const ts = text(raw.ts, 'ts');
  check(raw.schemaVersion === 1 && new Date(ts).toISOString() === ts &&
    Object.keys(raw).length === 8 && Object.keys(data).length === Object.keys(payload.data).length, 'Invalid event shape');
  return { schemaVersion: 1 as const, ts, repoName: text(raw.repoName, 'repoName', 255),
    worktreeKey: worktreeKey(raw.worktreeKey), taskId: taskId(raw.taskId),
    orcaSessionId: raw.orcaSessionId === null ? null : text(raw.orcaSessionId, 'orcaSessionId', 255), ...payload };
}
export type AttentionEvent = ReturnType<typeof parseEvent>;

function appendEvent(home: string, warnings: string[], scope: Scoped, repoName: string, ts: string,
  payload: ReturnType<typeof eventPayload>) {
  try {
    withLock(home, 'events.jsonl', () => {
      const { worktreeKey, taskId, orcaSessionId } = scope;
      const record = parseEvent({ schemaVersion: 1, ts, worktreeKey, taskId, orcaSessionId, repoName, ...payload });
      const path = join(home, 'events.jsonl');
      const existing = fs.lstatSync(path, { throwIfNoEntry: false });
      check(!existing || existing.isFile(), 'Invalid events file');
      const fd = fs.openSync(path, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND | fs.constants.O_NOFOLLOW, 0o600);
      try {
        const stat = fs.fstatSync(fd);
        check(stat.isFile() && stat.nlink === 1 && !(stat.mode & 0o077), 'Unsafe events file');
        if (stat.size) {
          const tail = Buffer.alloc(1);
          fs.readSync(fd, tail, 0, 1, stat.size - 1);
          if (tail[0] !== 10) {
            warnings.push('Truncated events.jsonl line ' + read(path).split('\n').length + '. Event not appended.');
            return;
          }
        }
        fs.writeFileSync(fd, JSON.stringify(record) + '\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    });
  } catch { warnings.push('Primary record saved but could not confirm events.jsonl append for ' + payload.event); }
}

export function events(home: string, warnings: string[]) {
  const records: AttentionEvent[] = [];
  let raw: string;
  try { raw = read(join(home, 'events.jsonl')); } catch (error) {
    if (code(error) !== 'ENOENT') warnings.push('Cannot read events.jsonl');
    return records;
  }
  const lines = raw.split('\n');
  if (lines.pop()) warnings.push('Truncated events.jsonl line ' + (lines.length + 1));
  lines.forEach((line, i) => {
    try { records.push(parseEvent(JSON.parse(line))); }
    catch { warnings.push('Invalid events.jsonl line ' + (i + 1)); }
  });
  return records;
}

const receiptId = (value: unknown) => id(value, /^rcpt-[0-9]{8}-[a-f0-9]{8}$/, 'receiptId');
const isDigest = (value: unknown) => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const commandKeys: (keyof CommandReceipt)[] = [
  'schemaVersion', 'id', 'kind', 'worktreePath', 'worktreeKey', 'repoName', 'branch', 'cwd', 'executable', 'argCount',
  'commandSha256', 'commandSummary', 'startedAt', 'finishedAt', 'durationMs', 'exitCode', 'signal', 'timedOut', 'passed',
  'stdoutBytes', 'stderrBytes', 'outputSha256', 'isGit', 'headSha', 'dirtyFiles', 'workspaceSha256', 'fingerprintComplete',
  'mutatedDuringRun',
];
function commandReceiptDigest(body: Omit<CommandReceipt, 'receiptSha256'>) {
  return createHash('sha256').update(JSON.stringify(body, commandKeys)).digest('hex');
}
function validateCommand(r: CommandReceipt) {
  receiptId(r.id);
  check(r.kind === 'command_receipt' && r.schemaVersion === 1 && Object.keys(r).length === commandKeys.length + 1 &&
    isAbsolute(r.worktreePath) && pathKey(r.worktreePath) === r.worktreeKey && isAbsolute(r.cwd) &&
    r.repoName === text(r.repoName, 'repoName', 255) && r.branch === text(r.branch, 'branch', 4096) &&
    r.executable === text(r.executable, 'executable', 80) && r.commandSummary === text(r.commandSummary, 'commandSummary') &&
    isDigest(r.commandSha256) && isDigest(r.outputSha256) && isDigest(r.receiptSha256) &&
    r.receiptSha256 === commandReceiptDigest(r), 'Invalid command receipt');
  for (const time of [r.startedAt, r.finishedAt]) check(new Date(time).toISOString() === time, 'Invalid command time');
  count(r.durationMs);
  count(r.argCount);
  count(r.dirtyFiles);
  check(count(r.stdoutBytes) + count(r.stderrBytes) <= 16 * 1024 * 1024, 'Invalid output size');
  check((r.exitCode === null || Number.isSafeInteger(r.exitCode) && r.exitCode >= 0) &&
    (r.signal === null || typeof r.signal === 'string' && /^SIG[A-Z0-9]+$/.test(r.signal)) &&
    (r.exitCode === null) !== (r.signal === null) && typeof r.timedOut === 'boolean' &&
    r.passed === (!r.timedOut && r.exitCode === 0 && r.signal === null), 'Invalid command result');
  check(typeof r.isGit === 'boolean' && (r.headSha === null || typeof r.headSha === 'string' &&
    /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(r.headSha)) && (r.workspaceSha256 === null || isDigest(r.workspaceSha256)) &&
    r.fingerprintComplete === (r.workspaceSha256 !== null) && typeof r.mutatedDuringRun === 'boolean' &&
    (!r.mutatedDuringRun || r.fingerprintComplete) && (r.isGit || (!r.fingerprintComplete && !r.headSha && !r.dirtyFiles)),
  'Invalid command workspace');
}

export function saveCommandReceipt(home: string, payload: Omit<CommandReceipt, 'id' | 'receiptSha256'>) {
  const dir = join(home, 'receipts');
  for (let attempt = 0; attempt < 10; attempt++) {
    const id = 'rcpt-' + payload.finishedAt.slice(0, 10).replaceAll('-', '') + '-' + random();
    const body = { ...payload, id };
    const record = { ...body, receiptSha256: commandReceiptDigest(body) };
    validateCommand(record);
    const temp = join(dir, '.' + id + '.tmp.' + process.pid + '.' + random());
    const fd = fs.openSync(temp, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, JSON.stringify(record) + '\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      fs.linkSync(temp, join(dir, id + '.json'));
      return record;
    } catch (error) {
      if (code(error) !== 'EEXIST') throw error;
    } finally { fs.unlinkSync(temp); }
  }
  throw new Error('Could not allocate a unique receipt ID');
}

export function loadCommandReceipt(home: string, rawId: string): CommandReceipt {
  const id = receiptId(rawId);
  const fd = fs.openSync(join(home, 'receipts', id + '.json'),
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    const st = fs.fstatSync(fd);
    check(st.isFile() && st.nlink === 1 && !(st.mode & 0o077) && st.size <= 65536, 'Unsafe command receipt');
    let record: CommandReceipt;
    try { record = JSON.parse(fs.readFileSync(fd, 'utf8')); } catch { throw new Error('Malformed command receipt'); }
    check(record?.id === id, 'Command receipt ID mismatch');
    validateCommand(record);
    return record;
  } finally { fs.closeSync(fd); }
}
