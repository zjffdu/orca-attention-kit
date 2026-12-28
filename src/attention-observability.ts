import {
  cardEvent, check, events, metricRows, scan, taskId, taskKey, text, worktreeKey,
  type AttentionEvent, type Card, type Decision, type Handoff, type Input, type Metric,
} from './attention-store.ts';

type Scope = { taskId: string; worktreeKey: string };
type Task = Scope & {
  taskKey: string; repoName: string; handoff?: Handoff; card?: Card; decisions: Decision[];
  events: AttentionEvent[]; metric: Metric | null;
};

export function indexTasks(handoffs: Handoff[], cards: Card[], decisions: Decision[], stream: AttentionEvent[]) {
  const tasks = new Map<string, Task>();
  function get(scope: Scope, repoName: string) {
    const key = taskKey(scope);
    let task = tasks.get(key);
    if (!task) {
      task = { taskId: scope.taskId, worktreeKey: scope.worktreeKey, taskKey: key, repoName,
        events: [], decisions: [], metric: null };
      tasks.set(key, task);
    }
    return task;
  }
  for (const h of handoffs) get(h, h.repoName).handoff = h;
  for (const c of cards) get(c, c.facts.repoName).card = c;
  for (const d of decisions) get(d, d.repoName).decisions.push(d);
  for (const e of stream) get(e, e.repoName).events.push(e);
  return { tasks, get };
}

// Build the identity index before filtering. Narrowing the view must never resolve an ambiguous legacy row.
export function readTasks(home: string, warnings: string[], filter: Input, cwdKey: string): Task[] {
  const { tasks, get } = indexTasks(scan(home, 'handoffs', warnings), scan(home, 'cards', warnings),
    scan(home, 'decisions', warnings), events(home, warnings));
  const rows = metricRows(home, warnings);
  function metricTask(row: Metric) {
    return row.worktreeKey ? get({ worktreeKey: row.worktreeKey, taskId: row.taskId }, row.repoName) : undefined;
  }
  const exact = rows.map(metricTask);
  const all = [...tasks.values()].sort((a, b) => a.taskKey < b.taskKey ? -1 : a.taskKey > b.taskKey ? 1 : 0);
  const unjoined = new Set<string>();
  for (const [i, row] of rows.entries()) {
    let task = exact[i];
    if (!task) {
      const matches = all.filter(t => t.taskId === row.taskId && t.repoName === row.repoName);
      if (matches.length !== 1) {
        const reason = matches.length ? 'ambiguous' : 'no match';
        unjoined.add('Unjoined legacy metric (' + reason + '): ' + row.repoName + '/' + row.taskId);
        continue;
      }
      task = matches[0];
    }
    if (!task.metric || Date.parse(row.recordedAt) >= Date.parse(task.metric.recordedAt)) task.metric = row;
  }
  warnings.push(...unjoined);
  const repo = filter.repo === undefined ? undefined : text(filter.repo, 'repo', 255);
  const key = filter.worktreeKey === undefined ? undefined : worktreeKey(filter.worktreeKey);
  const id = filter.taskId === undefined ? undefined : taskId(filter.taskId);
  const selected = all.filter(t => (!repo || t.repoName === repo) && (!key || t.worktreeKey === key) && (!id || t.taskId === id));
  if (!id) return selected;
  const local = selected.find(t => t.worktreeKey === cwdKey);
  if (local) return [local];
  check(selected.length, 'Task not found');
  check(selected.length === 1, 'Ambiguous taskId, specify --worktree-key: ' + selected.map(t => t.taskKey).join(', '));
  return selected;
}

export function coverageOf(task: Task) {
  const coverageNotes: string[] = [];
  if (!task.events.length) return { coverage: 'snapshot_only' as const, coverageNotes: ['No recorded events'] };
  const adds = new Set<string>();
  const terminal = new Map<string, string>();
  let handoff = 0, card = 0;
  for (const e of task.events) {
    switch (e.event) {
      case 'handoff.set':
        if (e.data.revision !== handoff + 1) coverageNotes.push('Missing or unordered handoff revision ' + (handoff + 1));
        handoff = e.data.revision;
        break;
      case 'card.update':
        if (e.data.revision !== card + 1) coverageNotes.push('Missing or unordered card revision ' + (card + 1));
        if (e.data.handoffRevision !== (handoff || null)) coverageNotes.push('Missing handoff context for card ' + e.data.revision);
        card = e.data.revision;
        break;
      case 'inbox.add':
        if (terminal.has(e.data.decisionId)) coverageNotes.push('Out-of-order decision creation ' + e.data.decisionId);
        adds.add(e.data.decisionId);
        if (e.data.supersededOpen && e.data.supersedesId) terminal.set(e.data.supersedesId, 'superseded');
        break;
      case 'inbox.decide': terminal.set(e.data.decisionId, e.data.status); break;
    }
  }
  if ((task.handoff?.revision ?? 0) !== handoff) coverageNotes.push('Handoff revision differs from snapshot');
  if ((task.card?.revision ?? 0) !== card) coverageNotes.push('Card revision differs from snapshot');
  for (const d of task.decisions) {
    if (!adds.has(d.id)) coverageNotes.push('Missing decision creation ' + d.id);
    if ((terminal.get(d.id) ?? 'open') !== d.status) coverageNotes.push('Missing or inconsistent decision outcome ' + d.id);
    adds.delete(d.id);
    terminal.delete(d.id);
  }
  for (const id of new Set([...adds, ...terminal.keys()])) coverageNotes.push('Missing decision snapshot ' + id);
  if (task.metric?.worktreeKey && !task.events.some(e => e.event === 'metric.log' && e.ts === task.metric?.recordedAt)) {
    coverageNotes.push('Missing latest metric event');
  }
  return { coverage: coverageNotes.length ? 'partial' as const : 'complete' as const, coverageNotes };
}

const rules = {
  INTEGRITY_MISMATCH: [3, 'critical', 'Review receipt hash mismatch', 'Recheck the manifest and verdict bytes.'],
  EMPTY_BOUNDARY: [1, 'warn', 'Delivery without boundaries', 'State at least one scope boundary.'],
  UNVERIFIED_DONE: [3, 'warn', 'Review or completion without a receipt', 'Bind a disk receipt on handback.'],
  FAILED_COMMAND_RECEIPT: [3, 'warn', 'Verification command failed', 'Fix the failure and attach a passing command receipt.'],
  STALE_COMMAND_RECEIPT: [3, 'warn', 'Command evidence was stale at binding', 'Check workspace support and rerun verify run.'],
  FAILED_REVIEW_VERDICT: [3, 'warn', 'Review did not pass', 'Address the review and attach a passing verdict.'],
  FAILED_E2E_GATES: [3, 'warn', 'E2E hard gates failed', 'Fix failing hard gates and attach a passing report.'],
  UNCHECKED_DONE_WHEN: [3, 'warn', 'Missing acceptance checks', 'Match each doneWhen criterion explicitly.'],
  UNMET_DONE_WHEN: [3, 'warn', 'Unmet or unverified acceptance checks', 'Verify and satisfy each required doneWhen criterion.'],
  MISSING_VERIFY_HINT: [3, 'warn', 'Missing verification hint', 'Supply a short howToVerify step.'],
  REWORK_AFTER_UNVERIFIED: [3, 'warn', 'Rework after unverified review', 'Check evidence before requesting review.'],
  PROMOTION_BACKLOG: [2, 'info', 'Pending promotion proposals', 'Review proposals before applying them.'],
  P0_WAIT_STATS: [2, 'info', 'Blocking decision waits', 'Check aging blockers and response time.'],
} as const;
type Code = keyof typeof rules;
type CardData = Extract<AttentionEvent, { event: 'card.update' }>['data'];
function cardCodes(d: CardData) {
  const codes: Code[] = [];
  if (d.verificationStatus === 'integrity_mismatch') codes.push('INTEGRITY_MISMATCH');
  if (d.status === 'ready_for_review' || d.status === 'done') {
    if (d.verificationKind === 'none') codes.push('UNVERIFIED_DONE');
    if (d.verificationKind === 'e2e_report' && d.verificationPassed === false) codes.push('FAILED_E2E_GATES');
    if (d.verificationKind === 'command_receipt' && !d.verificationPassed) codes.push('FAILED_COMMAND_RECEIPT');
    if (d.verificationStatus === 'stale') codes.push('STALE_COMMAND_RECEIPT');
    if (d.verificationKind === 'course_reviewer' && d.verificationPassed === false) codes.push('FAILED_REVIEW_VERDICT');
    if (d.criteriaUnmatchedCount) codes.push('UNCHECKED_DONE_WHEN');
    if (d.criteriaUnmetCount) codes.push('UNMET_DONE_WHEN');
    if (!d.hasHowToVerify) codes.push('MISSING_VERIFY_HINT');
  }
  return codes;
}
function verified(d: CardData) {
  const receiptOk = d.verificationPassed === true && (d.verificationKind === 'e2e_report' ||
    (d.verificationKind === 'course_reviewer' && d.verificationStatus === 'verified_receipt') ||
    (d.verificationKind === 'command_receipt' && d.verificationStatus === 'matched'));
  return receiptOk && !d.criteriaUnmatchedCount && !d.criteriaUnmetCount;
}

type SpanKind = 'agent_work' | 'human_wait' | 'review_gap' | 'rework' | 'verified_close';
type Span = {
  kind: SpanKind; fromIndex: number; toIndex: number | null; start: string; end: string;
  durationSec: number; offsetPct: number; widthPct: number; clockSkew: boolean; live: boolean;
  anomalyCodes: Code[];
};

export function buildTrace(task: Task, nowMs: number) {
  const coverage = coverageOf(task);
  const current = new Set<Code>(), historical = new Set<Code>();
  const { handoff, card } = task;
  if (handoff?.mode === 'delivery' && !handoff.boundaries.length) current.add('EMPTY_BOUNDARY');
  if (card) for (const code of cardCodes(cardEvent(card, handoff).data)) current.add(code);
  for (const d of task.decisions) {
    if (d.status === 'resolved' && d.resolution?.promotionProposal !== 'none') current.add('PROMOTION_BACKLOG');
  }

  // Append order is causal for revisions. Wall time is used for widths only.
  const spans: Span[] = [];
  const open = new Set<string>();
  let phase: SpanKind | null = null;
  let previous = -1, lastRevision = 0;
  type ReviewOrigin = 'unverified' | 'other' | null;
  let review: ReviewOrigin = null, rework: ReviewOrigin = null, hadRework = false;
  let status: CardData['status'] | undefined;
  let clockSkew = false, totalMs = 0;
  const annotated = task.events.map(e => ({ ...e, anomalyCodes: [] as Code[] }));
  function interval(toIndex: number | null, closing = false) {
    if (previous < 0) return;
    const from = annotated[previous];
    const end = toIndex === null ? new Date(nowMs).toISOString() : annotated[toIndex].ts;
    const delta = Date.parse(end) - Date.parse(from.ts);
    if (delta < 0) clockSkew = true;
    const kind = open.size ? 'human_wait' : phase && closing ? 'verified_close' : phase;
    if (!kind) return;
    const duration = Math.max(0, delta);
    spans.push({ kind, fromIndex: previous, toIndex, start: from.ts, end, durationSec: duration / 1000,
      offsetPct: 0, widthPct: 0, clockSkew: delta < 0, live: toIndex === null, anomalyCodes: from.anomalyCodes });
    totalMs += duration;
  }
  for (const [i, e] of annotated.entries()) {
    if (e.event === 'metric.log') continue;
    interval(i, e.event === 'card.update' && e.data.status === 'done' && status !== 'done' && verified(e.data));
    previous = i;
    switch (e.event) {
      case 'handoff.set':
        if (e.data.mode === 'delivery' && !e.data.boundaryCount) {
          e.anomalyCodes.push('EMPTY_BOUNDARY');
          if (e.data.revision !== handoff?.revision) historical.add('EMPTY_BOUNDARY');
        }
        if (!status) phase = 'agent_work';
        break;
      case 'inbox.add':
        if (e.data.supersededOpen && e.data.supersedesId) open.delete(e.data.supersedesId);
        if (e.data.severity === 'P0_blocking') open.add(e.data.decisionId);
        break;
      case 'inbox.decide':
        open.delete(e.data.decisionId);
        if (e.data.promotionProposal !== 'none') e.anomalyCodes.push('PROMOTION_BACKLOG');
        break;
      case 'card.update': {
        const d = e.data;
        for (const code of cardCodes(d)) {
          e.anomalyCodes.push(code);
          if (d.revision !== card?.revision || !current.has(code)) historical.add(code);
        }
        const gap = d.revision !== lastRevision + 1;
        if (gap || d.status === 'ready_for_review' || d.status === 'done') {
          if (rework === 'unverified') historical.add('REWORK_AFTER_UNVERIFIED');
          review = rework = null;
        }
        lastRevision = d.revision;
        if (d.status === 'ready_for_review' || d.status === 'done') {
          review = d.status === 'ready_for_review' && d.verificationKind === 'none' ? 'unverified' : 'other';
          phase = d.status === 'ready_for_review' ? 'review_gap' : null;
        } else if (d.status === 'in_progress') {
          if (review === 'unverified') e.anomalyCodes.push('REWORK_AFTER_UNVERIFIED');
          if (review) { rework = review; hadRework = true; }
          review = null;
          phase = rework ? 'rework' : 'agent_work';
        } else phase = null;
        status = d.status;
        break;
      }
    }
  }
  if (rework === 'unverified') {
    const active = card?.revision === lastRevision && status === 'in_progress';
    (active ? current : historical).add('REWORK_AFTER_UNVERIFIED');
  }
  if (coverage.coverage === 'complete' && (open.size || status === 'in_progress' || status === 'ready_for_review')) {
    interval(null);
  }
  const totalDurationSec = totalMs / 1000;
  let offset = 0;
  for (const span of spans) {
    span.offsetPct = offset;
    span.widthPct = totalDurationSec ? span.durationSec / totalDurationSec * 100 : 0;
    offset += span.widthPct;
  }
  const anomalyCodes = [...new Set([...current, ...historical])];
  const rsiReasons = [
    ...(hadRework || spans.some(s => s.kind === 'rework') ? ['rework'] : []),
    ...(task.decisions.some(d => d.severity === 'P0_blocking') ? ['p0_blocking'] : []),
    ...anomalyCodes.filter(c => c !== 'PROMOTION_BACKLOG' && c !== 'P0_WAIT_STATS' && c !== 'MISSING_VERIFY_HINT'),
  ];
  return { ...task, ...coverage, events: annotated, spans, clockSkew, totalDurationSec,
    latestStatus: card?.narrative.status ?? status ?? null, eventCount: annotated.length,
    currentCodes: [...current], historicalCodes: [...historical], anomalyCodes,
    rsiSuggested: rsiReasons.length > 0, rsiReasons };
}
export type Trace = ReturnType<typeof buildTrace>;

export function runAudit(traces: Trace[], nowMs: number) {
  const resolved: number[] = [], open: number[] = [];
  const resolvedTasks = new Set<string>(), openTasks = new Set<string>();
  for (const t of traces) for (const d of t.decisions) {
    if (d.severity !== 'P0_blocking') continue;
    const start = Date.parse(d.createdAt);
    if (d.status === 'resolved' && d.resolution) {
      resolved.push(Math.max(0, Date.parse(d.resolution.resolvedAt) - start) / 60000);
      resolvedTasks.add(t.taskKey);
    } else if (d.status === 'open') {
      open.push(Math.max(0, nowMs - start) / 60000);
      openTasks.add(t.taskKey);
    }
  }
  resolved.sort((a, b) => a - b);
  const mid = Math.floor(resolved.length / 2);
  const resolvedMedianMinutes = !resolved.length ? null : resolved.length % 2 ? resolved[mid] :
    (resolved[mid - 1] + resolved[mid]) / 2;
  const openMaxAgeMinutes = open.length ? Math.max(...open) : null;
  const stats = { resolvedCount: resolved.length, resolvedMedianMinutes, openCount: open.length, openMaxAgeMinutes };
  const findings = (Object.keys(rules) as Code[]).map(code => {
    const [gate, level, summary, tuningHint] = rules[code];
    const waits = code === 'P0_WAIT_STATS';
    const currentTasks = waits ? [...openTasks] : traces.filter(t => t.currentCodes.includes(code)).map(t => t.taskKey);
    const historicalTasks = waits ? [...resolvedTasks] : traces.filter(t => t.historicalCodes.includes(code)).map(t => t.taskKey);
    const severity = waits && ((resolvedMedianMinutes ?? 0) > 15 || (openMaxAgeMinutes ?? 0) > 15) ? 'warn' : level;
    return { code, gate, severity, summary, tuningHint, currentCount: currentTasks.length, historicalCount: historicalTasks.length,
      currentTasks, historicalTasks, ...(waits ? stats : {}) };
  });
  return { findings, taskCount: traces.length, p0WaitStats: stats };
}
