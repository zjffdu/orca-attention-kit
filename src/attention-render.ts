import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { receiptText } from './attention-facts.ts';
import { check } from './attention-store.ts';
import type { LiveCard } from './attention.ts';
import type { Trace, runAudit } from './attention-observability.ts';

export function publishVisual(cwd: string, home: string, out: string, html: string) {
  const path = resolve(cwd, out);
  const name = basename(path);
  check(/^[A-Za-z0-9][A-Za-z0-9._-]*\.html$/.test(name), 'Invalid visual filename. Use a fresh .html basename.');
  const parent = dirname(path);
  const stat = fs.lstatSync(parent);
  check(stat.isDirectory() && !stat.isSymbolicLink(), 'Unsafe visual parent directory');
  const dir = fs.realpathSync(parent);
  const fromStore = relative(fs.realpathSync(home), dir);
  check(fromStore === '..' || fromStore.startsWith('..' + sep), 'Cannot publish visuals inside the attention store');
  const temp = join(dir, '.attention-' + randomUUID() + '.tmp');
  const fd = fs.openSync(temp, 'wx', 0o600);
  try {
    try { fs.writeFileSync(fd, html); } finally { fs.closeSync(fd); }
    // link is atomic and refuses even a dangling symlink at the destination.
    fs.linkSync(temp, join(dir, name));
  } finally { fs.unlinkSync(temp); }
  return path;
}

type StudioInput = {
  nowMs: number; traces: Trace[]; cards: LiveCard[]; audit: ReturnType<typeof runAudit>;
  budget: { load: number; limit: number }; warnings: string[]; all: boolean; title: string;
};

function projectCard(card: LiveCard) {
  const { narrative, facts, liveGit, criteriaStatus } = card;
  const v = facts.verification;
  const receipt = v.kind === 'none' ? 'Unknown · no disk receipt' : v.kind === 'e2e_report' ?
    'E2E · hard gates ' + (v.passedAllHardGates ? 'passed' : 'failed') + ' · artifact hash only, no Git SHA' :
    receiptText(v);
  return { receipt, liveGit, dirtyAtCapture: facts.dirtyFiles, capturedHead: facts.headSha, branch: facts.branch,
    criteriaStatus, howToVerify: narrative.howToVerify, claims: narrative.claimedChecks,
    summary: narrative.doneSummary, risks: narrative.risks, next: narrative.nextActionForHuman };
}

function project(input: StudioInput) {
  const { nowMs, traces, cards, audit, budget, warnings, title, all } = input;
  const live = new Map(cards.map(c => [c.taskKey, c]));
  const decisions = traces.flatMap(t => t.decisions.map(d => ({ ...d, taskKey: t.taskKey })))
    .sort((a, b) => a.severity.localeCompare(b.severity) || a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
  const pending = decisions.filter(d => d.status === 'open' && d.severity !== 'P2_fyi')
    .map(({ id, taskKey, title, question, options, recommendedOption, severity, rationale, impactScope, createdAt }) =>
      ({ id, taskKey, title, question, options, recommendedOption, severity, rationale, impactScope,
        ageSec: Math.max(0, nowMs - Date.parse(createdAt)) / 1000 }));
  const archive = all ? decisions.filter(d => d.status !== 'open' || d.severity === 'P2_fyi')
    .map(({ id, status, severity, title, taskKey }) => ({ id, status, severity, title, taskKey })) : [];
  const tasks = traces.map(t => {
    const card = live.get(t.taskKey);
    const active = t.decisions.some(d => d.status === 'open' && d.severity !== 'P2_fyi') ||
      ['in_progress', 'blocked_on_decision', 'ready_for_review'].includes(t.latestStatus ?? '');
    const updated = t.events.at(-1)?.ts ?? card?.facts.capturedAt ?? t.handoff?.updatedAt ?? t.metric?.recordedAt ?? '';
    return { taskKey: t.taskKey, taskId: t.taskId, repoName: t.repoName, active, updated,
      goal: card?.narrative.goal ?? t.handoff?.goal, mode: card?.mode ?? t.handoff?.mode,
      status: t.latestStatus, coverage: t.coverage, coverageNotes: t.coverageNotes, clockSkew: t.clockSkew,
      eventCount: t.eventCount, duration: t.totalDurationSec, card: card && projectCard(card),
      events: t.events.map(({ ts, event, data, anomalyCodes }) => ({ ts, event, data, anomalyCodes })),
      spans: t.spans.map(({ kind, fromIndex, toIndex, durationSec, widthPct, offsetPct, clockSkew, live }) =>
        ({ kind, fromIndex, toIndex, durationSec, widthPct, offsetPct, clockSkew, live })),
    };
  }).sort((a, b) => Number(b.active) - Number(a.active) || b.updated.localeCompare(a.updated));
  const defaultTaskKey = pending[0]?.taskKey ?? tasks.find(t => t.status === 'ready_for_review')?.taskKey ?? tasks[0]?.taskKey ?? null;
  const findingCount = audit.findings.filter(f => f.currentCount || f.historicalCount).length;
  const metadata = { integrity: warnings.length ? 'incomplete' : 'complete', warnings, truncated: false,
    defaultTaskKey, taskCount: tasks.length, openDecisionCount: pending.length, findingCount };
  return { ...metadata, title, generatedAt: new Date(nowMs).toISOString(), budget, pending, archive, tasks,
    findings: audit.findings, waits: audit.p0WaitStats };
}
type RenderViewModel = ReturnType<typeof project>;

function embeddedJson(value: unknown) {
  // Escape slashes too so Orca cannot interpret user text as local image references.
  return JSON.stringify(value).replace(/[<>&/\u2028\u2029]/g, ch => '\\u' + ch.charCodeAt(0).toString(16).padStart(4, '0'));
}

function documentFor(view: RenderViewModel) {
  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title id="ak-title">Trace Studio</title><style>${css}</style></head>
<body><main id="studio"></main>
<script id="ak-data" type="application/json">${embeddedJson(view)}</script>
<script>${client}</script>
</body></html>`;
  return { html, bytes: Buffer.byteLength(html, 'utf8') };
}

export function renderStudio(input: StudioInput) {
  const view = project(input);
  const limit = 512 * 1024;
  let page = documentFor(view);
  if (page.bytes >= limit) {
    view.truncated = true;
    // Preserve identities, snapshots, pending decisions and audit counts. Drop the oldest
    // inactive event histories as whole units so every remaining span index stays valid.
    let excess = page.bytes - limit + 1;
    for (let i = view.tasks.length - 1; i >= 0 && excess > 0; i--) {
      const task = view.tasks[i];
      if (task.active || !task.events.length) continue;
      // Only the two empty arrays remain. Avoid re-encoding the whole document per task.
      excess -= Buffer.byteLength(embeddedJson(task.events)) + Buffer.byteLength(embeddedJson(task.spans)) - 4;
      task.events = [];
      task.spans = [];
    }
    page = documentFor(view);
    check(page.bytes < limit, 'RENDER_SIZE_LIMIT_EXCEEDED: filter with --repo or --task');
  }
  const { integrity, warnings, truncated, defaultTaskKey, taskCount, openDecisionCount, findingCount } = view;
  return { ...page, integrity, warnings, truncated, defaultTaskKey, taskCount, openDecisionCount, findingCount };
}

const css = String.raw`
*{box-sizing:border-box}
html,body{margin:0;padding:0;background:var(--background,#fff);color:var(--foreground,#18181b);font:13px/1.5 var(--font-sans,system-ui,sans-serif)}
main{
  --line:var(--border,#e0e4eb);--dim:var(--muted-foreground,#606877);--paper:var(--background,#fff);
  --blue:var(--chart-1,#2563eb);--teal:var(--chart-2,#0f8276);--green:var(--chart-3,#17834b);
  --amber:var(--chart-4,#b65d05);--violet:var(--chart-5,#8844ce);--red:var(--destructive,#c83337);
  --mono:var(--font-mono,ui-monospace,Menlo,monospace);
  display:grid;gap:12px;overflow-wrap:anywhere;font-variant-numeric:tabular-nums
}
main *{min-width:0}
section,.box{display:grid;gap:12px;padding:16px;border:1px solid var(--line);border-radius:var(--radius, 8px)}
section{background:var(--card,#f9fafb);color:var(--card-foreground,#18181b)}
.box{background:var(--paper);color:var(--foreground,#18181b);gap:8px}
.warn{border-color:var(--red);background:color-mix(in srgb,var(--red) 7%,var(--paper))}
h1,h2,h3,p{margin:0}h1,h2{font-size:14px;line-height:1.35}h1{color:var(--blue)}h3{font-size:13px}
small,.muted{color:var(--dim);font-size:12px}
.label{font-size:11px;text-transform:uppercase;letter-spacing:.07em;font-weight:700;color:var(--dim)}
code,.mono{font:12px/1.5 var(--mono)}
.row,.between,.rail{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.between{justify-content:space-between}
.split{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px;align-items:start}
.rule{border-top:1px solid var(--line);padding-top:10px}
button,select{cursor:pointer;border:1px solid var(--line);color:var(--secondary-foreground,#18181b);background:var(--secondary,#f5f6f8);border-radius:6px;padding:6px 10px;font:inherit;font-size:12px;text-align:left;overflow-wrap:anywhere}
button:hover,select:hover{color:var(--accent-foreground,#111);background:var(--accent,#e9ecf2)}
button:focus-visible,select:focus-visible{outline:2px solid var(--blue);outline-offset:2px}
button[aria-pressed=true],button[aria-expanded=true]{border-color:var(--blue);background:color-mix(in srgb,var(--blue) 10%,var(--paper));color:var(--foreground,#18181b)}
button:disabled{opacity:.55;cursor:default}
.strong{background:var(--primary,#18181b);color:var(--primary-foreground,#fff)}
.tag,.signal{border:1px solid currentColor;border-radius:5px;padding:1px 6px;font:11px/1.55 var(--mono)}
.tag{color:var(--blue)}.good{color:var(--green)}.signal{color:var(--amber)}.bad{color:var(--red)}
.critical{color:var(--destructive-foreground,#fff);background:var(--red)}
.p0,.p1{display:inline-flex;align-items:center;gap:7px;flex-wrap:wrap;border-color:color-mix(in srgb,var(--tone) 40%,var(--line));background:color-mix(in srgb,var(--tone) 7%,var(--paper))}
.p0{--tone:var(--red)}.p1{--tone:var(--amber)}
.pill-count{font:700 11px var(--mono);color:var(--tone)}
.options{display:grid;gap:8px;grid-template-columns:repeat(auto-fit,minmax(min(190px,100%),1fr))}
.options button{padding:12px}
.output{user-select:all;flex:1 1 160px}
.track,.stack{display:flex;height:9px;border-radius:5px;background:var(--muted,#e8ebef);overflow:hidden}
.track{width:110px}.track span{background:var(--blue)}.track .full{background:var(--red)}
.stack{height:12px;gap:0}.stack button{padding:0;border:0;border-radius:0;background:var(--tone)}
.stack button:hover{opacity:.7}
.agent_work{--tone:var(--blue)}.human_wait{--tone:var(--amber)}.review_gap{--tone:var(--teal)}
.rework{--tone:var(--violet)}.verified_close{--tone:var(--green)}
.swatch{display:inline-block;width:9px;height:9px;border-radius:2px;flex:none;background:var(--tone)}
.legend{gap:6px 15px;margin:10px 0}.rail{margin-top:10px}.clarity{display:grid;gap:10px}
.waterfall{display:grid;border:1px solid var(--line);border-radius:var(--radius, 8px);overflow:hidden}
.lane{display:grid;width:100%;grid-template-columns:minmax(165px,29%) 1fr;gap:12px;align-items:stretch;padding:8px 10px;border:0;border-bottom:1px solid var(--line);border-radius:0;background:transparent;color:inherit}
.lane:last-child{border:0}
.lane[aria-pressed=true]{box-shadow:inset 3px 0 var(--tone)}
.lane strong{font-size:12px}.lane small{font:11px/1.6 var(--mono)}
.lane .row{gap:5px}
.grid,.scale{position:relative;border-inline:1px solid var(--line);background-image:linear-gradient(to right, var(--line) 1px, transparent 1px);background-size:25% 100%}
.scale{background:none;display:flex;align-items:center;justify-content:space-between;border:0;font:11px var(--mono);color:var(--dim)}
.bar{position:absolute;top:50%;transform:translateY(-50%);height:16px;min-width:2px;background:var(--tone);border-radius:4px}
.rework .bar{background-image:repeating-linear-gradient(135deg,transparent 0 4px,#ffffff40 4px 7px)}
.bar.live{border-right:3px solid var(--foreground,#191919)}
.rail{gap:6px}.rail button{font:11px/1.5 var(--mono);padding:4px 7px}
.scroll{overflow:auto;max-height:450px}.waterfall .scroll{scrollbar-width:thin}
.kv{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;font-size:12px}
.kv>*:nth-child(odd){color:var(--dim)}
.claim{border:1px dashed var(--amber);border-radius:var(--radius, 8px);padding:10px}
.audit{display:grid;gap:0}
.audit-row{display:grid;grid-template-columns:minmax(190px,1.2fr) 44px 70px 70px 2fr;gap:9px;text-align:left;align-items:center;border:0;border-bottom:1px solid var(--line);background:none;padding:9px 3px;border-radius:0;color:inherit}
.audit-row code{font-size:11px}.audit-row small{font-size:11px}
.audit-row:last-child{border:0}
@media(max-width:650px){
  .split{grid-template-columns:1fr}.audit-row{grid-template-columns:1fr 31px 48px 48px;gap:5px}
  .audit-row.label{font-size:9px;letter-spacing:0}.audit-row small{grid-column:1/-1}.audit-row.label span:last-child{display:none}
  .lane{grid-template-columns:125px 1fr;gap:6px;padding:8px 6px}.lane .row{gap:4px}
  .scale span:nth-child(even){display:none}.kv{grid-template-columns:minmax(78px,40%) 1fr}
  .track{width:80px}.rail{max-height:130px;overflow:auto}
}
`;

const client = String.raw`
'use strict';
(() => {
  const data = JSON.parse(document.getElementById('ak-data').textContent);
  document.getElementById('ak-title').textContent = data.title;
  const root = document.getElementById('studio');
  function add(parent, tag, text, cls) {
    const node = document.createElement(tag);
    if (text != null) node.textContent = String(text);
    if (cls) node.className = cls;
    parent.append(node);
    return node;
  }
  const div = (parent, cls) => add(parent, 'div', null, cls);
  const note = (parent, text, cls) => add(parent, 'span', text, cls);
  function button(parent, text, cls, action) {
    const b = add(parent, 'button', text, cls);
    b.type = 'button';
    b.onclick = action;
    return b;
  }
  function tag(parent, text, cls) { return note(parent, text, 'tag ' + (cls || '')); }
  function pair(parent, key, value) {
    note(parent, key);
    note(parent, value == null ? '—' : String(value));
  }
  function duration(sec) {
    if (!sec) return '0s';
    if (sec < 1) return Math.round(sec * 1000) + 'ms';
    if (sec < 60) return Math.floor(sec) + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm' + (Math.floor(sec % 60) ? ' ' + Math.floor(sec % 60) + 's' : '');
    return Math.floor(sec / 3600) + 'h ' + Math.floor(sec / 60 % 60) + 'm';
  }
  const clock = ts => ts.slice(11,19);
  const byKey = new Map(data.tasks.map(t => [t.taskKey,t]));
  const labels = {agent_work:'Agent work',human_wait:'Human wait',review_gap:'Review gap',rework:'Rework',verified_close:'Verified close'};
  const gate = event => event.startsWith('handoff') ? 'Gate 1' : event.startsWith('inbox') ? 'Gate 2' : event.startsWith('card') ? 'Gate 3' : 'Pilot';
  const taskName = t => t.repoName + ' / ' + t.taskId;
  const level = code => data.findings.find(f => f.code === code);
  if (data.integrity === 'incomplete') {
    const alert = add(root,'section',null,'warn');
    alert.setAttribute('role','alert');
    add(alert,'h2','INCOMPLETE · Counts may omit blockers','bad');
    data.warnings.forEach(w => add(alert,'code',w));
  }
  if (data.truncated) add(root,'section','History trimmed · Older inactive timelines were omitted. Filter with --repo or --task to inspect them.','warn');

  const top = add(root,'section');
  const header = div(top,'between');
  const metrics = div(header,'row');
  add(metrics,'h1',data.title);
  tag(metrics,'Store · ' + data.integrity,data.integrity === 'complete' ? 'good' : 'bad');
  note(metrics,data.taskCount + ' tasks · ' + data.pending.length + ' pending · ' + data.findingCount + ' audit hits','muted');
  const budget = div(header,'row');
  const {load,limit} = data.budget;
  note(budget,'Budget','label');
  add(budget,'strong',load + ' / ' + limit,load >= limit ? 'bad' : '');
  note(div(budget,'track'),'',load >= limit ? 'full' : '').style.width = Math.min(100,load / limit * 100) + '%';
  const strip = div(top,'row rule');
  note(strip,'Pending inbox','label');
  if (!data.pending.length) note(strip,'No matching open P0 or P1 decisions','muted');
  const drawer = div(top);
  const draft = div(top);
  const choices = new Map(), promotions = new Set();
  let notify = false, expanded = -1;
  const pills = data.pending.map((d,i) => {
    const p = button(strip,'',d.severity === 'P0_blocking' ? 'p0' : 'p1',() => {
      expanded = expanded === i ? -1 : i;
      if (expanded >= 0) selectTask(d.taskKey);
      showDecision();
    });
    p.setAttribute('aria-expanded','false');
    note(p,'#' + (i+1) + ' ' + d.severity.slice(0,2),'pill-count');
    add(p,'strong',d.title);
    note(p,byKey.get(d.taskKey).taskId + ' · ' + duration(d.ageSec) + ' ▾','muted');
    return p;
  });
  function toggle(parent, label, checked, change) {
    const wrap = add(parent,'label',null,'row');
    const input = add(wrap,'input');
    input.type = 'checkbox';
    input.checked = checked;
    input.onchange = () => change(input.checked);
    note(wrap,label);
  }
  function showDraft() {
    draft.replaceChildren();
    draft.hidden = !choices.size;
    if (!choices.size) { notify = false; return; }
    const box = div(draft,'box');
    const head = div(box,'between');
    note(head,'Chat draft · copy only','label');
    toggle(head,'Ask to resume agents',notify,v => {notify = v; showDraft();});
    const reply = data.pending.flatMap((d,i) => choices.has(i) ?
      [(i+1) + ' 选 ' + 'ABCD'[choices.get(i)] + (promotions.has(i) ? ' 沉淀规则' : '')] : []).join('，') +
      (notify ? '，通知它们继续' : '');
    const row = div(box,'row');
    add(row,'code',reply,'output');
    const copy = button(row,'Copy reply','strong',async () => {
      try { await navigator.clipboard.writeText(reply); copy.textContent = 'Copied'; }
      catch { copy.textContent = 'Select text to copy'; }
    });
    button(row,'Clear','',() => {choices.clear(); promotions.clear(); notify = false; showDecision(); showDraft();});
    note(box,'Review in Chat before sending. No decisions have been saved.','muted');
  }
  function showDecision() {
    drawer.replaceChildren();
    drawer.hidden = expanded < 0;
    pills.forEach((p,i) => p.setAttribute('aria-expanded',String(expanded === i)));
    if (expanded < 0) return;
    const i = expanded, d = data.pending[i], box = div(drawer,'box');
    const head = div(box,'between');
    add(head,'h3',d.question);
    add(head,'code',taskName(byKey.get(d.taskKey)) + ' · ' + d.id,'muted');
    const options = div(box,'options');
    d.options.forEach((option,n) => {
      const b = button(options,'ABCD'[n] + ' · ' + option,'',() => {
        if (choices.get(i) === n) { choices.delete(i); promotions.delete(i); }
        else choices.set(i,n);
        showDecision(); showDraft();
      });
      b.setAttribute('aria-pressed', String(choices.get(i) === n));
      if (option === d.recommendedOption) note(b,'  Recommended','good');
    });
    const facts = div(box,'kv');
    pair(facts,'Rationale',d.rationale);
    pair(facts,'Impact',d.impactScope);
    if (choices.has(i)) toggle(box,'Propose as a rule',promotions.has(i),v => {
      if (v) promotions.add(i); else promotions.delete(i);
      showDraft();
    });
  }
  showDecision(); showDraft();
  if (data.archive.length) {
    const archive = add(top,'details');
    add(archive,'summary','FYI and closed decisions · ' + data.archive.length);
    for (const d of data.archive) add(archive,'p',d.id + ' · ' + taskName(byKey.get(d.taskKey)) + ' · ' + d.status + ' · ' + d.title);
  }

  const studio = add(root,'section');
  const tabs = div(studio,'row');
  const context = div(studio,'between rule');
  const chart = div(studio);
  const inspector = div(studio);
  inspector.setAttribute('aria-live','polite');
  const clarity = div(studio,'clarity');
  const switchers = data.tasks.map(t => {
    const b = button(tabs,t.taskId,'mono',() => selectTask(t.taskKey));
    b.title = taskName(t) + ' · ' + t.taskKey;
    if (data.tasks.some(other => other !== t && other.taskId === t.taskId)) note(b,' · ' + t.repoName + ' ' + t.taskKey.slice(0,6),'muted');
    if (t.status) note(b,' · ' + t.status.replaceAll('_',' '),'muted');
    return b;
  });
  if (!data.tasks.length) add(studio,'h2','No matching tasks');
  let selected = null;
  const selectors = new Map();
  function inspect(index) {
    const t = selected;
    const event = t.events[index];
    inspector.replaceChildren();
    inspector.hidden = !event;
    if (!event) return;
    for (const [node,i] of selectors) node.setAttribute('aria-pressed',String(index === i));
    const span = t.spans.find(s => s.fromIndex === index);
    const box = div(inspector,'box');
    const head = div(box,'between');
    const title = div(head,'row');
    add(title,'h3',span ? labels[span.kind] : event.event);
    tag(title,gate(event.event));
    add(title,'code','#' + (index+1) + ' · ' + event.ts.slice(0,19).replace('T',' ') + ' UTC');
    const nav = div(head,'row');
    button(nav,'← Prev','',() => inspect(index-1)).disabled = index === 0;
    button(nav,'Next →','',() => inspect(index+1)).disabled = index === t.events.length - 1;
    if (span) note(box,event.event + ' → ' + (span.live ? 'LIVE' : t.events[span.toIndex].event) +
      ' · ' + duration(span.durationSec) + ' · ' + span.widthPct.toFixed(1) + '%','mono');
    for (const code of event.anomalyCodes) {
      const row = div(box,'row');
      note(row,code,'signal'); note(row,level(code).tuningHint);
    }
    const fields = div(box,'split rule');
    const pairs = [div(fields,'kv'),div(fields,'kv')];
    Object.entries(event.data).forEach(([key,value],i) => pair(pairs[i%2],key,value));
  }

  function waterfall(t) {
    chart.replaceChildren();
    selectors.clear();
    if (!t.events.length) {
      note(chart,t.eventCount ? 'History trimmed · ' + t.eventCount + ' events' : 'Snapshot only · no recorded events','muted');
      return;
    }
    if (t.spans.length) {
      const composition = div(chart,'stack');
      const legend = div(chart,'row legend');
      const totals = new Map();
      for (const s of t.spans) {
        const b = button(composition,'',s.kind,() => inspect(s.fromIndex));
        b.style.width = s.widthPct + '%';
        b.title = labels[s.kind] + ' · ' + duration(s.durationSec);
        b.setAttribute('aria-label',b.title);
        totals.set(s.kind,(totals.get(s.kind) || 0) + s.durationSec);
      }
      for (const [kind,sec] of totals) {
        const key = div(legend,'row ' + kind);
        note(key,'','swatch'); note(key,labels[kind],'muted'); add(key,'code',duration(sec));
      }
      const shell = div(chart,'waterfall');
      const ruler = div(shell,'lane');
      note(ruler,'Span / gate','label');
      const scale = div(ruler,'scale');
      for (let i = 0; i <= 4; i++) note(scale,duration(t.duration*i/4));
      const lanes = div(shell,'scroll');
      for (const s of t.spans) {
        const e = t.events[s.fromIndex];
        const lane = button(lanes,'','lane ' + s.kind,() => inspect(s.fromIndex));
        selectors.set(lane,s.fromIndex);
        const label = div(lane);
        const top = div(label,'row');
        note(top,'','swatch');
        add(top,'strong',labels[s.kind]);
        if (s.live) tag(top,'LIVE','good');
        add(label,'small',gate(e.event) + ' · ' + duration(s.durationSec));
        if (e.anomalyCodes.length) note(label,' ▲ ' + e.anomalyCodes.length,'bad');
        const track = div(lane,'grid');
        const bar = div(track,'bar' + (s.live ? ' live' : ''));
        bar.style.left = 'min(' + s.offsetPct + '%, calc(100% - 2px))';
        bar.style.width = s.widthPct + '%';
        lane.title = clock(e.ts) + ' · ' + s.widthPct.toFixed(1) + '% · ' + e.anomalyCodes.join(', ');
      }
    } else note(chart,'No measured intervals','muted');
    const rail = div(chart,'rail scroll');
    note(rail,'Events · ' + t.eventCount,'label');
    t.events.forEach((e,i) => {
      const b = button(rail,'#' + (i+1) + ' ' + clock(e.ts) + ' ' + e.event,'',() => inspect(i));
      selectors.set(b,i);
      if (e.anomalyCodes.length) note(b,' ▲','bad');
    });
  }

  function handback(t) {
    clarity.replaceChildren();
    const c = t.card;
    const head = div(clarity,'between rule');
    add(head,'h2','Gate 3 · Result clarity');
    if (!c) { note(head,'No recovery card','muted'); return; }
    tag(head,t.status);
    c.summary.forEach(line => add(clarity,'p',line));
    const grid = div(clarity,'split');
    const checks = div(grid,'box');
    add(checks,'h3','[Criteria (self-reported)]');
    if (!c.criteriaStatus.length) note(checks,'No acceptance criteria recorded','muted');
    for (const item of c.criteriaStatus) {
      const row = div(checks,'row');
      tag(row,item.status,item.status === 'met' ? 'good' : 'signal');
      note(row,item.criterion);
      if (item.extra) note(row,'Extra','muted');
      if (item.evidence) note(checks,item.evidence,'muted');
    }
    add(checks,'h3','[How to verify]','rule');
    note(checks,c.howToVerify || 'Missing verification hint');
    const facts = div(grid,'box');
    add(facts,'h3','Live Git & captured receipt');
    const kv = div(facts,'kv');
    pair(kv,'Drift',c.liveGit.drift + (c.liveGit.contentDrift === 'changed' ? ' · content changed' :
      c.liveGit.contentDrift === 'unavailable' ? ' · content check unavailable' : ''));
    pair(kv,'Branch',c.branch);
    pair(kv,'HEAD',(c.capturedHead || '—').slice(0,10) + ' → ' + (c.liveGit.headSha || '—').slice(0,10));
    pair(kv,'Dirty files',c.dirtyAtCapture + ' → ' + c.liveGit.dirtyFiles);
    pair(kv,'Receipt',c.receipt);
    for (const claim of c.claims) add(facts,'p','[Unverified claim] ' + claim,'claim');
    for (const risk of c.risks) add(clarity,'p','Risk · ' + risk,'bad');
    if (c.next) add(clarity,'p','Next · ' + c.next);
  }

  function selectTask(key,code) {
    const t = byKey.get(key);
    if (!t) return;
    selected = t;
    switchers.forEach((b,i) => b.setAttribute('aria-pressed',String(data.tasks[i] === t)));
    context.replaceChildren();
    const summary = div(context);
    add(summary,'h2',t.goal || taskName(t));
    add(summary,'code',t.repoName + ' · ' + t.taskKey + (t.mode ? ' · ' + t.mode : ''),'muted');
    const badges = div(context,'row');
    tag(badges,'Trace · ' + t.coverage,t.coverage === 'complete' ? 'good' : 'signal');
    if (t.clockSkew) tag(badges,'Clock skew','signal');
    add(badges,'strong',duration(t.duration),'mono');
    if (code) tag(badges,code,'signal');
    for (const line of t.coverageNotes) note(context,line,'muted');
    waterfall(t);
    const idx = t.events.findLastIndex(e => code === 'P0_WAIT_STATS' ? e.data.severity === 'P0_blocking' :
      code ? e.anomalyCodes.includes(code) : e.anomalyCodes.length);
    inspect(idx < 0 ? 0 : idx);
    handback(t);
  }

  const audit = add(root,'section');
  const heading = div(audit,'between');
  add(heading,'h2','EDD · Audit rule matrix');
  note(heading,'Select a hit to inspect its task','muted');
  const matrix = div(audit,'audit');
  const columns = div(matrix,'audit-row label');
  for (const key of ['Signal','Gate','Current','History','Tuning hint']) note(columns,key);
  for (const f of data.findings) {
    const targets = [...new Set([...f.currentTasks,...f.historicalTasks])];
    let target = 0;
    const row = button(matrix,'','audit-row',() => {
      selectTask(targets[target++ % targets.length],f.code);
      studio.scrollIntoView({block:'start'});
    });
    row.disabled = !targets.length;
    add(row,'code',f.code,targets.length ? f.severity === 'critical' ? 'bad' : f.severity === 'warn' ? 'signal' : 'good' : '');
    note(row,'G' + f.gate); add(row,'strong',f.currentCount); note(row,f.historicalCount);
    add(row,'small',f.tuningHint);
    row.title = f.summary;
  }
  const waits = data.waits;
  const minutes = value => value == null ? '—' : value.toFixed(1) + 'm';
  note(audit,'P0 · ' + waits.openCount + ' open · oldest ' + minutes(waits.openMaxAgeMinutes) +
    ' · ' + waits.resolvedCount + ' resolved · median ' + minutes(waits.resolvedMedianMinutes),'muted');
  add(audit,'code','Snapshot · ' + data.generatedAt + ' · LIVE ends at capture time','muted');
  selectTask(data.defaultTaskKey);
})();
`;
