import { makeTabClient } from './lib/sn-client.js';
import { Collector, parseSnUrl } from './lib/collectors.js';
import { runRules, SEVERITY } from './lib/rules.js';
import { redactEvidence, redactRca, redactText } from './lib/redact.js';
import { runLogs, filterLogs, countByGroup, logsAsText, levelName, LOG_GROUPS, GROUP_LABEL, recordUrl, logListUrl } from './lib/logs.js';
import { toMarkdown, evidenceTable } from './lib/report.js';
import { DEFAULT_SETTINGS, KIND_LABEL } from './lib/config.js';
import { KIND_LABEL as TL_LABEL } from './lib/timeline.js';
import { fmtDur } from './lib/waterfall.js';
import { configSnapshot, diffSnapshots } from './lib/diff.js';
import { availableActions, pageFillScript } from './lib/actions.js';
import { CLAUDE_DEFAULTS, CLAUDE_MODELS, ClaudeSession, compactEvidence, buildPastePrompt, mdToHtml } from './lib/claude.js';

const $ = id => document.getElementById(id);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const SN_HOST = /\.(service-now\.com|servicenowservices\.com)$/i;

let settings = { ...DEFAULT_SETTINGS, ...CLAUDE_DEFAULTS };
let tab = null;

// ---------------- per-instance sessions ----------------

// Each instance (tab host) keeps its own session: trace, run logs, filters, Claude chat and pending
// action. Switching browser tabs switches the session, so debugging instance A in one tab and
// instance B in another never mixes their content. A trace that finishes while its tab is in the
// background lands in its own session, not the one on screen.
const sessions = new Map();   // host -> session state
const newSession = () => ({
  last: null,                 // { ev, rca, logs }
  claude: null,               // ClaudeSession for this session's trace
  claudeState: { phase: 'idle', error: '', consent: false, streaming: '', pendingQ: '' },
  sevFilter: new Set(SEVERITY),
  logGroups: new Set(LOG_GROUPS),  // Run logs level pills
  logQuery: '',                    // Run logs text filter
  actionView: null,                // { action, script }
  busy: false,
  origin: '',                 // https origin the trace ran against; record links use this, not the active tab
  query: '',                  // search box text
  progress: '',
});
let S = newSession();         // the session shown in the panel
let sKey = '';                // its host ('' = none yet)

// Latest config snapshot per instance host, for the cross-instance diff ("works in dev, fails in
// prod"). Kept in extension storage only; a snapshot never leaves the browser.
const snapshots = new Map();  // host -> configSnapshot(ev)
async function loadSnapshots() {
  try { for (const [h, s] of Object.entries((await chrome.storage.local.get('snapshots')).snapshots || {})) snapshots.set(h, s); } catch (e) {}
}
function saveSnapshot(host, ev) {
  const snap = configSnapshot(ev);
  if (!host || !snap) return;
  snapshots.set(host, snap);
  chrome.storage.local.set({ snapshots: Object.fromEntries(snapshots) }).catch(() => {});
}

// Swap the panel to another instance's session and re-render what it had on screen.
function switchSession(host) {
  if (host === sKey) return;
  S.query = $('q').value;
  if (sKey) sessions.set(sKey, S);
  sKey = host;
  S = (host && sessions.get(host)) || newSession();
  if (host) sessions.set(host, S);
  $('q').value = S.query;
  $('progress').textContent = S.progress;
  if (S.last) render(S.last.ev, S.last.rca);
  else { $('out').innerHTML = ''; renderJump(); }
  $('btnCopy').disabled = $('btnJson').disabled = !S.last;
}

// ---------------- settings ----------------

async function loadSettings() {
  try { const s = await chrome.storage.local.get('settings'); settings = { ...DEFAULT_SETTINGS, ...CLAUDE_DEFAULTS, ...(s.settings || {}) }; } catch (e) {}
  $('setWindow').value = settings.windowMinutes; $('setRows').value = settings.rowLimit; $('setStuck').value = settings.stuckMinutes;
  $('setRedact').checked = settings.redact; $('setBodies').checked = settings.includeBodies; $('setActions').checked = settings.actionsEnabled;
  const models = CLAUDE_MODELS.some(m => m.id === settings.claudeModel) ? CLAUDE_MODELS : [...CLAUDE_MODELS, { id: settings.claudeModel, label: settings.claudeModel }];
  $('setModel').innerHTML = models.map(m => `<option value="${esc(m.id)}">${esc(m.label)}</option>`).join('');
  $('setModel').value = settings.claudeModel;
  $('setKey').value = settings.claudeKey; $('setClaudeBodies').checked = settings.claudeBodies; $('setAsk').checked = !settings.claudeConfirmed;
}
function saveSettings() {
  settings = {
    ...settings,
    windowMinutes: clampNum($('setWindow').value, 0, 60, 2), rowLimit: clampNum($('setRows').value, 5, 500, 50),
    stuckMinutes: clampNum($('setStuck').value, 1, 1440, 5), redact: $('setRedact').checked, includeBodies: $('setBodies').checked,
    actionsEnabled: $('setActions').checked,
    claudeKey: $('setKey').value.trim(), claudeModel: $('setModel').value, claudeBodies: $('setClaudeBodies').checked, claudeConfirmed: !$('setAsk').checked,
  };
  for (const s of new Set([S, ...sessions.values()])) if (s.claude) s.claude.settings = settings;
  if (S.last) { renderClaude(); renderActions(); }
  chrome.storage.local.set({ settings }).catch(() => {});
}
const clampNum = (x, lo, hi, dflt) => { const n = Number(x); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt; };

// ---------------- tab detection ----------------

async function currentTab() {
  const forced = new URLSearchParams(location.search).get('tabId');
  if (forced) { try { return await chrome.tabs.get(Number(forced)); } catch (e) {} }
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t || null;
}

async function refreshTab() {
  tab = await currentTab();
  let host = '';
  try { host = new URL(tab?.url || '').host; } catch (e) {}
  const isSn = SN_HOST.test(host);
  let granted = isSn;
  if (!isSn && host && /^https:/.test(tab.url)) {
    try { granted = await chrome.permissions.contains({ origins: [`https://${host}/*`] }); } catch (e) {}
    $('perm').classList.toggle('hidden', granted);
  } else $('perm').classList.add('hidden');
  // Only an instance tab switches the session; on other tabs the current one stays on screen,
  // with the trace buttons disabled, so following a record link does not blank the panel.
  if (granted) switchSession(host);
  if (S.last) renderInstance(S.last.ev);
  else $('instance').textContent = granted ? host : 'Open a ServiceNow tab to start';
  for (const b of ['btnTrace', 'btnPage', 'btnRecent']) $(b).disabled = !granted || S.busy;
  return granted;
}

// ---------------- actions ----------------

function progress(msg) { S.progress = msg; $('progress').textContent = msg; }

async function run(fn) {
  if (S.busy || !(await refreshTab()) || S.busy) return;
  // Results belong to the session and tab the trace started on, even if the user switches
  // tabs while it runs; the screen is only touched while that session is the one shown.
  const sess = S, runTab = tab;
  const prog = m => { sess.progress = m; if (sess === S) $('progress').textContent = m; };
  sess.busy = true; await refreshTab();
  if (sess === S) { $('out').innerHTML = ''; renderJump(); }
  const t0 = performance.now();
  try {
    const client = makeTabClient(runTab.id);
    const col = new Collector(client, settings, prog);
    prog('Collecting evidence…');
    const ev = await fn(col);
    const rca = runRules(ev, { stuckMinutes: settings.stuckMinutes });
    sess.last = { ev, rca, logs: runLogs(ev.norm) };
    sess.origin = new URL(runTab.url).origin;
    saveSnapshot(new URL(runTab.url).host, ev);
    sess.logQuery = '';
    sess.claude?.stop(); sess.claude = null; sess.actionView = null;
    sess.claudeState = { phase: 'idle', error: '', consent: false, streaming: '', pendingQ: '' };
    if (sess === S) { render(ev, rca); renderInstance(ev); }
    prog(`Done in ${((performance.now() - t0) / 1000).toFixed(1)} s · ${ev.meta.apiCalls ?? client.calls} read-only calls`);
  } catch (e) {
    prog('');
    if (sess === S) $('out').innerHTML = `<section class="card warn">Trace failed: ${esc(e?.message || e)}</section>`;
    console.error(e);
  } finally {
    sess.busy = false;
    if (sess === S) { await refreshTab(); $('btnCopy').disabled = $('btnJson').disabled = !S.last; }
  }
}

function renderInstance(ev) {
  const u = ev.user || {};
  $('instance').innerHTML = `${esc(ev.meta.instance || '')} · ${esc(u.userName || '?')}${u.isAdmin ? '<span class="badge" title="Results reflect admin access">admin</span>' : ''}`;
}

const traceInput = text => run(col => col.trace(text, { url: tab?.url }));

// ---------------- rendering ----------------

function render(ev, rca) {
  const out = [];
  if (ev.warnings?.length) out.push(`<section class="card">${ev.warnings.map(w => `<div class="warn">⚠ ${esc(w)}</div>`).join('')}</section>`);

  if (ev.candidates?.length) {
    out.push(`<section class="card"><h2>Matches</h2>${ev.candidates.map(c => `
      <div class="list-item"><div><div>${esc(c.display)}</div><div class="meta">${esc(c.label)} · ${esc(c.table)}</div></div>
      <button data-trace="${esc(c.id)}">Trace</button></div>`).join('')}</section>`);
  }

  if (ev.root) {
    out.push(`<section class="card"><h2>Traced</h2><div class="kv">
      <div>Type</div><div>${esc(ev.root.label)}</div>
      <div>Record</div><div>${esc(ev.root.display)}</div>
      <div>Table</div><div>${esc(ev.root.table)}</div>
      ${ev.platform?.family ? `<div>Release</div><div>${esc(ev.platform.family[0].toUpperCase() + ev.platform.family.slice(1))}${ev.platform.patch ? ' patch ' + esc(ev.platform.patch) : ''}</div>` : ''}
      ${ev.meta.window ? `<div>Log window</div><div>${esc(ev.meta.window.from)} → ${esc(ev.meta.window.to)} UTC</div>` : ''}
      </div></section>`);
  }

  if (ev.recordActivity?.length) {
    const list = ev.recordActivity;
    out.push(`<section class="card" id="sec-activity" data-jump="Activity ${list.length}"><h2>Otto activity on this record (${list.length})</h2>
      <div class="hint">Skill calls linked to the record, newest first${list.some(x => x.nested) ? ', plus calls made with the latest one (same user, same moment) that a wrapper skill logs without the record' : ''}.</div>
      ${list.slice(0, 25).map(x => `
      <div class="list-item"><div><div>${esc(x.display)}${x.nested ? ' <span class="badge" title="Logged without the record, matched by user and time">nested</span>' : ''}</div>
        <div class="meta">${esc(x.detail || '')}${x.detail ? ' · ' : ''}${esc(x.created || '')}${x.on && x.on !== ev.root?.table ? ` · on ${esc(x.on)}` : ''}</div>
        <div class="meta${x.error || /error|fail/i.test(x.state || '') ? ' warn' : ''}">${esc(x.error || x.state || '')}</div></div>
      <button data-trace="${esc(x.id)}">Trace</button></div>`).join('')}</section>`);
  }

  if (rca.rootCause) {
    const f = rca.rootCause;
    out.push(`<section class="card root-cause" id="sec-cause" data-jump="Cause"><h2>Most likely root cause</h2>
      <div class="rc-title"><span class="sev ${f.severity}">${f.severity}</span>${esc(f.title)}</div>
      ${f.detail ? `<div class="fd">${esc(f.detail)}</div>` : ''}
      ${f.fix ? `<div class="fx"><b>Fix:</b> ${esc(f.fix)}</div>` : ''}
      ${evidenceLinks(f)}
      <div class="rid">${esc(f.id)}</div>
      ${rca.alsoLikely?.length ? `<div class="also"><b>Also check:</b><ul>${rca.alsoLikely.map(a => `<li><span class="sev ${a.severity}">${a.severity}</span>${esc(a.title)}</li>`).join('')}</ul></div>` : ''}</section>`);
  }

  if (ev.root || rca.findings.length) {
    const counts = Object.fromEntries(SEVERITY.map(s => [s, rca.findings.filter(f => f.severity === s).length]));
    out.push(`<section class="card" id="sec-findings" data-jump="Findings ${rca.findings.length}"><h2>Findings (${rca.findings.length})</h2>
      <div class="filters">${SEVERITY.filter(s => counts[s]).map(s => `<button data-sev="${s}" class="${S.sevFilter.has(s) ? 'on' : ''}">${s} ${counts[s]}</button>`).join('')}</div>
      <div id="findings">${findingsHtml(rca.findings)}</div></section>`);
  }

  if (ev.timeline?.length) {
    const tl = ev.timeline;
    const conv = ev.norm?.conversation;
    out.push(`<section class="card" id="sec-timeline" data-jump="Timeline ${tl.length}"><h2>Conversation timeline (${tl.length})</h2>
      ${conv ? `<div class="hint">VA conversation · ${esc(conv.deviceType || '')} ${esc(conv.state || '')}</div>` : `<div class="hint">No Virtual Agent transcript linked; showing agent messages, tool and LLM calls.</div>`}
      ${ev.background?.total && !tl.some(e => e.kind === 'error') ? `<div class="hint">No system log error came from this run. ${ev.background.total} errors from other jobs and users in the same minutes are under Background.</div>` : ''}
      <div class="timeline">${tl.slice(0, 300).map(e => `<div class="tl ${esc(e.kind)}">
        <div class="tl-h"><span class="tl-t">${esc(String(e.t).slice(11))}</span><span class="tl-k">${esc(TL_LABEL[e.kind] || e.kind)}</span>
          ${e.ref?.id ? `<a href="#" data-open="${esc(e.ref.table)}|${esc(e.ref.id)}">${esc(e.who)}</a>` : esc(e.who)}
          ${e.count > 1 ? `<span class="badge" title="The same error ${e.count} times in this run">×${e.count}</span>` : ''}${e.state ? `<span class="tl-s">${esc(e.state)}</span>` : ''}${e.durationMs ? `<span class="tl-s">${(e.durationMs / 1000).toFixed(1)} s</span>` : ''}</div>
        ${e.content ? (String(e.content).length > 400 ? `<details><summary class="tl-c">${esc(String(e.content).slice(0, 400))}…</summary><div class="tl-c">${esc(e.content)}</div></details>` : `<div class="tl-c">${esc(e.content)}</div>`) : ''}
        ${e.error ? `<div class="tl-e">${esc(e.error)}</div>` : ''}</div>`).join('')}</div></section>`);
  }

  const wf = ev.waterfall;
  if (wf?.steps?.length) {
    const left = s => Math.min(99, (s.offsetMs / Math.max(wf.totalMs, 1)) * 100);
    const width = s => Math.max(0.8, (s.durMs / Math.max(wf.totalMs, 1)) * 100);
    out.push(`<section class="card" id="sec-waterfall" data-jump="Waterfall ${wf.steps.length}"><h2>Latency waterfall (${fmtDur(wf.totalMs)} total)</h2>
      <div class="hint">Each bar is a step's own timestamps. Gaps are stretches where nothing recorded was running${wf.gaps.length ? `; the biggest here is ${fmtDur(wf.gaps[0].ms)} after "${esc(wf.gaps[0].after)}"` : ''}.</div>
      <div class="wf">${wf.steps.slice(0, 40).map(s => `<div class="wf-row">
        <div class="wf-l" title="${esc(s.label)}">${s.ref ? `<a href="#" data-open="${esc(evidenceTable(ev, s.ref.table) || s.ref.table)}|${esc(s.ref.id)}">${esc(s.label)}</a>` : esc(s.label)}</div>
        <div class="wf-track"><div class="wf-bar ${esc(s.kind)}${s.failed ? ' failed' : ''}" style="left:${left(s)}%;width:${width(s)}%"></div></div>
        <div class="wf-d">${fmtDur(s.durMs)}</div></div>`).join('')}</div></section>`);
  }

  out.push(runLogsCard(ev));

  const bg = ev.background;
  if (bg && (bg.total || bg.flows)) {
    out.push(`<section class="card background" id="sec-background" data-jump="Background ${bg.total}"><details><summary>Background: ${bg.total} error${bg.total === 1 ? '' : 's'}${bg.flows ? ` and ${bg.flows} failed or waiting flows` : ''} not from this run <span class="count">${bg.groups.length} kinds</span></summary>
      <div class="hint">Logged in the same minutes by other jobs and users. None names a record of this run or comes from its users' sessions, so they are left out of the findings and the timeline.</div>
      ${bg.groups.slice(0, 15).map(g => `<div class="bg-row"><span class="badge">×${g.count}</span> <a href="#" data-open="syslog|${esc(g.id)}">${esc(g.source)}</a> <span class="tl-c">${esc(g.text)}</span></div>`).join('')}
      ${bg.groups.length > 15 ? `<div class="hint">…and ${bg.groups.length - 15} more kinds.</div>` : ''}</details></section>`);
  }

  if (ev.root) out.push('<section class="card claude" id="claudeCard" data-jump="Claude"></section>');
  if (ev.root) out.push('<section class="card actions hidden" id="actionsCard"></section>');

  if (ev.recentFailures) {
    const days = ev.meta.failureWindow?.days ?? 7;
    const list = ev.recentFailures;
    out.push(`<section class="card" id="sec-failures" data-jump="Failures ${list.length}"><h2>Recent failures (${list.length}${list.length > 25 ? ', newest 25' : ''})</h2>
      ${list.length ? list.slice(0, 25).map(x => `
      <div class="list-item"><div><div>${esc(x.display)}${x.count > 1 ? ` <span class="badge" title="Same failure ${x.count} times; the newest is traced">×${x.count}</span>` : ''}</div><div class="meta">${esc(x.label)} · ${x.count > 1 ? 'latest ' : ''}${esc(x.created || '')}</div><div class="meta warn">${esc(x.reason)}</div></div>
      <button data-trace="${esc(x.id)}">Trace</button></div>`).join('')
        : `<div class="hint">No failed or stuck agent runs, and no failed or rejected LLM calls, in the last ${days} days.${ev.recentPlans?.length ? ' The latest runs are listed below.' : ''}</div>`}</section>`);
  }

  if (ev.recentPlans?.length) {
    out.push(`<section class="card" id="sec-runs" data-jump="${ev.recentFailures ? 'Latest runs' : 'Plans'}"><h2>${ev.recentFailures ? 'Latest runs' : 'Execution plans'}</h2>${ev.recentPlans.slice(0, 15).map(p => `
      <div class="list-item"><div><div>${esc(p.display)}</div><div class="meta">${esc(p.state || '')} · ${esc(p.created || '')}</div></div>
      <button data-trace="${esc(p.id)}">Trace</button></div>`).join('')}</section>`);
  }

  if (ev.usage?.days?.length) {
    const days = [...ev.usage.days].reverse();
    const max = Math.max(1, ...days.map(d => d.count || 0), ...ev.usage.caps.map(c => c.value));
    out.push(`<section class="card" id="sec-usage" data-jump="Usage"><h2>Assist usage (7 days)</h2>
      <div class="hint">Daily ${esc(ev.usage.table)} counts.${ev.usage.caps.length ? ` Cap${ev.usage.caps.length > 1 ? 's' : ''}: ${ev.usage.caps.map(c => `${esc(c.name)} = ${c.value}`).join(', ')} — a capped feature stops silently when the day's budget is spent.` : ''}</div>
      <div class="usage">${days.map(d => `<div class="u-col" title="${esc(d.date)}: ${d.count ?? '?'}">
        <div class="u-bar${ev.usage.caps.some(c => (d.count ?? 0) >= c.value) ? ' over' : ''}" style="height:${Math.max(2, Math.round(((d.count || 0) / max) * 48))}px"></div>
        <div class="u-n">${d.count ?? '?'}</div><div class="u-d">${esc(d.date.slice(5))}</div></div>`).join('')}</div></section>`);
  }

  if (ev.plugins?.length) {
    out.push(`<section class="card"><h2>AI app versions</h2><table><tr><th>Scope</th><th>Version</th><th>Active</th></tr>
      ${ev.plugins.map(p => `<tr><td>${esc(p.scope)}</td><td>${esc(p.version)}</td><td>${p.active ? 'yes' : '<span class="warn">no</span>'}</td></tr>`).join('')}</table></section>`);
  }

  // Cross-instance config diff: this instance's latest snapshot against another instance's.
  const mine = snapshots.get(sKey);
  const others = [...snapshots.keys()].filter(h => h !== sKey && snapshots.get(h))
    .sort((a, b) => String(snapshots.get(b).at || '').localeCompare(String(snapshots.get(a).at || '')));
  if (ev.root && mine && others.length) {
    const sel = others.includes(S.diffHost) ? S.diffHost : others[0];
    const theirs = snapshots.get(sel);
    const diffs = diffSnapshots(mine, theirs);
    const cut = s => (String(s).length > 120 ? String(s).slice(0, 120) + '…' : String(s));
    out.push(`<section class="card" id="sec-diff" data-jump="Diff ${diffs.length}"><h2>Config diff vs ${esc(sel)}</h2>
      <div class="hint">This instance's latest trace against the latest on the other instance (release, plugin versions, AI properties, agents, tools, prompts, triggers). Trace the same agent or workflow on both for a like-for-like diff.${theirs.root?.name ? ` Other side traced: ${esc(theirs.root.name)} (${esc(theirs.at || '').slice(0, 16)}).` : ''}</div>
      ${others.length > 1 ? `<select id="diffHost">${others.map(h => `<option value="${esc(h)}"${h === sel ? ' selected' : ''}>${esc(h)}</option>`).join('')}</select>` : ''}
      ${diffs.length ? `<table><tr><th>Setting</th><th>${esc(sKey)}</th><th>${esc(sel)}</th></tr>
        ${diffs.slice(0, 60).map(d => `<tr><td>${esc(d.path)}</td><td>${esc(cut(d.a))}</td><td>${esc(cut(d.b))}</td></tr>`).join('')}</table>
        ${diffs.length > 60 ? `<div class="hint">…and ${diffs.length - 60} more differences.</div>` : ''}`
        : '<div class="hint">No configuration differences between the two snapshots.</div>'}</section>`);
  }

  const secs = (ev.sections || []).filter(s => s.key !== 'plugins');
  if (secs.length) {
    out.push(`<section class="card" id="sec-evidence" data-jump="Evidence"><h2>Evidence</h2>${secs.map((s, i) => `
      <details><summary>${esc(s.title)} <span class="count">${s.rows.length}</span>${s.status && s.status !== 'ok' ? ` <span class="bad">${esc(s.status)}</span>` : ''}</summary>
      <div class="meta hint">${esc(s.table)}${s.via ? ' · via ' + esc(s.via) : ''}${s.note ? ' · ' + esc(s.note) : ''}${s.error ? ' · ' + esc(s.error) : ''}</div>
      ${rowsTable(s, i)}</details>`).join('')}</section>`);
  }
  $('out').innerHTML = out.join('');
  renderLogRows();
  renderClaude();
  renderActions();
  renderJump();
}

// ---------------- run logs ----------------

// Every log line from the run, all levels, with level pills, a text filter, copy and a link to the
// same filter in the System Log list. Only shown when the trace had a time window and run identity.
function runLogsCard(ev) {
  if (!ev.meta?.runLogQuery) return '';
  const lines = runLogs(ev.norm);
  const c = countByGroup(lines);
  return `<section class="card logs" id="sec-logs" data-jump="Logs ${lines.length}"><h2>Run logs (${lines.length})</h2>
    <div class="hint">Every level, from lines that name a record of this run or come from its users' sessions, oldest first.</div>
    ${lines.length ? `<div class="filters" id="logPills">${LOG_GROUPS.filter(g => c[g]).map(g => `<button data-lg="${g}" class="lg-${g}${S.logGroups.has(g) ? ' on' : ''}">${GROUP_LABEL[g]} ${c[g]}</button>`).join('')}</div>
    <input type="search" id="logFilter" placeholder="Filter by text, source or user" value="${esc(S.logQuery)}" autocomplete="off" spellcheck="false">`
    : '<div class="hint">No log line in the window came from this run. The System Log list shows the same filter, in case lines arrived after the trace.</div>'}
    <div class="row buttons log-actions">${lines.length ? '<button id="logCopy"></button>' : ''}<button id="logOpen" title="Open the System Log list with this filter, all levels, oldest first">Open in System Log ↗</button></div>
    <div id="logRows"></div></section>`;
}

function shownLogs() { return S.last ? filterLogs(S.last.logs, { groups: S.logGroups, text: S.logQuery }) : []; }

function renderLogRows() {
  const box = $('logRows');
  if (!box || !S.last) return;
  const shown = shownLogs();
  const why = { record: ['run record', 'Names a record of this run'], user: ['run user', "Written in a session of one of the run's users"] };
  box.innerHTML = shown.slice(0, 300).map(l => {
    const [tag, tip] = why[l.why] || ['', ''];
    const text = String(l.text);
    return `<div class="log-row lg-${l.group}">
      <div class="tl-h"><span class="tl-t">${esc(String(l.created).slice(11))}</span><span class="lv">${esc(levelName(l.level))}</span>
        <a href="#" data-open="syslog|${esc(l.id)}" title="Open the log record">${esc(l.source || 'syslog')}</a>
        ${l.user ? `<span class="tl-s">${esc(l.user)}</span>` : ''}${tag ? `<span class="tl-s" title="${esc(tip)}">· ${tag}</span>` : ''}</div>
      ${text.length > 400 ? `<details><summary class="tl-c">${esc(text.slice(0, 400))}…</summary><div class="tl-c">${esc(text)}</div></details>` : `<div class="tl-c">${esc(text)}</div>`}</div>`;
  }).join('')
    + (shown.length > 300 ? `<div class="hint">Showing 300 of ${shown.length}. Copy takes all ${shown.length}.</div>` : '')
    + (S.last.logs.length && !shown.length ? '<div class="hint">No line matches the filter.</div>' : '');
  const copy = $('logCopy');
  if (copy) { copy.textContent = shown.length === S.last.logs.length ? `Copy ${shown.length} lines` : `Copy ${shown.length} shown`; copy.disabled = !shown.length; }
}

async function copyLogs() {
  const shown = shownLogs();
  if (!shown.length) return;
  const text = logsAsText(shown);
  await navigator.clipboard.writeText(settings.redact ? redactText(text) : text);
  progress(`Copied ${shown.length} log line${shown.length === 1 ? '' : 's'}${settings.redact ? ' (redacted)' : ''}.`);
}

function openLogList() {
  const url = logListUrl(S.origin, S.last?.ev.meta?.runLogQuery);
  if (url) chrome.tabs.create({ url });
}

document.addEventListener('click', e => {
  const t = e.target.closest('[data-lg], #logCopy, #logOpen');
  if (!t || !S.last) return;
  if (t.dataset.lg) {
    const g = t.dataset.lg;
    S.logGroups.has(g) ? S.logGroups.delete(g) : S.logGroups.add(g);
    t.classList.toggle('on');
    renderLogRows();
  } else if (t.id === 'logCopy') copyLogs();
  else if (t.id === 'logOpen') openLogList();
});
document.addEventListener('input', e => {
  if (e.target?.id !== 'logFilter') return;
  S.logQuery = e.target.value;
  renderLogRows();
});
document.addEventListener('change', e => {
  if (e.target?.id !== 'diffHost' || !S.last) return;
  S.diffHost = e.target.value;
  render(S.last.ev, S.last.rca);
});

// ---------------- section jump bar ----------------

// One chip per result card, in the sticky header, so a long trace is one click from any section.
function renderJump() {
  const nav = $('jump');
  const secs = [...document.querySelectorAll('#out [data-jump]')].filter(s => !s.classList.contains('hidden'));
  const chip = label => { const m = String(label).match(/^(.*?) (\d+)$/); return m ? `${esc(m[1])} <span class="n">${m[2]}</span>` : esc(label); };
  nav.innerHTML = secs.length > 1 ? `<button data-jump-to="top" title="Back to the search box" aria-label="Back to the search box">↑</button>${secs.map(s => `<button data-jump-to="${esc(s.id)}">${chip(s.dataset.jump)}</button>`).join('')}` : '';
  nav.classList.toggle('hidden', secs.length < 2);
  document.documentElement.style.setProperty('--head', `${document.querySelector('.top').offsetHeight + 8}px`);
  spy();
}

// Highlight the chip of the card at the top of the view.
function spy() {
  const head = document.querySelector('.top').offsetHeight + 12;
  let current = null;
  for (const s of document.querySelectorAll('#out [data-jump]')) if (s.getBoundingClientRect().top <= head) current = s.id;
  for (const b of $('jump').querySelectorAll('[data-jump-to]')) b.classList.toggle('on', b.dataset.jumpTo === current);
}
let spyRaf = 0;
window.addEventListener('scroll', () => { if (!spyRaf) spyRaf = requestAnimationFrame(() => { spyRaf = 0; spy(); }); }, { passive: true });

document.addEventListener('click', e => {
  const t = e.target.closest('[data-jump-to]');
  if (!t) return;
  if (t.dataset.jumpTo === 'top') { window.scrollTo({ top: 0 }); $('q').focus({ preventScroll: true }); return; }
  const el = $(t.dataset.jumpTo);
  if (!el) return;
  const d = el.querySelector('details');
  if (d && el.classList.contains('background')) d.open = true;
  el.scrollIntoView({ block: 'start' });   // instant: a smooth scroll over a long trace takes over a second
});

// ---------------- stop actions (opt-in) ----------------


function renderActions() {
  const card = $('actionsCard');
  if (!card || !S.last) return;
  const acts = settings.actionsEnabled ? availableActions(S.last.ev, { stuckMinutes: settings.stuckMinutes }) : [];
  card.classList.toggle('hidden', !acts.length);
  if (!acts.length) return;
  const parts = ['<h2>Stop AI Agent processing</h2>',
    '<div class="hint">These change the instance. The extension does not run them: it opens Scripts - Background with the script filled in, in dry-run mode. Read the output, then set DRY_RUN = false and run again.</div>',
    `<div class="row buttons" style="margin-top:8px">${acts.map(a => `<button data-act="${esc(a.id)}" ${a.open ? '' : 'title="Nothing open to stop"'}>${esc(a.label)}</button>`).join('')}</div>`];
  if (S.actionView) {
    parts.push(`<div class="consent"><b>${esc(S.actionView.action.label)}</b><div class="fd">${esc(S.actionView.action.detail)}</div>
      ${S.actionView.action.open ? '' : '<div class="warn">The run does not look open any more; the script will skip records already in a final state.</div>'}
      <details open><summary class="hint">Script (${S.actionView.script.split('\n').length} lines)</summary><pre>${esc(S.actionView.script)}</pre></details>
      <div class="row buttons"><button class="primary" id="actOpen">Open in Scripts - Background</button><button id="actCopy">Copy script</button><button id="actClose">Close</button></div>
      <div class="hint">Supported alternatives: Cancel on the agentic workflow card, Deactivate in AI Agent Studio, or the AI Control Tower kill switch.</div></div>`);
  }
  card.innerHTML = parts.join('');
}

async function openScriptsBackground(script) {
  try { await navigator.clipboard.writeText(script); } catch (e) {}
  // The script targets the instance the trace came from, not whatever tab is active now.
  const origin = S.origin;
  const t = await chrome.tabs.create({ url: `${origin}/sys.scripts.do`, active: true });
  const ready = new Promise(resolve => {
    const done = (id, info) => { if (id === t.id && info.status === 'complete') { chrome.tabs.onUpdated.removeListener(done); resolve(); } };
    chrome.tabs.onUpdated.addListener(done);
    setTimeout(() => { chrome.tabs.onUpdated.removeListener(done); resolve(); }, 15000);
  });
  await ready;
  let filled = false;
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: t.id }, world: 'MAIN', func: pageFillScript, args: [script] });
    filled = Boolean(res?.result?.ok);
  } catch (e) {}
  progress(filled ? 'Script filled into Scripts - Background (also copied). Review it and click Run; it starts as a dry run.'
    : 'Opened Scripts - Background. The script is on your clipboard: paste it into the box, review, and click Run.');
}

document.addEventListener('click', e => {
  const t = e.target.closest('[data-act], #actOpen, #actCopy, #actClose');
  if (!t || !S.last) return;
  if (t.dataset.act) {
    const a = availableActions(S.last.ev, { stuckMinutes: settings.stuckMinutes }).find(x => x.id === t.dataset.act);
    S.actionView = a ? { action: a, script: a.script() } : null;
    renderActions();
  } else if (t.id === 'actOpen' && S.actionView) openScriptsBackground(S.actionView.script);
  else if (t.id === 'actCopy' && S.actionView) navigator.clipboard.writeText(S.actionView.script).then(() => progress('Script copied.'));
  else if (t.id === 'actClose') { S.actionView = null; renderActions(); }
});

// ---------------- Claude ----------------


function renderClaude() {
  const card = $('claudeCard');
  if (!card || !S.last) return;
  const hasKey = Boolean(settings.claudeKey);
  const turns = S.claude ? S.claude.transcript() : [];
  const parts = [`<h2>Claude analysis</h2>`];
  if (!turns.length && S.claudeState.phase === 'idle') {
    parts.push(`<div class="hint">${hasKey ? `Send a redacted summary of this trace to ${esc(modelLabel())} for a written root-cause analysis. You can ask follow-ups after.` : 'Add your Anthropic API key in settings to analyse here, or copy the prompt and paste it into claude.ai.'}</div>`);
  }
  turns.forEach((m, i) => {
    if (m.role === 'user') { if (i > 0) parts.push(`<div class="q">You: ${esc(m.content)}</div>`); }
    else parts.push(`<div class="answer">${mdToHtml(m.content)}</div>`);
  });
  if (S.claudeState.phase === 'streaming') {
    if (S.claudeState.pendingQ && turns.length) parts.push(`<div class="q">You: ${esc(S.claudeState.pendingQ)}</div>`);
    parts.push(`<div class="answer">${S.claudeState.streaming ? mdToHtml(S.claudeState.streaming) : '<span class="hint">Claude is reading the evidence…</span>'}</div>`);
  }
  if (S.claudeState.error) parts.push(`<div class="warn">⚠ ${esc(S.claudeState.error)}</div>`);
  if (S.claudeState.consent) {
    const c = compactEvidence(S.last.ev, S.last.rca, { redact: true, includeBodies: settings.claudeBodies });
    parts.push(`<div class="consent"><b>Send this trace to Claude?</b>
      <ul><li>About ${Math.round(c.chars / 1000)} KB of redacted evidence and the rule findings</li>
      <li>To api.anthropic.com, model ${esc(settings.claudeModel)}, billed to your key</li>
      <li>Prompt, response and tool input/output bodies: ${settings.claudeBodies ? 'included (redacted, truncated)' : 'left out'}</li></ul>
      <details><summary class="hint">Preview what is sent</summary><pre>${esc(JSON.stringify(c.data, null, 1).slice(0, 30000))}</pre></details>
      <label class="chk"><input type="checkbox" id="claudeDontAsk"> Don't ask again</label>
      <div class="row buttons"><button class="primary" id="claudeSend">Send</button><button id="claudeCancel">Cancel</button></div></div>`);
  }
  const streaming = S.claudeState.phase === 'streaming';
  if (!S.claudeState.consent) {
    const btns = [];
    if (!turns.length) btns.push(`<button class="primary" id="claudeGo" ${!hasKey || streaming ? 'disabled' : ''}>Analyse with Claude</button>`);
    if (streaming) btns.push(`<button id="claudeStop">Stop</button>`);
    btns.push(`<button id="claudePaste" title="Copy the full prompt and open claude.ai">Copy prompt for claude.ai</button>`);
    parts.push(`<div class="row buttons" style="margin-top:8px">${btns.join('')}</div>`);
    if (turns.length && !streaming) parts.push(`<div class="followup"><input type="text" id="claudeQ" placeholder="Ask a follow-up about this trace"><button id="claudeAsk">Ask</button></div>`);
  }
  if (S.claudeState.usage) parts.push(`<div class="meta-line">${esc(settings.claudeModel)} · ${S.claudeState.usage.input_tokens ?? '?'} in / ${S.claudeState.usage.output_tokens ?? '?'} out tokens</div>`);
  card.innerHTML = parts.join('');
}

const modelLabel = () => (CLAUDE_MODELS.find(m => m.id === settings.claudeModel)?.label || settings.claudeModel).replace(/ \(.*\)$/, '');

function claudeStart() {
  if (!settings.claudeKey) { $('settings').classList.remove('hidden'); $('setKey').focus(); return; }
  if (!settings.claudeConfirmed) { S.claudeState = { ...S.claudeState, consent: true, error: '' }; renderClaude(); return; }
  claudeAsk(null);
}

async function claudeAsk(question) {
  if (!S.last) return;
  // The chat belongs to its session: a stream keeps writing there if the user switches tabs,
  // and the card is only re-rendered while that session is on screen.
  const sess = S;
  if (!sess.claude) sess.claude = new ClaudeSession({ ev: sess.last.ev, rca: sess.last.rca, settings });
  sess.claudeState = { ...sess.claudeState, phase: 'streaming', streaming: '', error: '', consent: false, pendingQ: question || '' };
  renderClaude();
  let raf = 0;
  try {
    const res = await sess.claude.ask(question, text => {
      sess.claudeState.streaming = text;
      if (sess === S && !raf) raf = requestAnimationFrame(() => { raf = 0; renderClaude(); });
    });
    sess.claudeState.usage = res.usage;
    if (res.stopReason === 'max_tokens') sess.claudeState.error = 'The answer hit the length limit; ask Claude to continue.';
  } catch (e) {
    sess.claudeState.error = e?.name === 'AbortError' ? 'Stopped.' : String(e?.message || e);
  } finally {
    cancelAnimationFrame(raf);
    sess.claudeState.phase = 'idle'; sess.claudeState.streaming = ''; sess.claudeState.pendingQ = '';
    if (sess === S) renderClaude();
  }
}

async function claudePaste() {
  if (!S.last) return;
  const c = compactEvidence(S.last.ev, S.last.rca, { redact: true, includeBodies: settings.claudeBodies });
  await navigator.clipboard.writeText(buildPastePrompt(c));
  progress(`Prompt copied (${Math.round(c.chars / 1000)} KB, redacted). Paste it into the new claude.ai chat.`);
  chrome.tabs.create({ url: 'https://claude.ai/new' });
}

document.addEventListener('click', e => {
  const id = e.target?.id;
  if (id === 'claudeGo') claudeStart();
  else if (id === 'claudeStop') S.claude?.stop();
  else if (id === 'claudePaste') claudePaste();
  else if (id === 'claudeCancel') { S.claudeState.consent = false; renderClaude(); }
  else if (id === 'claudeSend') {
    if ($('claudeDontAsk')?.checked) { settings.claudeConfirmed = true; $('setAsk').checked = false; chrome.storage.local.set({ settings }).catch(() => {}); }
    claudeAsk(null);
  } else if (id === 'claudeAsk') { const q = $('claudeQ').value.trim(); if (q) claudeAsk(q); }
});
document.addEventListener('keydown', e => {
  if (e.target?.id === 'claudeQ' && e.key === 'Enter') { const q = e.target.value.trim(); if (q) claudeAsk(q); }
});

function findingsHtml(findings) {
  const shown = findings.filter(f => S.sevFilter.has(f.severity));
  if (!findings.length) return '<div class="hint">No rule fired. The run looks clean, or the evidence was not readable with your access.</div>';
  return shown.map(f => `<div class="finding">
      <div class="ft"><span class="sev ${f.severity}">${f.severity}</span>${esc(f.title)}</div>
      ${f.detail ? `<div class="fd">${esc(f.detail)}</div>` : ''}
      ${f.fix ? `<div class="fx"><b>Fix:</b> ${esc(f.fix)}</div>` : ''}
      ${evidenceLinks(f)}
      <div class="rid">${esc(f.id)} · ${esc(f.category)}</div></div>`).join('');
}

// Chips that open the records a finding was raised from (same data-open handler as the timeline).
const EV_LABEL = { ...KIND_LABEL, skill: 'Skill', acl: 'ACL', syslog: 'System log', http: 'HTTP call', flow: 'Flow', rca: 'Caller access', trigger: 'Trigger',
  mcpLog: 'MCP call', a2aHistory: 'External agent', genaiMetric: 'Guardrail metric', flowLog: 'Flow log', nluLog: 'NLU prediction', txn: 'Transaction', agentConfig: 'Agent config', oneExtendUsage: 'OneExtend usage', searchEvent: 'Search event' };
function evidenceLinks(f) {
  const refs = (f.evidence || []).map(e => ({ id: e.id, table: evidenceTable(S.last?.ev, e.table), label: e.label || EV_LABEL[e.table] || 'Record' })).filter(e => e.table && e.id);
  if (!refs.length) return '';
  const total = refs.reduce((m, e) => ((m[e.label] = (m[e.label] || 0) + 1), m), {});
  const seen = {};
  return `<div class="ev-links">${refs.slice(0, 6).map(e => {
    const n = (seen[e.label] = (seen[e.label] || 0) + 1);
    return `<a href="#" data-open="${esc(e.table)}|${esc(e.id)}" title="Open ${esc(e.table)} record">${esc(e.label)}${total[e.label] > 1 ? ' ' + n : ''} ↗</a>`;
  }).join('')}</div>`;
}

const val = (row, f) => { const x = row?.[f]; return x && typeof x === 'object' && 'display_value' in x ? (x.display_value || x.value) : x; };
function rowsTable(sec, i) {
  if (!sec.rows.length) return '<div class="hint">No rows.</div>';
  const first = sec.rows[0];
  const stateF = Object.keys(first).find(k => /^(state|status|level)$/.test(k)) || Object.keys(first).find(k => /state|status/.test(k));
  const nameF = ['number', 'name', 'display_name', 'label', 'objective', 'message', 'short_description', 'source'].find(k => k in first);
  return `<table><tr><th style="width:52%">Record</th><th>State</th><th>Created</th></tr>
    ${sec.rows.slice(0, 200).map((r, j) => `<tr>
      <td><a href="#" data-open="${esc(sec.table)}|${esc(val(r, 'sys_id'))}">${esc(String(val(r, nameF) ?? val(r, 'sys_id') ?? '').slice(0, 160))}</a>
        <details><summary class="hint">fields</summary><pre>${esc(JSON.stringify(flatten(r), null, 1))}</pre></details></td>
      <td>${esc(stateF ? val(r, stateF) : '')}</td><td>${esc(val(r, 'sys_created_on') || '')}</td></tr>`).join('')}</table>`;
}
const flatten = r => Object.fromEntries(Object.entries(r).filter(([, x]) => x !== '' && !(x && typeof x === 'object' && x.value === '')).map(([k, x]) => [k, x && typeof x === 'object' && 'value' in x ? (x.display_value && x.display_value !== x.value ? `${x.display_value} (${x.value})` : x.value) : x]));

// ---------------- export ----------------

async function copyReport() {
  if (!S.last) return;
  const ev = redactEvidence(S.last.ev, { redact: settings.redact, includeBodies: settings.includeBodies });
  let md = toMarkdown(ev, S.last.rca, { redact: settings.redact });
  if (S.claude?.started) md += '\n\n## Claude analysis (' + settings.claudeModel + ')\n\n' + S.claude.transcript().map((m, i) => m.role === 'user' ? (i ? `**Q: ${m.content}**` : '') : m.content).filter(Boolean).join('\n\n');
  await navigator.clipboard.writeText(md);
  progress('Report copied to clipboard' + (settings.redact ? ' (redacted)' : ''));
}
function downloadJson() {
  if (!S.last) return;
  const ev = redactEvidence(S.last.ev, { redact: settings.redact, includeBodies: settings.includeBodies });
  const blob = new Blob([JSON.stringify({ evidence: ev, rca: redactRca(S.last.rca, { redact: settings.redact }), claude: S.claude?.started ? { model: settings.claudeModel, transcript: S.claude.transcript() } : undefined }, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `sn-ai-trace-${(ev.root?.sysId || 'run').slice(0, 8)}-${Date.now()}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

// ---------------- wiring ----------------

document.addEventListener('click', e => {
  const t = e.target.closest('[data-trace],[data-open],[data-sev]');
  if (!t) return;
  e.preventDefault();
  if (t.dataset.trace) { $('q').value = t.dataset.trace; traceInput(t.dataset.trace); }
  else if (t.dataset.open) {
    const [table, id] = t.dataset.open.split('|');
    const url = recordUrl(S.origin, table, id);
    if (url) chrome.tabs.create({ url });
  } else if (t.dataset.sev) {
    const s = t.dataset.sev;
    S.sevFilter.has(s) ? S.sevFilter.delete(s) : S.sevFilter.add(s);
    t.classList.toggle('on');
    $('findings').innerHTML = findingsHtml(S.last.rca.findings);
  }
});
$('btnTrace').addEventListener('click', () => traceInput($('q').value));
$('q').addEventListener('keydown', e => { if (e.key === 'Enter') traceInput($('q').value); });
function tracePage(url) {
  const p = parseSnUrl(url);
  if (!p.sysId) { progress('No sys_id in the page URL. Open the agent, plan, tool, skill or business record first.'); return; }
  $('q').value = p.sysId;
  run(col => col.trace(url));
}
$('btnPage').addEventListener('click', async () => { await refreshTab(); tracePage(tab?.url); });

// Right-click menu and keyboard shortcut (background.js) open the panel and leave the request in
// session storage; the panel picks it up on load, or at once when it is already open.
let lastPendingAt = 0;
async function takePending() {
  let p;
  try { p = (await chrome.storage.session.get('pendingTrace')).pendingTrace; } catch (e) { return; }
  if (!p || p.at === lastPendingAt || Date.now() - p.at > 20000) return;
  try { const w = await chrome.windows.getCurrent(); if (p.windowId && w?.id !== p.windowId) return; } catch (e) {}
  lastPendingAt = p.at;
  chrome.storage.session.remove('pendingTrace').catch(() => {});
  if (!(await refreshTab())) return;
  if (S.busy) { progress('A trace is still running. Try again when it finishes.'); return; }
  if (p.text) { $('q').value = p.text; traceInput(p.text); return; }
  tracePage([p.frameUrl, p.pageUrl].find(u => u && parseSnUrl(u).sysId) || p.pageUrl);
}
chrome.storage.session?.onChanged?.addListener(ch => { if (ch.pendingTrace?.newValue) takePending(); });

// Show the shortcuts Chrome actually assigned. Chrome skips a suggested key that another extension
// already holds, and leaves the command without one: say "not set" rather than advertise a key
// that does nothing.
const SHORTCUTS = [['trace-page', 'Trace this page'], ['_execute_action', 'Open the panel']];
async function renderShortcuts() {
  let cmds = [];
  try { cmds = await chrome.commands.getAll(); } catch (e) { return; }
  const key = name => cmds.find(c => c.name === name)?.shortcut || '';
  $('keys').innerHTML = SHORTCUTS.map(([name, label]) =>
    `${esc(label)}: ${key(name) ? `<kbd>${esc(key(name))}</kbd>` : '<span class="warn">not set</span>'}`).join(' · ');
  const trace = key('trace-page');
  $('btnPage').title = `Trace the record open in the current tab (${trace || 'no shortcut set: see Settings'}). Also on the right-click menu of ServiceNow pages.`;
}
renderShortcuts();
$('btnKeys').addEventListener('click', () => chrome.tabs.create({ url: 'chrome://extensions/shortcuts' }));
$('btnRecent').addEventListener('click', () => run(col => col.recentFailures({ days: 7 })));
$('btnSettings').addEventListener('click', () => {
  // Re-read on open: the user may have just changed a key on the shortcuts page.
  if ($('settings').classList.toggle('hidden') === false) renderShortcuts();
});
for (const id of ['setWindow', 'setRows', 'setStuck', 'setRedact', 'setBodies', 'setActions', 'setKey', 'setModel', 'setClaudeBodies', 'setAsk']) $(id).addEventListener('change', saveSettings);
$('btnCopy').addEventListener('click', copyReport);
$('btnJson').addEventListener('click', downloadJson);
$('btnGrant').addEventListener('click', async () => {
  const host = new URL(tab.url).host;
  try { await chrome.permissions.request({ origins: [`https://${host}/*`] }); } catch (e) {}
  refreshTab();
});
chrome.tabs.onActivated.addListener(() => refreshTab());
chrome.tabs.onUpdated.addListener((id, info) => { if (info.url || info.status === 'complete') refreshTab(); });

loadSettings().then(loadSnapshots).then(refreshTab).then(takePending);
