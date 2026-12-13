// Latency waterfall: the run's steps as time spans, so "the agent is slow" has a 10-second answer.
// Pure over the evidence model. Spans come from the records' own timestamps: tool executions carry
// start/end, Gen AI calls carry an execution time (their created time is treated as the start —
// fine for relative scale, which is what a waterfall reads by), tasks and flows span created→updated.

const FAIL = /fail|error|cancel|abort|terminat|timed?[\s_-]?out|reject/i;
const ms = t => (t ? Date.parse(String(t).replace(' ', 'T') + 'Z') : NaN);

export function buildWaterfall(norm = {}, { gapMs = 5000 } = {}) {
  const steps = [];
  const push = (label, kind, startT, endT, { durMs, state, stateValue, error, ref } = {}) => {
    const start = ms(startT);
    if (!Number.isFinite(start)) return;
    let end = Number.isFinite(ms(endT)) ? ms(endT) : start;
    if (durMs != null && Number.isFinite(durMs)) end = start + durMs;
    steps.push({ label, kind, start, end: Math.max(end, start), state, failed: FAIL.test(`${state ?? ''} ${stateValue ?? ''}`) || Boolean(error && String(error).trim()), ref });
  };
  for (const t of norm.tasks || []) push(t.display || 'Task', 'task', t.created, t.updated, { state: t.state, stateValue: t.stateValue, error: t.error, ref: { table: 'task', id: t.id } });
  for (const x of norm.toolExecs || []) push(x.toolName || x.display || 'Tool', 'tool', x.created, x.updated, { durMs: x.durationMs, state: x.state, stateValue: x.stateValue, error: x.error, ref: { table: 'toolExec', id: x.id } });
  for (const g of norm.genaiLogs || []) push(`LLM: ${g.skill || g.source || 'call'}`, 'llm', g.created, null, { durMs: g.executionMs ?? 0, state: g.state, stateValue: g.stateValue, error: g.error, ref: { table: 'genaiLog', id: g.id } });
  for (const m of norm.mcp || []) push(`MCP: ${m.toolName || m.display || 'call'}`, 'tool', m.created, m.updated, { durMs: m.durationMs, state: m.state, stateValue: m.stateValue, error: m.error, ref: { table: 'mcpLog', id: m.id } });
  for (const a of norm.a2a || []) push(`A2A: ${a.display || a.id}`, 'task', a.created, a.updated, { state: a.state, stateValue: a.stateValue, error: a.error, ref: { table: 'a2aHistory', id: a.id } });
  for (const f of norm.flows || []) if (f.link) push(`Flow: ${f.display || f.name}`, 'tool', f.created, f.updated, { state: f.state, stateValue: f.stateValue, error: f.error, ref: { table: 'flow', id: f.id } });
  if (steps.length < 2) return null;

  steps.sort((a, b) => a.start - b.start || a.end - b.end);
  const t0 = norm.plan ? Math.min(ms(norm.plan.created) || Infinity, steps[0].start) : steps[0].start;
  const t1 = Math.max(norm.plan ? ms(norm.plan.updated) || 0 : 0, ...steps.map(s => s.end));

  // Dead time: stretches where nothing recorded was running. The biggest one is usually the wait
  // the user felt — a queued job, a supervised approval, or a provider that answered late.
  const gaps = [];
  let covered = steps[0].end, prev = steps[0];
  for (const s of steps.slice(1)) {
    if (s.start - covered > gapMs) gaps.push({ ms: s.start - covered, after: prev.label, before: s.label, at: new Date(covered).toISOString().slice(0, 19).replace('T', ' ') });
    if (s.end >= covered) { covered = s.end; prev = s; }
  }
  gaps.sort((a, b) => b.ms - a.ms);

  const totalMs = t1 - t0;
  return {
    t0, t1, totalMs,
    steps: steps.map(s => ({ ...s, offsetMs: s.start - t0, durMs: s.end - s.start })),
    gaps: gaps.slice(0, 3),
  };
}

export const fmtDur = msv => (msv >= 60000 ? `${Math.round(msv / 6000) / 10} min` : msv >= 1000 ? `${Math.round(msv / 100) / 10} s` : `${Math.round(msv)} ms`);
