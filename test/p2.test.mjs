// P2 features: latency waterfall and dead time, assist usage and daily caps, AI Search
// retrieval events, and the cross-instance config diff.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startMock, IDS } from './mock-instance.mjs';
import { makeHttpClient } from '../lib/sn-client.js';
import { Collector } from '../lib/collectors.js';
import { runRules } from '../lib/rules.js';
import { buildWaterfall, fmtDur } from '../lib/waterfall.js';
import { configSnapshot, diffSnapshots } from '../lib/diff.js';
import { toMarkdown } from '../lib/report.js';
import { redactEvidence } from '../lib/redact.js';

let mock, client;
const NOW = '2026-10-29T03:00:00Z';
before(async () => {
  mock = await startMock({ port: 0 });
  client = () => makeHttpClient(`http://127.0.0.1:${mock.port}`, { token: mock.token, user: { userID: IDS.me, userName: 'alex.admin' } });
});
after(() => mock.server.close());
const byId = (rca, id) => rca.findings.filter(f => f.id === id);

test('waterfall: a plan trace gets spans with offsets and durations, and the report shows it', async () => {
  const ev = await new Collector(client(), { windowMinutes: 2, now: NOW }).trace(IDS.plan);
  const wf = ev.waterfall;
  assert.ok(wf, 'plan traces get a waterfall');
  assert.ok(wf.steps.length >= 5, `expected spans for tasks, tools, LLM, MCP, A2A and flow; got ${wf.steps.length}`);
  const sorted = wf.steps.every((s, i, a) => i === 0 || a[i - 1].start <= s.start);
  assert.ok(sorted, 'steps are in start order');
  const exec2 = wf.steps.find(s => s.ref?.id === IDS.exec2);
  assert.equal(exec2.durMs, 38000, 'tool execution span uses its own start/end');
  assert.ok(exec2.failed, 'failed steps are marked');
  assert.ok(wf.totalMs >= 90000, 'total covers the plan window');
  const md = toMarkdown(redactEvidence(ev), runRules(ev, { now: NOW }));
  assert.match(md, /## Latency waterfall/);
  assert.match(md, /Evaluate Country Policy.*FAILED/);
});

test('waterfall: dead time is detected and RUN-DEADTIME fires on a gap mid-run', () => {
  const norm = {
    plan: { id: 'p1', created: '2026-10-29 02:00:00', updated: '2026-10-29 02:05:00', state: 'in_progress', createdBy: 'a' },
    tasks: [
      { id: 't1', display: 'Step one', created: '2026-10-29 02:00:00', updated: '2026-10-29 02:00:10', state: 'complete' },
      { id: 't2', display: 'Step two', created: '2026-10-29 02:03:10', updated: '2026-10-29 02:03:20', state: 'complete' },
    ],
  };
  const wf = buildWaterfall(norm);
  assert.equal(wf.gaps.length, 1);
  assert.equal(wf.gaps[0].ms, 180000);
  assert.equal(wf.gaps[0].after, 'Step one');
  const ev = { norm, user: null, sections: [], plugins: [], warnings: [] };
  const rca = runRules(ev, { now: NOW });
  const dead = byId(rca, 'RUN-DEADTIME');
  assert.equal(dead.length, 1);
  assert.match(dead[0].title, /Nothing ran for 3 min/);
  assert.match(dead[0].detail, /Between "Step one" and "Step two"/);
  assert.equal(fmtDur(180000), '3 min');
});

test('assist usage: daily counts are collected and the consumption cap raises USAGE-CAP', async () => {
  const ev = await new Collector(client(), { windowMinutes: 2, now: NOW }).trace(IDS.plan);
  assert.ok(ev.usage, 'usage collected when sys_gen_ai_usage_log exists');
  assert.equal(ev.usage.days.length, 7);
  assert.deepEqual(ev.usage.days[0], { date: '2026-10-29', count: 6 });
  assert.deepEqual(ev.usage.days[1], { date: '2026-10-28', count: 2 });
  assert.deepEqual(ev.usage.caps, [{ name: 'sn_hr.smartpriority_daily_assist_consumption_limit', value: 5 }]);
  const rca = runRules(ev, { now: NOW });
  const cap = byId(rca, 'USAGE-CAP');
  assert.equal(cap.length, 1);
  assert.match(cap[0].title, /6 of 5 today/);
  const md = toMarkdown(redactEvidence(ev), rca);
  assert.match(md, /## Assist usage \(7 days\)/);
  assert.match(md, /2026-10-29: 6/);
});

test('AI Search: a zero-result search by a run user raises SEARCH-NORESULTS and lands on the timeline', async () => {
  const ev = await new Collector(client(), { windowMinutes: 2, now: NOW }).trace(IDS.plan);
  assert.equal(ev.norm.search.length, 2, 'both window events collected');
  const rca = runRules(ev, { now: NOW });
  const nores = byId(rca, 'SEARCH-NORESULTS');
  assert.equal(nores.length, 1, 'only the run user\'s empty search is a finding');
  assert.match(nores[0].title, /travel policy Atlantis/);
  const se = ev.timeline.filter(e => /^AI Search:/.test(e.who || ''));
  assert.equal(se.length, 1, 'background user\'s search stays off the timeline');
  assert.match(se[0].content, /0 results.*Genius Result not shown/);
});

test('config diff: snapshots capture release, plugins, props, agents and tools; diff names what changed', async () => {
  const ev = await new Collector(client(), { windowMinutes: 2, now: NOW }).trace(IDS.plan);
  const a = configSnapshot(ev);
  assert.equal(a.release, 'brazil patch 5');
  assert.equal(a.plugins.sn_aia, '8.0.16');
  assert.equal(a.plugins.sn_nowassist_core, '7.1.0 (inactive)');
  assert.ok(a.agents['Travel Policy Advisor'].tools['Evaluate Country Policy'].includes('supervised'));
  assert.equal(a.props['sn_aia.kill_switch.mode'], 'enforce');
  assert.deepEqual(diffSnapshots(a, a), [], 'identical snapshots diff clean');

  const b = JSON.parse(JSON.stringify(a));
  b.plugins.sn_aia = '8.0.21';
  b.props['sn_aia.kill_switch.mode'] = 'warn_only';
  delete b.agents['Travel Policy Advisor'].tools['Evaluate Country Policy'];
  b.agents['Travel Policy Advisor'].instructions += '\n4. Always escalate.';
  const diffs = diffSnapshots(a, b);
  const paths = diffs.map(d => d.path);
  assert.ok(paths.includes('plugins › sn_aia'), paths.join(' | '));
  assert.ok(paths.includes('props › sn_aia.kill_switch.mode'));
  assert.ok(paths.includes('agents › Travel Policy Advisor › tools › Evaluate Country Policy'));
  assert.ok(paths.includes('agents › Travel Policy Advisor › instructions'));
  const missing = diffs.find(d => d.path.endsWith('Evaluate Country Policy'));
  assert.equal(missing.b, '(missing)');
});
