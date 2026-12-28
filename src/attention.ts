import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { collectFacts, liveGit, liveSnapshot, persistedWorkspace, receiptText, runVerifiedCommand, workspace, workspaceState } from './attention-facts.ts';
import { buildTrace, coverageOf, indexTasks, readTasks, runAudit } from './attention-observability.ts';
import { publishVisual, renderStudio } from './attention-render.ts';
import {
  amount, appendMetric, budget, cardEvent, check, createDecision, decide, decisionFields, decisionId, events, handoffFields,
  loadCommandReceipt, metricFields, metrics, saveCommandReceipt, narrative, reconcileCriteria, scan, storeHome, taskId, taskKey, text, update,
  type Card, type Decision, type Handoff, type Input, type Metric,
} from './attention-store.ts';

const commands: Record<string, string> = {
  status: 'repo all wip-limit',
  trace: 'repo task worktree-key',
  audit: 'repo task worktree-key',
  render: 'repo task worktree-key all wip-limit out title',
  'verify run': 'timeout-ms label',
  'handoff set': 'stdin task goal mode boundary escalate done expected-revision wip-limit',
  'handoff show': 'task',
  'card update': 'stdin task goal status done next risk claimed-check how-to-verify e2e-report review-run command-receipt expected-revision',
  'card show': 'task',
  'inbox add': 'stdin task title question severity option recommend rationale impact supersedes-id',
  'inbox list': 'repo all task',
  'inbox show': '',
  'inbox decide': 'stdin choice note promote dismiss',
  'metric log': 'stdin task cohort size human-min overhead-min interrupts recovery-sec rework escaped defect-window-hours note',
  'metric summary': '',
};
const aliases: Record<string, string> = {
  task: 'taskId', boundary: 'boundaries', escalate: 'escalateWhen', next: 'nextActionForHuman',
  risk: 'risks', 'claimed-check': 'claimedChecks', option: 'options', recommend: 'recommendedOption',
  impact: 'impactScope', 'human-min': 'humanMinutes', 'overhead-min': 'kitOverheadMinutes',
  interrupts: 'unplannedInterrupts', 'recovery-sec': 'contextRecoverySec', rework: 'reworkCount', escaped: 'escapedDefects',
};
const numbers = ['human-min', 'overhead-min', 'interrupts', 'recovery-sec', 'rework', 'escaped',
  'defect-window-hours', 'expected-revision', 'wip-limit', 'timeout-ms'];
function parse(args: string[], stdin?: string) {
  const words = Object.hasOwn(commands, args[0]) ? 1 : 2;
  const command = args.slice(0, words).join(' ');
  check(Object.hasOwn(commands, command), 'Expected attention ' + Object.keys(commands).join(', '));
  const options: NonNullable<ParseArgsConfig['options']> = {};
  const fields = new Map<string, string>();
  for (const flag of ('cwd json no-orca ' + commands[command]).trim().split(' ')) {
    options[flag] = { type: ['no-orca', 'stdin', 'all', 'json', 'dismiss'].includes(flag) ? 'boolean' : 'string',
      multiple: ['boundary', 'escalate', 'done', 'risk', 'option', 'claimed-check'].includes(flag) };
    const key = flag === 'done' ? (command === 'handoff set' ? 'doneWhen' : 'doneSummary') :
      aliases[flag] ?? flag.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
    fields.set(flag, key);
  }
  const verify = command === 'verify run';
  const separator = verify ? args.indexOf('--', words) : args.length;
  check(!verify || separator >= words, 'Expected -- before command');
  const argv = args.slice(separator + 1);
  const { positionals, values } = parseArgs({ args: args.slice(words, separator), options, allowPositionals: !verify });
  const needsId = command === 'inbox show' || command === 'inbox decide';
  check(positionals.length === (needsId ? 1 : 0), 'Invalid arguments for ' + command);
  const data: Input = {};
  if (values.stdin) {
    let obj: Input;
    try { obj = JSON.parse(stdin ?? readFileSync(0, 'utf8')); }
    catch { throw new Error('Invalid --stdin JSON'); }
    check(obj && typeof obj === 'object' && !Array.isArray(obj), 'Expected JSON object');
    if (command === 'card update' && Object.hasOwn(obj, 'narrative')) {
      check(obj.narrative && typeof obj.narrative === 'object' && !Array.isArray(obj.narrative), 'Invalid narrative');
      const { narrative, ...rest } = obj;
      obj = { ...narrative, ...rest };
    }
    const allowed = new Set([...fields.values()].filter(k => !['stdin', 'json', 'cwd'].includes(k)));
    if (command === 'card update') allowed.add('criteriaChecks');
    for (const [key, value] of Object.entries(obj)) {
      check(allowed.has(key), 'Unknown input field: ' + key);
      data[key] = value;
    }
  }
  for (const [name, value] of Object.entries(values)) {
    if (numbers.includes(name)) check(typeof value === 'string' && value.trim(), 'Invalid ' + name);
    data[fields.get(name)!] = numbers.includes(name) ? Number(value) : value;
  }
  if ('dismiss' in data) check(typeof data.dismiss === 'boolean', 'Invalid dismiss');
  if ('noOrca' in data) check(typeof data.noOrca === 'boolean', 'Invalid noOrca');
  return { command, data, argv, id: needsId ? decisionId(positionals[0]) : '', cwd: resolve(String(values.cwd ?? process.cwd())) };
}

function median(values: number[]) {
  if (!values.length) return null;
  values.sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  return values.length % 2 ? values[mid] : (values[mid - 1] + values[mid]) / 2;
}
function cohort(rows: Metric[]) {
  const fields = ['humanMinutes', 'kitOverheadMinutes', 'unplannedInterrupts', 'contextRecoverySec',
    'reworkCount', 'escapedDefects'] as const;
  const medians = Object.fromEntries(fields.map(field => [field, median(rows.map(r => r[field]))]));
  return { count: rows.length, medians, totalMedian: median(rows.map(r => r.humanMinutes + r.kitOverheadMinutes)),
    sizes: ['S', 'M', 'L'].map(size => rows.filter(r => r.size === size).length) };
}
function summary(events: Metric[], incomplete: boolean) {
  const before = events.filter(e => e.cohort === 'baseline');
  const after = events.filter(e => e.cohort === 'treatment');
  const baseline = cohort(before), treatment = cohort(after);
  const netHumanMinutesSaved = baseline.medians.humanMinutes === null || treatment.totalMedian === null ?
    null : baseline.medians.humanMinutes - treatment.totalMedian;
  const matched = baseline.sizes.every((n, i) => n === treatment.sizes[i]) && events.every(e => e.defectWindowHours === 48);
  // Medians alone would hide one new escaped defect in a five-task pilot.
  const qualityNonRegression = !before.length || !after.length ? null :
    (['reworkCount', 'escapedDefects'] as const).every(field =>
      treatment.medians[field]! <= baseline.medians[field]! &&
      after.reduce((sum, row) => sum + row[field], 0) / after.length <=
      before.reduce((sum, row) => sum + row[field], 0) / before.length);
  const verdict = Math.min(before.length, after.length) < 5 ? 'insufficient_sample' :
    incomplete ? 'incomplete' : !matched ? 'unmatched_sample' : !qualityNonRegression ? 'quality_regression' :
    netHumanMinutesSaved! > 0 ? 'net_savings' : 'no_net_savings';
  return { baseline, treatment, matched, netHumanMinutesSaved, qualityNonRegression, verdict };
}

function openIds(decisions: Decision[], scope: { worktreeKey: string; taskId: string }) {
  return decisions.filter(d => d.status === 'open' && d.worktreeKey === scope.worktreeKey &&
    (scope.taskId === 'main' || scope.taskId === d.taskId)).map(d => d.id);
}
function overlay(cards: Card[], decisions: Decision[], handoffs: Handoff[], warnings: string[]) {
  const fingerprints = new Map<string, string | null>();
  const cache = new Map<string, ReturnType<typeof liveSnapshot>>();
  const byTask = new Map(handoffs.map(h => [taskKey(h), h]));
  return cards.map(card => {
    const path = card.facts.worktreePath;
    const receipt = card.facts.verification;
    if (receipt.kind === 'course_reviewer' && !receipt.verdictHashVerified) {
      warnings.push('Review integrity_mismatch for ' + taskKey(card));
    }
    if (!cache.has(path)) {
      try { cache.set(path, liveSnapshot(path)); }
      catch { warnings.push('Cannot refresh Git for ' + path); cache.set(path, null); }
    }
    let contentDrift: 'changed' | 'unchanged' | 'unavailable' | undefined;
    if (receipt.kind === 'command_receipt' && receipt.capturedWorkspaceSha256 !== null) {
      if (!fingerprints.has(path)) {
        try { fingerprints.set(path, cache.get(path)?.isGit ? workspaceState(path, true).workspaceSha256 : null); }
        catch { warnings.push('Cannot fingerprint ' + path); fingerprints.set(path, null); }
      }
      const live = fingerprints.get(path);
      contentDrift = !live ? 'unavailable' : live === receipt.capturedWorkspaceSha256 ? 'unchanged' : 'changed';
    }
    const liveOpenDecisionIds = openIds(decisions, card);
    return { ...card, taskKey: taskKey(card), ...reconcileCriteria(byTask.get(taskKey(card)), card),
      facts: { ...card.facts, openDecisionIds: liveOpenDecisionIds },
      liveGit: { ...liveGit(card.facts, cache.get(path)!), contentDrift }, liveOpenDecisionIds };
  });
}
export type LiveCard = ReturnType<typeof overlay>[number];
function cardLine(card: LiveCard) {
  // A dirty-file count cannot establish whether the same files changed since capture.
  const drift = card.liveGit.drift !== 'stale_dirty' ? card.liveGit.drift.toUpperCase() :
    !card.facts.dirtyFiles ? 'DIRTY_SINCE_CARD' :
    card.facts.dirtyFiles !== card.liveGit.dirtyFiles ? 'DIRTY_COUNT_CHANGED' :
    card.liveGit.contentDrift === 'changed' ? 'DIRTY_CONTENT_CHANGED' :
    card.liveGit.contentDrift === 'unavailable' ? 'DIRTY_CONTENT_UNAVAILABLE' : 'DIRTY_AT_CAPTURE';
  return '[' + drift + '] ' + [card.facts.repoName, card.taskId, card.mode, card.narrative.status,
    card.narrative.goal, 'open=' + card.liveOpenDecisionIds.length].join(' · ');
}
function renderCard(card: LiveCard) {
  const { facts, narrative: agent, liveGit } = card;
  const v = facts.verification;
  const receipt = v.kind === 'e2e_report' ? v.appId + ' hard gates=' + v.passedAllHardGates + ' ' + v.bindingNote :
    v.kind === 'none' ? 'unknown' : receiptText(v);
  return [cardLine(card), '[Captured Git] ' + facts.branch + ' HEAD=' + (facts.headSha ?? 'unknown'),
    '[Live Git] HEAD=' + (liveGit.headSha ?? 'unknown') +
    ' dirty=' + liveGit.dirtyFiles + ' revision=' + card.revision, 'Open decisions: ' + card.liveOpenDecisionIds.join(', '),
    '[Captured receipt] ' + receipt, '[Agent Summary] ' + agent.goal, ...agent.doneSummary,
    ...(card.criteriaStatus.length ? ['[Criteria (self-reported)]', ...card.criteriaStatus.map(c =>
      '- [' + c.status + '] ' + c.criterion + (c.extra ? ' (extra)' : '') +
        ('evidence' in c && c.evidence ? ' — ' + c.evidence : ''))] : []),
    ...(agent.howToVerify ? ['[How to verify] ' + agent.howToVerify] : []),
    ...agent.risks.map(s => 'Risk: ' + s), ...agent.claimedChecks.map(s => '[Unverified claim] ' + s),
    'Next: ' + agent.nextActionForHuman].join('\n');
}
function decisionLine(d: Decision) {
  return [d.severity, d.id, d.repoName, d.taskId, d.status, d.title].join(' · ');
}
function limitFor(data: Input) {
  const limit = amount(data.wipLimit ?? Number(process.env.ATTENTION_WIP_LIMIT ?? 3), 'wip-limit');
  check(limit > 0, 'Expected a positive WIP limit');
  return limit;
}

export function attention(args: string[], stdin?: string): string {
  const { command, data, argv, id, cwd } = parse(args, stdin);
  const home = storeHome();
  const warnings: string[] = [];
  function render(value: object, body = JSON.stringify(value, null, 2)) {
    const integrity = warnings.length ? 'incomplete' : 'complete';
    if (data.json) return JSON.stringify({ ...value, integrity, warnings });
    return (warnings.length ? '⚠ INCOMPLETE — ' + warnings.join(' | ') + '\n' : '') + body;
  }
  if (command === 'verify run') {
    const label = data.label === undefined ? undefined : text(data.label, 'label', 80);
    const payload = runVerifiedCommand(cwd, workspace(cwd), argv, amount(data.timeoutMs ?? 300000, 'timeout-ms', true), label);
    const result = saveCommandReceipt(home, payload);
    return render(result, result.id + ' · ' + result.commandSummary + (result.passed ? ' passed' : ' failed'));
  }
  if (command === 'metric summary') {
    const events = metrics(home, warnings);
    const result = summary(events, !!warnings.length);
    return render(result, [result.verdict, 'Net human minutes saved: ' + (result.netHumanMinutesSaved ?? 'unknown'),
      'Quality non-regression: ' + (result.qualityNonRegression ?? 'unknown'),
      ...(['baseline', 'treatment'] as const).map(k => k + ' n=' + result[k].count + ' ' + JSON.stringify(result[k].medians))].join('\n'));
  }
  if (command === 'metric log') {
    const space = workspace(cwd);
    const event = metricFields({ taskId: 'main', kitOverheadMinutes: 0, unplannedInterrupts: 0, contextRecoverySec: 0,
      reworkCount: 0, escapedDefects: 0, defectWindowHours: 48, size: 'M', ...data,
      recordedAt: new Date().toISOString(), repoName: space.repoName, worktreeKey: space.worktreeKey });
    appendMetric(home, event, space, warnings);
    return render(event, 'Logged ' + event.cohort + ' ' + event.taskId);
  }
  if (command === 'inbox decide') {
    const result = decide(home, id, data, warnings);
    return render(result, decisionLine(result) + '\nresumeTarget: ' + JSON.stringify(result.resumeTarget));
  }
  if (command === 'inbox add') {
    const result = createDecision(home, { schemaVersion: 1, ...persistedWorkspace(workspace(cwd)),
      taskId: taskId(data.taskId === undefined ? 'main' : data.taskId), ...decisionFields(data) }, warnings);
    return render(result, decisionLine(result));
  }
  if (command === 'trace' || command === 'audit' || command === 'render') {
    const nowMs = Date.now();
    const tasks = readTasks(home, warnings, data, workspace(cwd).worktreeKey);
    const traces = tasks.map(task => buildTrace(task, nowMs));
    for (const t of traces) {
      if (t.coverage === 'partial') warnings.push('Partial trace ' + t.taskKey + ': ' + t.coverageNotes.join(', '));
    }
    if (command === 'render') {
      const decisions = tasks.flatMap(t => t.decisions);
      const handoffs = tasks.flatMap(t => t.handoff ?? []);
      const cards = overlay(tasks.flatMap(t => t.card ?? []), decisions, handoffs, warnings);
      const { html, ...metadata } = renderStudio({ nowMs, traces, cards, audit: runAudit(traces, nowMs),
        budget: budget(cards, decisions, handoffs, limitFor(data)), all: data.all === true, warnings,
        title: data.title === undefined ? 'Trace Studio' : text(data.title, 'title') });
      if (data.out === undefined) return data.json ? JSON.stringify({ ...metadata, html }) : html;
      const out = text(data.out, 'out', 4096);
      check(out === data.out, 'Invalid output path');
      const path = publishVisual(cwd, home, out, html);
      return data.json ? JSON.stringify({ ...metadata, path }) :
        [path, metadata.bytes + ' bytes', metadata.integrity, ...(metadata.truncated ? ['history trimmed'] : [])].join(' · ');
    }
    if (command === 'audit') {
      const audit = runAudit(traces, nowMs);
      const waits = audit.p0WaitStats;
      const hits = audit.findings.filter(f => f.currentCount || f.historicalCount);
      return render(audit, [...hits.map(f => [f.severity, f.code, 'current=' + f.currentCount,
        'historical=' + f.historicalCount, f.tuningHint].join(' · ')),
      'P0 resolved=' + waits.resolvedCount + ' median(min)=' + (waits.resolvedMedianMinutes ?? 'n/a') +
        ' open=' + waits.openCount + ' max age(min)=' + (waits.openMaxAgeMinutes ?? 'n/a')].join('\n'));
    }
    const list = traces.map(({ taskKey, repoName, taskId, worktreeKey, eventCount, coverage, coverageNotes,
      latestStatus, totalDurationSec, anomalyCodes }) => ({ taskKey, repoName, taskId, worktreeKey, eventCount,
      coverage, coverageNotes, latestStatus, totalDurationSec, anomalyCodes }));
    const lines = list.map(t => [t.repoName, t.taskKey, t.coverage, t.latestStatus ?? 'unknown',
      t.eventCount + ' events', t.totalDurationSec + 's', ...t.anomalyCodes].join(' · '));
    if (!data.taskId) return render({ tasks: list }, lines.join('\n') || 'No matching tasks');
    const trace = traces[0];
    const [card] = overlay(trace.card ? [trace.card] : [], trace.decisions, trace.handoff ? [trace.handoff] : [], warnings);
    for (const span of trace.spans) lines.push([span.start, span.kind, span.durationSec + 's',
      ...(span.clockSkew ? ['clock skew'] : []), ...span.anomalyCodes].join(' · '));
    if (card) lines.push(renderCard(card));
    if (trace.rsiSuggested) lines.push('[RSI suggested] ' + trace.rsiReasons.join(', '));
    return render({ ...trace, card }, lines.join('\n'));
  }

  const decisions = scan(home, 'decisions', warnings).filter(d => !data.repo || data.repo === d.repoName)
    .sort((a, b) => a.severity.localeCompare(b.severity) || a.createdAt.localeCompare(b.createdAt));
  if (command === 'inbox list') {
    const task = data.taskId === undefined ? undefined : taskId(data.taskId);
    const list = decisions.filter(d => (data.all || d.status === 'open') && (!task || task === d.taskId));
    return render({ decisions: list }, list.map(decisionLine).join('\n') || 'No matching decisions');
  }
  if (command === 'inbox show') {
    const item = decisions.find(d => d.id === id);
    if (!item && warnings.length) return render({ decision: null }, 'Decision unavailable');
    check(item, 'Decision not found');
    return render(item);
  }
  const cards = scan(home, 'cards', warnings).filter(c => !data.repo || data.repo === c.facts.repoName);
  const handoffs = scan(home, 'handoffs', warnings).filter(h => !data.repo || data.repo === h.repoName);
  if (command === 'status') {
    metrics(home, warnings);
    const beforeEvents = warnings.length;
    const stream = events(home, warnings);
    if (warnings.length === beforeEvents) {
      const selected = stream.filter(e => !data.repo || data.repo === e.repoName);
      for (const task of indexTasks(handoffs, cards, decisions, selected).tasks.values()) {
        const { coverage, coverageNotes } = coverageOf(task);
        if (coverage === 'partial') warnings.push('Partial trace ' + task.taskKey + ': ' + coverageNotes.join(', '));
      }
    }
    const meter = budget(cards, decisions, handoffs, limitFor(data));
    const active = decisions.filter(d => data.all || (d.status === 'open' && d.severity !== 'P2_fyi'));
    const live = overlay(cards, decisions, handoffs, warnings).filter(c => data.all || c.narrative.status === 'ready_for_review');
    return render({ budget: meter, decisions: active, cards: live },
      ['Budget ' + meter.load + '/' + meter.limit, ...active.map(decisionLine), ...live.map(cardLine)].join('\n'));
  }

  const space = workspace(cwd);
  const { worktreeKey, orcaSessionId } = space;
  const scope = { schemaVersion: 1 as const, taskId: taskId(data.taskId === undefined ? 'main' : data.taskId), worktreeKey, orcaSessionId };
  const key = taskKey(scope);
  const handoff = handoffs.find(h => taskKey(h) === key);
  const expected = data.expectedRevision === undefined ? undefined : amount(data.expectedRevision, 'expectedRevision', true);
  if (command === 'handoff show') {
    if (!handoff && warnings.length) return render({ handoff: null }, 'Handoff unavailable');
    check(handoff, 'Handoff not found');
    return render(handoff);
  }
  if (command === 'handoff set') {
    const limit = limitFor(data);
    const { record: result, payload } = update(home, 'handoffs', scope, expected, (old, revision) => ({
      ...scope, ...persistedWorkspace(space), revision, updatedAt: new Date().toISOString(),
      ...handoffFields({ mode: 'delivery', boundaries: [], escalateWhen: [], doneWhen: [], ...old, ...data }),
    }), warnings, h => {
      const meter = budget(cards, decisions, [...handoffs, h], limit);
      return { event: 'handoff.set', data: { revision: h.revision, mode: h.mode, boundaryCount: h.boundaries.length,
        escalateWhenCount: h.escalateWhen.length, doneWhenCount: h.doneWhen.length, budgetLoad: meter.load,
        budgetLimit: limit, overBudget: meter.load >= limit } };
    });
    const meter = { load: payload.data.budgetLoad, limit };
    const budgetWarning = result.mode === 'delivery' && payload.data.overBudget ? 'OVER_BUDGET ' + meter.load + '/' + limit : null;
    return render({ ...result, budget: meter, budgetWarning },
      (budgetWarning ? budgetWarning + '\n' : '') + result.mode + ' ' + result.taskId + ' r' + result.revision + ' ' + result.goal);
  }
  if (command === 'card show') {
    const item = cards.find(c => taskKey(c) === key);
    if (!item && warnings.length) return render({ card: null }, 'Card unavailable');
    check(item, 'Card not found');
    const [live] = overlay([item], decisions, handoffs, warnings);
    return render(live, renderCard(live));
  }
  const path = (key: string) => data[key] === undefined ? undefined : text(data[key], key, 4096);
  const { record: result, handoff: capturedHandoff } = update(home, 'cards', scope, expected, (old, revision, currentHandoff) => {
    const e2e = path('e2eReport'), review = path('reviewRun'), receiptId = path('commandReceipt');
    check([e2e, review, receiptId].filter(Boolean).length <= 1, 'Bind only one receipt');
    const receipt = receiptId ? loadCommandReceipt(home, receiptId) : undefined;
    if (receipt) check(receipt.worktreeKey === worktreeKey, 'Command receipt belongs to another worktree');
    const facts = collectFacts(cwd, space, openIds(decisions, scope), data.noOrca === true, e2e, review, receipt);
    return { ...scope, revision, mode: currentHandoff?.mode ?? 'delivery', facts,
      narrative: narrative({ goal: currentHandoff?.goal.slice(0, 120), status: 'in_progress', doneSummary: [], risks: [],
        nextActionForHuman: '', ...old?.narrative, claimedChecks: [], ...data }) };
  }, warnings, cardEvent);
  const [live] = overlay([result], decisions, capturedHandoff ? [capturedHandoff] : [], warnings);
  if (result.narrative.status === 'done') {
    const doneTrace = buildTrace({
      taskId: scope.taskId, worktreeKey, taskKey: key, repoName: result.facts.repoName,
      handoff: capturedHandoff, card: result,
      decisions: decisions.filter(d => taskKey(d) === key),
      events: events(home, []).filter(e => taskKey(e) === key),
      metric: null,
    }, Date.now());
    const { rsiSuggested, rsiReasons } = doneTrace;
    const textBody = renderCard(live) + (rsiSuggested ? '\n[RSI suggested] ' + rsiReasons.join(', ') : '');
    return render({ ...live, rsiSuggested, rsiReasons }, textBody);
  }
  return render(live, renderCard(live));
}
