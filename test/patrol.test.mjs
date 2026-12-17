// Offline only: synthetic property cases, a mocked Sonar reader, fake agents and a tmp dir.
// Nothing here contacts SonarQube, a model provider or any other live service.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { batch, allowance, meter, observe, review, plan } from '../src/patrol.mjs';

const SRC = 'c'.repeat(40);
const HEX = /^[0-9a-f]{64}$/;
const sha = (s) => createHash('sha256').update(s).digest('hex');
const tempDir = () => mkdtempSync(join(tmpdir(), 'patrol-'));
const quiet = () => {}; // emitter that keeps no events

/** Usage whose worst-case microdollar cost (input*0.3 + output*1.2) is exactly `used`. */
const usage = (used) => ({ usage: { inputTokens: Math.floor(used / 0.3), outputTokens: 0 }, costUsd: used / 1e6, value: 'ok' });
const micro = (used) => used / 1e6;

/** One Sonar issue: eligible only as javascript:/typescript: on src/ files. */
const sonarIssue = (key, over = {}) => ({
  key, rule: 'javascript:S1854', severity: 'MAJOR', component: 'nightshift-dev:src/a.js', line: 3, ...over,
});

/** Mocked api/* reader: exhaustive page, one stable analysis key, a chosen gate. */
function reader({ issues = [], gate = 'OK', open = issues.length, revision = SRC, key = 'A1' } = {}) {
  const calls = [];
  const get = async (path) => {
    calls.push(path);
    if (path.startsWith('project_analyses/')) return { analyses: [{ key, revision }] };
    if (path.startsWith('issues/')) return { total: open, p: 1, ps: 500, issues };
    return { projectStatus: { status: gate } };
  };
  return { get, calls };
}

/** Fake agents: no process, no network. Records every call. */
function fakeAgents(over = {}) {
  const calls = [];
  // Cheap but arithmetically valid: 132 input tokens cost 39.6 microdollars, rounded up to 40.
  const low = (value) => ({ value, usage: { inputTokens: 132, outputTokens: 0 }, costUsd: micro(40) });
  return {
    calls,
    scout: async (issues) => { calls.push('scout'); return low(issues[0].key); },
    fix: async (issue) => { calls.push('fix:' + issue.key); return { sha: 'a'.repeat(64), usage: { inputTokens: 132, outputTokens: 0 }, costUsd: micro(40) }; },
    reviewer: async (evidence) => { calls.push({ role: 'reviewer', evidence }); return over.reviewer ? over.reviewer(evidence) : low('READY'); },
    editor: async (counters) => { calls.push({ role: 'editor', counters }); return over.editor ? over.editor(counters) : low('handoff summary'); },
  };
}

const roles = (calls) => calls.map((c) => (typeof c === 'string' ? c : c.role));

test('batch is reproducible, and deep runs 24 cases pinned at 500', () => {
  assert.deepEqual(batch(0, 0, false), batch(0, 0, false));
  assert.deepEqual(batch(3, 7, true), batch(3, 7, true));
  const shallow = batch(1, 2, false);
  const deep = batch(1, 2, true);
  assert.deepEqual([shallow.first, shallow.count, deep.count], [1_000_003, 12, 24]);
  assert.equal(shallow.first, deep.first, 'deep only changes the case sizes');
  assert.match(deep.digest, HEX);
  assert.notEqual(batch(1, 2, false).digest, batch(1, 2, true).digest);

  const sizes = [];
  const run = (i, size) => { sizes.push(size); return { digest: String(i), keys: 0 }; };
  batch(0, 0, true, run);
  assert.deepEqual(sizes, Array(24).fill(500));
  sizes.length = 0;
  batch(0, 0, false, run);
  assert.equal(sizes.length, 12);
  assert.ok(sizes.every((n) => n >= 1 && n <= 500));
  // 1 + (i*127 % 500) covers 1..500 over a run of 500 seeds.
  assert.equal(Math.max(...Array.from({ length: 500 }, (_, i) => 1 + (i * 127) % 500)), 500);
});

test('batch digests its rows in order and sums the key union', () => {
  // Distinct digests per case, so the batch digest tracks both the cases and their order.
  const run = (i) => ({ digest: 'd' + i, keys: 2 });
  assert.equal(batch(0, 0, false, run).keys, 24);
  assert.notEqual(batch(0, 0, false, run).digest, batch(0, 0, false, (i) => ({ digest: 'd' + i + 'x', keys: 2 })).digest);
  // A failing case propagates: sweep is what maps it to EINVARIANT.
  assert.throws(() => batch(0, 0, false, () => { throw new Error('boom'); }), /boom/);
});

test('meter reserves before dispatch, then records the usage it actually charged', async () => {
  const seen = [];
  const out = await meter(0, (event, data) => seen.push([event, data.role, data.microUsd]))('scout', async () => usage(20));
  assert.deepEqual(seen, [['reserved', 'scout', 100_000], ['usage', 'scout', 20]]);
  assert.deepEqual(out, { value: 'ok', sha: undefined, reserved: 100_000, used: 20 });
  // A proposal reserves its own, larger limit: 1000000 rather than 100000.
  assert.equal((await meter(0, quiet)('proposal', async () => usage(1))).reserved, 1_000_000);
});

test('meter stops before dispatch when the next reservation would pass the 7e6 cap', async () => {
  const seen = [];
  let dispatched = 0;
  const charge = meter(6_950_000, (event) => seen.push(event));
  await assert.rejects(charge('scout', async () => { dispatched++; return usage(1); }), { code: 'EBUDGET' });
  assert.equal(dispatched, 0, 'the budget stop happens before the call is dispatched');
  assert.deepEqual(seen, [], 'no reservation is recorded for a refused charge');
  assert.equal((await meter(6_900_000, quiet)('scout', async () => usage(1))).reserved, 7_000_000);
});

test('meter stops on invalid usage, an over-limit cost, or a step above its own limit', async () => {
  const charge = meter(0, quiet);
  // Usage is checked before cost: counts must be non-negative integers.
  await assert.rejects(charge('scout', async () => ({ usage: { inputTokens: -1, outputTokens: 0 }, costUsd: 0 })), { code: 'EUSAGE' });
  await assert.rejects(charge('scout', async () => ({ usage: { inputTokens: 1.5, outputTokens: 0 }, costUsd: 0 })), { code: 'EUSAGE' });
  // Used is 900, inside the scout limit, but a reported cost above it is still refused.
  await assert.rejects(charge('scout', async () => ({ usage: { inputTokens: 1000, outputTokens: 500 }, costUsd: 0.100001 })), { code: 'EBUDGET' });
  // The same usage with a cost inside the limit passes: both are checked, not usage alone.
  assert.equal((await charge('scout', async () => ({ usage: { inputTokens: 1000, outputTokens: 500 }, costUsd: 0.0009 }))).used, 900);
  // The step limit is inclusive: 300000 input tokens cost exactly 90000, 333334 cost 100001.
  // A fresh meter keeps these reservations clear of the 7e6 cap under test.
  const limits = meter(0, quiet);
  assert.equal((await limits('scout', async () => ({ usage: { inputTokens: 300_000, outputTokens: 0 }, costUsd: 0 }))).used, 90_000);
  await assert.rejects(limits('scout', async () => ({ usage: { inputTokens: 333_334, outputTokens: 0 }, costUsd: 0 })), { code: 'EBUDGET' });
  // A proposal carries the larger 1e6 limit, so the same usage fits there.
  assert.equal((await limits('proposal', async () => ({ usage: { inputTokens: 333_334, outputTokens: 0 }, costUsd: 0 }))).used, 100_001);
  // Four calls reserved before dispatch, including the rejected results.
  assert.equal((await charge('proposal', async () => usage(1))).reserved, 1_400_000);
});

test('allowance refuses over-cap, negative and non-positive arithmetic', () => {
  assert.equal(allowance(0, 100_000), 100_000);
  assert.equal(allowance(6_900_000, 100_000), 7_000_000);
  for (const [prior, reserve] of [[6_950_000, 100_000], [-1, 100_000], [0, 0], [0, -5], [0, 1.5], [0, Number.MAX_VALUE], [Number.MAX_SAFE_INTEGER, 1]]) {
    assert.throws(() => allowance(prior, reserve), { code: 'EBUDGET' });
  }
});

test('observe returns a hashed analysis, the gate, the real total and eligible issues', async () => {
  const issues = [sonarIssue('K1'), sonarIssue('K2', { rule: 'python:S1' })];
  const { get, calls } = reader({ issues, open: 2 });
  const live = await observe(SRC, get);
  assert.deepEqual(live, {
    analysis: sha('A1'), gate: 'OK', open: 2,
    eligible: [{ key: 'K1', rule: 'javascript:S1854', severity: 'MAJOR', line: 3, component: 'src/a.js' }],
  });
  assert.deepEqual(calls, [
    'project_analyses/search?project=nightshift-dev&ps=1',
    'issues/search?componentKeys=nightshift-dev&resolved=false&ps=500',
    'qualitygates/project_status?projectKey=nightshift-dev',
    'project_analyses/search?project=nightshift-dev&ps=1',
  ]);
});

test('observe stops on a revision mismatch, an incomplete page, a bad gate or a moved analysis', async () => {
  await assert.rejects(observe(SRC, reader({ revision: 'd'.repeat(40) }).get), { code: 'EREVISION' });
  await assert.rejects(observe(SRC, reader({ open: 9 }).get), { code: 'EPAGE' });
  await assert.rejects(observe(SRC, reader({ gate: 'WARN' }).get), { code: 'EPAGE' });
  let reads = 0;
  const moving = async (path) => {
    if (path.startsWith('project_analyses/')) return { analyses: [{ key: 'analysis-' + reads++, revision: SRC }] };
    if (path.startsWith('issues/')) return { total: 0, p: 1, ps: 500, issues: [] };
    return { projectStatus: { status: 'OK' } };
  };
  await assert.rejects(observe(SRC, moving), { code: 'EDRIFT' });
  // observe has no retry of its own: a throwing reader surfaces its own error.
  await assert.rejects(observe(SRC, async () => { throw new Error('down'); }), /down/);
});

test('observe keeps only eligible src/ issues', async () => {
  const issues = [
    sonarIssue('ok'),
    sonarIssue('rule', { rule: 'java:S1' }),
    sonarIssue('traversal', { component: 'nightshift-dev:src/../a.js' }),
    sonarIssue('abs', { component: 'nightshift-dev:/etc/passwd.mjs' }),
    sonarIssue('line', { line: 0 }),
    sonarIssue('key', { key: 'bad key!' }),
    sonarIssue('ts', { rule: 'typescript:S1', component: 'nightshift-dev:src/a.ts' }),
    sonarIssue('foreign', { component: 'other-project:src/a.js' }),
  ];
  const live = await observe(SRC, reader({ gate: 'ERROR', issues, open: 8 }).get);
  assert.deepEqual(live.eligible.map((i) => i.key), ['ok', 'ts']);
  assert.deepEqual([live.gate, live.open], ['ERROR', 8]);
});

test('review with a proposal charges scout, proposal, then reviewer', async () => {
  const live = { analysis: sha('A1'), gate: 'OK', open: 0, eligible: [{ key: 'K1' }] };
  const agents = fakeAgents();
  const seen = [];
  const out = await review(live, { used: 0, reserved: 0, patch: null }, meter(0, (e, d) => seen.push([e, d.role])), agents);
  assert.match(out.patch, HEX);
  assert.equal(out.qa, 'PASS');
  assert.deepEqual(roles(agents.calls), ['scout', 'fix:K1', 'reviewer']);
  assert.deepEqual(seen, [['reserved', 'scout'], ['usage', 'scout'], ['reserved', 'proposal'], ['usage', 'proposal'], ['reserved', 'reviewer'], ['usage', 'reviewer']]);
  assert.equal(out.used, 40 + 40 + 40);
  assert.equal(out.reserved, 1_200_000);
  assert.deepEqual(agents.calls.at(-1).evidence, { testsPassed: true, gateOk: true, failing: [] });
});

test('review reuses the prior patch and proposes nothing new', async () => {
  const live = { analysis: sha('A1'), gate: 'OK', open: 0, eligible: [{ key: 'K1' }] };
  const agents = fakeAgents();
  const out = await review(live, { used: 5, reserved: 100_000, patch: 'b'.repeat(64) }, meter(100_000, quiet), agents);
  assert.deepEqual(roles(agents.calls), ['reviewer']);
  assert.deepEqual([out.patch, out.qa, out.used, out.reserved], ['b'.repeat(64), 'PASS', 45, 200_000]);
});

test('review holds on open findings, a non-OK gate, a HOLD verdict or no patch', async () => {
  const base = { analysis: sha('A1'), gate: 'OK', open: 0, eligible: [{ key: 'K1' }] };
  const fresh = () => ({ used: 0, reserved: 0, patch: null });
  const open = await review({ ...base, open: 2 }, fresh(), meter(0, quiet), fakeAgents());
  assert.deepEqual([open.qa, open.patch !== null], ['HOLD', true], 'a proposal is still made while QA holds');
  const gate = await review({ ...base, gate: 'ERROR' }, fresh(), meter(0, quiet), fakeAgents());
  assert.equal(gate.qa, 'HOLD');
  const held = await review(base, fresh(), meter(0, quiet), fakeAgents({ reviewer: async () => ({ value: 'HOLD', usage: { inputTokens: 132, outputTokens: 0 }, costUsd: micro(40) }) }));
  assert.equal(held.qa, 'HOLD');
  // No eligible issue and no prior patch: nothing to propose, QA is clear, patch stays null.
  const agents = fakeAgents();
  const bare = await review({ ...base, eligible: [] }, fresh(), meter(0, quiet), agents);
  assert.deepEqual([bare.qa, bare.patch], ['PASS', null]);
  assert.deepEqual(roles(agents.calls), ['reviewer']);
});

test('review reports the reviewer evidence it was given', async () => {
  const agents = fakeAgents();
  await review({ analysis: sha('A1'), gate: 'ERROR', open: 3, eligible: [] }, { used: 0, reserved: 0, patch: null }, meter(0, quiet), agents);
  assert.deepEqual(agents.calls[0].evidence, { testsPassed: true, gateOk: false, failing: ['OPEN_FINDINGS'] });
});

test('review fails closed on a bad pick or a patch that is not a sha', async () => {
  const live = { analysis: sha('A1'), gate: 'OK', open: 0, eligible: [{ key: 'K1' }] };
  const prior = { used: 0, reserved: 0, patch: null };
  const stray = fakeAgents();
  stray.scout = async () => ({ value: 'NOPE', usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0 });
  await assert.rejects(review(live, prior, meter(0, quiet), stray), { code: 'EPICK' });
  const bad = fakeAgents();
  bad.fix = async () => ({ sha: 'short', usage: { inputTokens: 0, outputTokens: 0 }, costUsd: 0 });
  await assert.rejects(review(live, prior, meter(0, quiet), bad), { code: 'EPATCH' });
});

test('the plan is 78 steps: origin, 38 matrix/round pairs, handoff', () => {
  assert.equal(plan(tempDir(), SRC, fakeAgents()).length, 78);
  const steps = plan(tempDir(), SRC, fakeAgents());
  assert.deepEqual([steps[0][0], steps[0][2]], ['origin-' + SRC, 'retrySafe']);
  assert.deepEqual([steps[1][0], steps[1][2]], ['matrix-0', 'retrySafe']);
  assert.deepEqual([steps[2][0], steps[2][2]], ['round-0', undefined]);
  assert.equal(steps[76][0], 'round-37');
  assert.equal(steps[77][0], 'handoff');
  assert.equal(new Set(steps.map((s) => s[0])).size, 78);
  assert.ok(steps.every((s) => typeof s[1] === 'function'));
});

/** Run only the origin and first matrix/round steps, without the durable journey. */
async function firstRound(adapters) {
  const steps = plan(tempDir(), SRC, adapters);
  const r = { [steps[0][0]]: await steps[0][1]() };
  r[steps[1][0]] = await steps[1][1](r);
  r[steps[2][0]] = await steps[2][1](r);
  return { pair: [steps[1][0], steps[2][0]], round: r['round-0'] };
}

test('first steps run offline with fake agents and never reach handoff', async () => {
  const agents = fakeAgents();
  const { pair, round } = await firstRound({ ...agents, snapshot: async () => ({ analysis: sha('A1'), gate: 'OK', open: 0, eligible: [{ key: 'K1' }] }) });
  assert.deepEqual(pair, ['matrix-0', 'round-0']);
  assert.deepEqual([round.qa, round.gate, round.open, round.eligible, round.analysis], ['PASS', 'OK', 0, 1, sha('A1')]);
  assert.equal(round.cases, 12);
  assert.equal(round.keys, 2430);
  assert.match(round.patch, HEX);
  // Handoff is the only step that calls the editor, and it is not reached here.
  assert.equal(agents.calls.some((c) => c.role === 'editor'), false);
});

test('handoff is exercised directly on a fixture', async () => {
  const agents = fakeAgents();
  const end = {
    qa: 'PASS', patch: 'b'.repeat(64), used: 0, reserved: 0, analysis: sha('A1'),
    gate: 'OK', open: 0, eligible: 1, cases: 12, keys: 33,
  };
  const steps = plan(tempDir(), SRC, agents);
  const handoff = steps[77][1];
  // The 6h window is a gate, not something a unit test can fake in time.
  await assert.rejects(handoff({ ['origin-' + SRC]: { start: Date.now() }, 'round-37': end }), { code: 'ETIME' });
  assert.deepEqual(agents.calls, [], 'a held handoff calls no agent');
  const out = await handoff({ ['origin-' + SRC]: { start: 0 }, 'round-37': end }); // start 0: the 6h gate is met
  assert.equal(out.summary, 'handoff summary');
  assert.equal(out.reserved, 100_000);
  assert.equal(out.used, 40);
  assert.ok(out.durationMs >= 600_000 * 37);
  assert.equal(out.cases, 12);
  assert.deepEqual(agents.calls[0].counters, {
    testsPassed: 12, testsFailed: 0, issues: 0, durationMs: out.durationMs,
  });
});

test('a round refuses a matrix result without cases, and a snapshot failure surfaces', async () => {
  const agents = fakeAgents();
  const steps = plan(tempDir(), SRC, agents);
  const empty = { first: 1, cases: 0, keys: 0, digest: 'e'.repeat(64) };
  await assert.rejects(steps[2][1]({ ['matrix-0']: empty }), { code: 'ENOCASES' });
  assert.deepEqual(agents.calls, [], 'no agent is called when the case count is empty');
  // With cases present the round goes on to the (mocked) snapshot and refuses a failure.
  const failing = plan(tempDir(), SRC, { ...fakeAgents(), snapshot: async () => { throw new Error('down'); } });
  await assert.rejects(failing[2][1]({ 'matrix-0': { ...empty, cases: 12 }, 'round--1': { qa: 'PASS' } }), /down/);
});
