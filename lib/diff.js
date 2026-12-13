// Cross-instance config diff: "works in dev, fails in prod" usually comes down to a version, a
// property, a flag or an instruction that differs. A snapshot is built from each trace's evidence
// and kept per instance (latest wins, local extension storage only); the diff is a pure function
// over two snapshots, so it is unit-testable and sends nothing anywhere.

const trim = (s, n = 4000) => { s = s == null ? '' : String(s); return s.length > n ? s.slice(0, n) : s; };

export function configSnapshot(ev) {
  if (!ev?.root) return null;
  const n = ev.norm || {};
  const snap = {
    instance: ev.meta?.instance || '', at: ev.meta?.finishedAt || ev.meta?.startedAt || '',
    root: { kind: ev.root.kind, name: ev.root.display || '' },
    release: ev.platform?.family ? `${ev.platform.family}${ev.platform.patch ? ' patch ' + ev.platform.patch : ''}` : '',
    plugins: {}, props: {}, agents: {}, prompts: {}, triggers: {},
  };
  for (const p of ev.plugins || []) snap.plugins[p.scope] = `${p.version || '?'}${p.active ? '' : ' (inactive)'}`;
  for (const [k, x] of Object.entries(ev.platform?.props || {})) snap.props[k] = trim(x, 200);
  for (const a of n.agents || []) snap.agents[a.name || a.id] = {
    active: a.active, runAs: a.runAs?.userName || '',
    description: trim(a.description), instructions: trim(a.instructions),
    flags: Object.fromEntries((a.configFlags || []).map(f => [f.field, String(f.value)])),
    tools: Object.fromEntries((a.tools || []).map(t => [t.name || t.id,
      `${t.missing ? 'missing' : t.active === false ? 'inactive' : 'active'}${t.executionMode ? ' · ' + t.executionMode : ''}`])),
  };
  for (const pc of Object.values(n.promptConfigs || {})) if (pc?.name) snap.prompts[pc.name] = pc.maxTokens ?? null;
  for (const t of n.triggers || []) snap.triggers[t.display || t.name || t.id] = t.active;
  return snap;
}

const isObj = x => x && typeof x === 'object' && !Array.isArray(x);
const show = x => (x === undefined ? '(missing)' : x === null ? '(empty)' : typeof x === 'string' ? x : JSON.stringify(x));

// Flat list of differences between two snapshots: [{ path, a, b }]. 'instance' and 'at' are
// identity, not configuration, so they are not compared.
export function diffSnapshots(a, b, { maxDiffs = 200 } = {}) {
  const out = [];
  const walk = (x, y, path) => {
    if (out.length >= maxDiffs) return;
    if (isObj(x) && isObj(y)) {
      for (const k of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) walk(x[k], y[k], path ? `${path} › ${k}` : k);
      return;
    }
    const sx = show(x), sy = show(y);
    if (sx !== sy) out.push({ path, a: sx, b: sy });
  };
  const pick = s => ({ release: s.release, plugins: s.plugins, props: s.props, agents: s.agents, prompts: s.prompts, triggers: s.triggers });
  walk(pick(a || {}), pick(b || {}), '');
  return out;
}
