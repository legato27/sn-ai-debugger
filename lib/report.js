// Markdown report for pasting into an incident, a Claude chat or a HI case.
import { redactText } from './redact.js';
import { runLogs, logsAsText } from './logs.js';
import { fmtDur } from './waterfall.js';

// Findings point at their evidence with the collector's logical keys (plan, toolExec, genaiLog…)
// or, for rows found by name, a real table. Map a key to the table it was read from on this instance.
const FIXED_TABLES = { acl: 'sys_security_acl', syslog: 'syslog' };
export function evidenceTable(ev, key) {
  if (!key) return null;
  return FIXED_TABLES[key] || ev?.meta?.tables?.[key] || (key.includes('_') ? key : null);
}
const evidenceRefs = (ev, f) => (f.evidence || []).map(e => ({ ...e, table: evidenceTable(ev, e.table) })).filter(e => e.table && e.id);

export function toMarkdown(ev, rca, { redact = true } = {}) {
  const r = s => (redact ? redactText(s) : s);
  const L = [];
  const root = ev.root || {};
  L.push(`# ServiceNow AI trace: ${root.label || 'unresolved'} ${root.display ? '— ' + r(root.display) : ''}`);
  L.push('');
  L.push(`- Instance: ${ev.meta?.instance || '?'}`);
  L.push(`- Traced: ${ev.meta?.startedAt} by ${ev.user?.userName || '?'}${ev.user?.isAdmin ? ' (admin)' : ''}`);
  if (root.sysId) L.push(`- Root: ${root.table} / ${root.sysId}`);
  if (ev.platform?.family) L.push(`- Release: ${ev.platform.family}${ev.platform.patch ? ' patch ' + ev.platform.patch : ''}`);
  if (ev.meta?.window) L.push(`- Log window (UTC): ${ev.meta.window.from} → ${ev.meta.window.to}`);
  L.push(`- API calls: ${ev.meta?.apiCalls ?? '?'} (read-only)`);
  L.push('');
  if (rca.rootCause) {
    L.push('## Most likely root cause');
    L.push(`**[${rca.rootCause.severity}] ${r(rca.rootCause.title)}**`);
    if (rca.rootCause.detail) L.push('', r(rca.rootCause.detail));
    if (rca.rootCause.fix) L.push('', `Fix: ${r(rca.rootCause.fix)}`);
    const refs = evidenceRefs(ev, rca.rootCause);
    if (refs.length) L.push('', `Records: ${refs.slice(0, 5).map(e => `${e.table} / ${e.id}`).join(', ')}`);
    if (rca.alsoLikely?.length) L.push('', 'Also check:', ...rca.alsoLikely.map(a => `- [${a.severity}] ${r(a.title)}`));
    L.push('');
  }
  if ((ev.recordActivity || []).length) {
    L.push('## Otto activity on this record');
    for (const x of ev.recordActivity.slice(0, 25)) L.push(`- ${x.created || ''} · ${r(x.display)}${x.detail ? ` (${r(x.detail)})` : ''} · ${r(x.error || x.state || '')}${x.nested ? ' · nested call' : ''}`);
    L.push('');
  }
  L.push('## Findings');
  if (!rca.findings.length) L.push('No rule fired. The run looks clean, or the evidence was not readable.');
  else {
    L.push('| # | Severity | Rule | Finding | Fix |', '|---|---|---|---|---|');
    rca.findings.forEach((f, i) => L.push(`| ${i + 1} | ${f.severity} | ${f.id} | ${cell(r(f.title))}${f.detail ? '<br>' + cell(r(f.detail)) : ''} | ${cell(r(f.fix || ''))} |`));
  }
  L.push('');
  const agents = ev.norm?.agents || [];
  if (agents.length) {
    L.push('## Agents and tools');
    for (const a of agents) {
      L.push(`### ${r(a.name)} ${a.active === false ? '(inactive)' : ''}`);
      if (a.runAs) L.push(`Run as: ${r(a.runAs.name)} — roles: ${(a.runAs.roles || []).join(', ') || 'none'}`);
      for (const t of a.tools || []) L.push(`- Tool **${r(t.name)}** ${t.type ? '[' + t.type + ']' : ''} ${t.executionMode ? '· ' + t.executionMode : ''} ${t.active === false ? '· inactive' : ''}${(t.deps || []).map(dp => ` · ${dp.table}: ${dp.found ? r(dp.name) : 'MISSING'}`).join('')}`);
      for (const acl of a.acls || []) L.push(`- ACL ${acl.name} (${acl.operation}) roles: ${acl.roles.join(', ') || 'none'}${acl.active ? '' : ' · inactive'}`);
    }
    L.push('');
  }
  if ((ev.norm?.toolExecs || []).length) {
    L.push('## Tool executions');
    L.push('| Tool | State | Duration | Error |', '|---|---|---|---|');
    for (const x of ev.norm.toolExecs) L.push(`| ${cell(r(x.toolName || x.display))} | ${x.state || ''} | ${x.durationMs != null ? Math.round(x.durationMs / 100) / 10 + ' s' : ''} | ${cell(r(String(x.error || '').slice(0, 200)))} |`);
    L.push('');
  }
  const wf = ev.waterfall;
  if (wf?.steps?.length) {
    L.push(`## Latency waterfall (${fmtDur(wf.totalMs)} total)`);
    if (wf.gaps.length) L.push(`Dead time: ${wf.gaps.map(g => `${fmtDur(g.ms)} after "${r(g.after)}" (${g.at} UTC)`).join('; ')}. Nothing recorded was running then.`);
    L.push('| Step | Start +ms | Duration | State |', '|---|---|---|---|');
    for (const s of wf.steps.slice(0, 40)) L.push(`| ${cell(r(s.label))} | +${fmtDur(s.offsetMs)} | ${fmtDur(s.durMs)} | ${s.failed ? 'FAILED' : s.state || ''} |`);
    L.push('');
  }
  if ((ev.timeline || []).length) {
    L.push(`## Conversation timeline (${ev.timeline.length} events${ev.timeline.length > 60 ? ', first 60' : ''})`);
    L.push('| Time (UTC) | Event | Who | State / error | Text |', '|---|---|---|---|---|');
    for (const e of ev.timeline.slice(0, 60)) L.push(`| ${String(e.t).slice(11)} | ${e.kind}${e.count > 1 ? ` ×${e.count}` : ''} | ${cell(r(e.who))} | ${cell(r([e.state, e.error].filter(Boolean).join(' · ')))} | ${cell(r(String(e.content || '').slice(0, 200)))} |`);
    L.push('');
  }
  const logs = runLogs(ev.norm);
  if (logs.length) {
    L.push(`## Run logs (${logs.length} lines${logs.length > 80 ? ', first 80' : ''})`);
    L.push('Every level, from this run\'s records and users\' sessions, oldest first.', '', '```');
    L.push(r(logsAsText(logs.slice(0, 80).map(l => ({ ...l, text: String(l.text).slice(0, 400) })))));
    L.push('```', '');
  }
  const bg = ev.background;
  if (bg && (bg.total || bg.flows)) {
    L.push('## Background (not from this run)');
    L.push(`${bg.total} errors${bg.flows ? ` and ${bg.flows} failed or waiting flows` : ''} were logged in the same minutes by other jobs and users. None names a record of this run or comes from its users' sessions, so they are left out of the findings and the timeline. Most frequent:`);
    for (const g of bg.groups.slice(0, 8)) L.push(`- ×${g.count} ${cell(r(g.source))}: ${cell(r(g.text))}`);
    L.push('');
  }
  if (ev.usage?.days?.length) {
    L.push('## Assist usage (7 days)');
    L.push([...ev.usage.days].reverse().map(d => `${d.date}: ${d.count ?? '?'}`).join(' · '));
    for (const c of ev.usage.caps || []) L.push(`Cap: ${c.name} = ${c.value} per day.`);
    L.push('');
  }
  if ((ev.plugins || []).length) {
    L.push('## AI app versions');
    for (const p of ev.plugins) L.push(`- ${p.scope} ${p.version || ''}${p.active ? '' : ' (inactive)'}`);
    L.push('');
  }
  L.push('## Evidence collected');
  for (const s of ev.sections || []) L.push(`- ${s.title} (${s.table}): ${s.rows.length} rows${s.status && s.status !== 'ok' ? ' · ' + s.status : ''}`);
  if ((ev.warnings || []).length) { L.push('', '## Warnings'); ev.warnings.forEach(w => L.push(`- ${r(w)}`)); }
  return L.join('\n');
}

const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, '<br>');
