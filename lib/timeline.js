// One ordered view of a run: what the user and Virtual Agent said, what the agents said,
// which tools ran, which LLM calls were made, and the errors around them.
// Entry text lives in `content` so exports omit it unless bodies are switched on.
import { isErrorLevel } from './logs.js';
import { guardTriggered } from './rules.js';

const KIND_ORDER = { 'va-user': 0, 'agent-msg': 1, task: 2, llm: 3, tool: 4, guard: 4.5, 'va-bot': 5, error: 6 };

// Virtual Agent payloads are often JSON; pull the human-readable strings out of them.
export function extractText(raw, max = 2000) {
  if (raw == null) return '';
  const s = String(raw).trim();
  if (!/^[[{]/.test(s)) return s.slice(0, max);
  try {
    const out = [];
    const keys = /^(value|label|message|text|displayValue|display_value|title|header|content|body|prompt|question)$/i;
    const walk = (o, depth = 0) => {
      if (depth > 6 || out.join(' ').length > max) return;
      if (Array.isArray(o)) return o.forEach(x => walk(x, depth + 1));
      if (o && typeof o === 'object') for (const [k, x] of Object.entries(o)) {
        if (typeof x === 'string' && keys.test(k) && x.trim() && !/^[0-9a-f]{32}$/i.test(x)) out.push(x.trim());
        else if (typeof x === 'object') walk(x, depth + 1);
      }
    };
    walk(JSON.parse(s));
    return [...new Set(out)].join(' · ').slice(0, max) || s.slice(0, max);
  } catch (e) { return s.slice(0, max); }
}

// Who sent a VA message: 'user' or 'bot', from whatever fields the row carries.
export function vaSide(row) {
  const pick = (re) => { const k = Object.keys(row).find(x => re.test(x)); return k ? String(row[k]?.value ?? row[k] ?? '').toLowerCase() : ''; };
  const dir = pick(/^direction$/) || pick(/direction/);
  if (dir) return /in|request|user|received/.test(dir) && !/outbound/.test(dir) ? 'user' : 'bot';
  const sender = pick(/^(sender|is_agent|is_bot|author|source|message_type|type)$/);
  if (/user|requester|customer|inbound|false/.test(sender)) return 'user';
  return 'bot';
}

const short = (s, n = 160) => { s = s == null ? '' : String(s); return s.length > n ? s.slice(0, n) + '…' : s; };

export function buildTimeline(norm = {}, tables = {}) {
  const T = [];
  const add = (t, kind, who, content, extra = {}) => {
    if (!t) return;
    if (extra.ref) extra.ref = { ...extra.ref, table: tables[extra.ref.table] || extra.ref.table };
    T.push({ t, kind, who, content: content ?? '', ...extra });
  };
  for (const m of norm.vaMessages || []) add(m.created, m.side === 'user' ? 'va-user' : 'va-bot', m.side === 'user' ? 'User' : 'Virtual Agent', m.text, { ref: { table: 'vaMessage', id: m.id }, seq: m.seq });
  for (const m of norm.messages || []) add(m.created, 'agent-msg', m.role || 'Agent', m.content, { ref: { table: 'message', id: m.id } });
  for (const t of norm.tasks || []) add(t.created, 'task', t.display || 'Task', '', { state: t.state, error: short(t.error, 300), ref: { table: 'task', id: t.id } });
  for (const x of norm.toolExecs || []) add(x.created, 'tool', x.toolName || x.display || 'Tool', [x.input && `in: ${x.input}`, x.output && `out: ${x.output}`].filter(Boolean).join('\n'), { state: x.state, error: short(x.error, 300), durationMs: x.durationMs, ref: { table: 'toolExec', id: x.id } });
  for (const g of norm.genaiLogs || []) add(g.created, 'llm', [g.skill || g.source || 'LLM call', g.skill && g.source, g.model].filter(Boolean).join(' · '), g.response ? `response: ${g.response}` : '', { state: g.state, error: short(g.error, 300), durationMs: g.executionMs || undefined, ref: { table: 'genaiLog', id: g.id } });
  // AI Guardian: detections from guardian/guardrail tables and triggered guardrail metrics. A block
  // or mid-plan termination otherwise looks like an unexplained dead run on this timeline.
  for (const g of norm.guard || []) add(g.created, 'guard', 'AI Guardian', g.display || '', { state: g.state, error: short(g.error, 300), ref: { table: g.table || 'guard', id: g.id } });
  for (const m of norm.metrics || []) if (guardTriggered(m)) add(m.created, 'guard', `Guardrail: ${m.metric || m.display}`, m.value != null ? `result: ${m.value}` : '', { ref: { table: 'genaiMetric', id: m.id } });
  for (const m of norm.mcp || []) add(m.created, 'tool', `MCP: ${[m.toolName, m.server].filter(Boolean).join(' @ ') || m.display || 'tool call'}`, [m.input && `in: ${m.input}`, m.output && `out: ${m.output}`].filter(Boolean).join('\n'), { state: m.state, error: short(m.error, 300), durationMs: m.durationMs, ref: { table: 'mcpLog', id: m.id } });
  // AI Search queries by the run's users (rules.annotateLinks sets .link): the retrieval half of RAG.
  for (const se of norm.search || []) if (se.link) add(se.created, 'tool', `AI Search: ${short(se.term ?? '', 80)}`, [se.resultCount != null && `${se.resultCount} result${se.resultCount === 1 ? '' : 's'}`, se.geniusShown != null && `Genius Result ${se.geniusShown ? 'shown' : 'not shown'}`].filter(Boolean).join(' · '), { ref: { table: 'searchEvent', id: se.id } });
  for (const a of norm.a2a || []) add(a.created, 'task', `External agent: ${a.display || a.id}`, '', { state: a.state, error: short(a.error, 300), ref: { table: 'a2aHistory', id: a.id } });
  // Errors only when they belong to the run (rules.annotateLinks); a line without link information
  // (older evidence) is kept. The rest of the window is summarised by summarizeBackground().
  const ours = x => x.link !== null;
  for (const s of norm.syslog || []) if (isErrorLevel(s.level) && ours(s)) add(s.created, 'error', s.source || 'syslog', '', { error: short(s.logText, 300), ref: { table: 'syslog', id: s.id } });
  for (const f of norm.flows || []) if (/error|fail|cancel/i.test(`${f.state} ${f.stateValue}`) && ours(f)) add(f.updated || f.created, 'error', f.display || 'Flow', '', { state: f.state, error: short(f.error, 300), ref: { table: 'flow', id: f.id } });
  for (const l of norm.flowLogs || []) if (isErrorLevel(l.level) && l.link) add(l.created, 'error', 'flow log', '', { error: short(l.logText, 300), ref: { table: 'flowLog', id: l.id } });
  T.sort((a, b) => (a.t < b.t ? -1 : a.t > b.t ? 1 : (KIND_ORDER[a.kind] - KIND_ORDER[b.kind]) || ((a.seq ?? 0) - (b.seq ?? 0))));
  // The same error repeated within the run becomes one entry with a count.
  const seen = new Map();
  return T.filter(e => {
    if (e.kind !== 'error') return true;
    const k = `${e.who}|${errorKey(e.error)}`;
    if (seen.has(k)) { seen.get(k).count = (seen.get(k).count || 1) + 1; return false; }
    seen.set(k, e); return true;
  });
}

// Same error, different IDs, numbers or timestamps: one group.
// A short first line ("JavaScript evaluation error on:") says nothing alone, so the next line joins it.
const headline = s => { const l = String(s ?? '').split('\n').map(x => x.trim()).filter(Boolean); return l[0] && (l[0].length < 40 || /:$/.test(l[0])) && l[1] ? `${l[0]} ${l[1]}` : (l[0] || ''); };
const errorKey = s => headline(s).replace(/[0-9a-f]{32}/gi, '<id>').replace(/\d+/g, '#').slice(0, 120);

// Errors and failed flows in the time window that do not belong to the run, grouped by source and
// message, largest group first. Shown collapsed: they explain the noise without hiding it.
export function summarizeBackground(norm = {}) {
  const groups = new Map();
  let total = 0;
  for (const x of norm.syslog || []) {
    if (!isErrorLevel(x.level) || x.link !== null) continue;
    total++;
    const k = `${x.source || 'syslog'}|${errorKey(x.logText)}`;
    const g = groups.get(k) || { source: x.source || 'syslog', text: short(headline(x.logText), 160), count: 0, last: x.created, id: x.id };
    g.count++; if (x.created > g.last) { g.last = x.created; g.id = x.id; }
    groups.set(k, g);
  }
  const flows = (norm.flows || []).filter(f => f.link === null && /error|fail|cancel|wait/i.test(`${f.state} ${f.stateValue}`)).length;
  return { total, flows, groups: [...groups.values()].sort((a, b) => b.count - a.count) };
}

export const KIND_LABEL = { 'va-user': 'User', 'va-bot': 'Virtual Agent', 'agent-msg': 'Agent message', task: 'Task', tool: 'Tool call', llm: 'LLM call', guard: 'AI Guardian', error: 'Error' };
