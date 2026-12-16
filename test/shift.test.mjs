import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eligibleComponent, eligibleIssue, eligibleRule, shift } from '../src/shift.mjs';

// Synthetic, offline adapters only: no network, no model, no real repository writes.
const dir = () => mkdtempSync(join(tmpdir(), 'shift-'));
const REV = 'abc1234';
const DIGEST = 'a'.repeat(64);

function issue(over = {}) {
  return { key: 'KEY-1', rule: 'javascript:S1234', severity: 'MAJOR', line: 10, component: 'src/a.mjs', ...over };
}

/** Fresh Sonar verdict for one key, as the verify adapter must report it. */
function fixedEvidence(key = 'KEY-1', over = {}) {
  return { key, status: 'RESOLVED', resolution: 'FIXED', ...over };
}

/** Count every adapter invocation so repeated work is provable. */
function adapters(over = {}) {
  const calls = { snapshot: 0, fix: 0, verify: 0, scout: 0, reviewer: 0, editor: 0 };
  const seen = {};
  const base = {
    async snapshot() {
      calls.snapshot++;
      return { issues: [issue()], gate: 'OK', revision: REV };
    },
    async fix(picked) {
      calls.fix++;
      seen.fix = picked;
      return { changed: true, sha: DIGEST, costUsd: 0.25, usage: { inputTokens: 1, outputTokens: 1 } };
    },
    async verify(patch) {
      calls.verify++;
      seen.verify = patch;
      return { testsPassed: true, gate: 'OK', sha: DIGEST, issue: fixedEvidence(patch?.issueKey ?? 'KEY-1') };
    },
    async scout(issues) {
      calls.scout++;
      seen.scout = issues;
      return { value: issues[0].key, usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0.1 };
    },
    async reviewer(request) {
      calls.reviewer++;
      seen.reviewer = request;
      return { value: 'READY', usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0.05 };
    },
    async editor(counters) {
      calls.editor++;
      seen.editor = counters;
      return { value: 'one file changed', usage: { inputTokens: 1, outputTokens: 1 }, costUsd: 0.02 };
    },
  };
  const merged = { ...base, ...over };
  return { calls, seen, adapters: merged };
}

test('a clean run reaches READY with only allow-listed data forwarded', async () => {
  const a = adapters();
  const out = await shift({ directory: dir(), runId: 'run-1', source: REV, adapters: a.adapters });
  assert.equal(out.reviewer.verdict, 'READY');
  assert.equal(out.reviewer.requested, 'READY');
  assert.equal(out.scout, 'KEY-1');
  assert.deepEqual(a.seen.scout, [issue()], 'no extra fields reach the model');
  assert.deepEqual(a.seen.verify, { sha: DIGEST, issueKey: 'KEY-1' }, 'the picked key travels with the patch');
  assert.deepEqual(a.seen.editor, { issues: 1, testsPassed: 1, testsFailed: 0, filesChanged: 1 });
  assert.ok(Math.abs(out.costUsd - 0.42) < 1e-9, 'summed adapter cost');
  assert.deepEqual(out.skipped, []);
  assert.equal(JSON.stringify(out).includes(DIGEST), true);
  assert.equal(out.verify.fixed, true);
  assert.equal(out.verify.issueKey, 'KEY-1');
  assert.equal(out.verify.issueStatus, 'RESOLVED');
  assert.equal(out.verify.issueResolution, 'FIXED');
  assert.equal(Object.hasOwn(out.verify, 'issue'), false, 'raw issue never persisted');
});

test('same runId twice performs no repeated work', async () => {
  const d = dir();
  const a = adapters();
  const first = await shift({ directory: d, runId: 'run-2', source: REV, adapters: a.adapters });
  const before = { ...a.calls };
  const second = await shift({ directory: d, runId: 'run-2', source: REV, adapters: a.adapters });
  assert.deepEqual(a.calls, before, 'no adapter is invoked again on resume');
  assert.deepEqual(second, first);
  assert.equal(a.calls.snapshot, 1);
  assert.equal(a.calls.fix, 1);
});

test('ineligible issues and foreign paths are dropped, never echoed', async () => {
  const a = adapters({
    async snapshot() {
      a.calls.snapshot++;
      return {
        gate: 'OK',
        revision: REV,
        issues: [
          issue({ key: 'OK-1', component: 'src/deep/b.mjs' }),
          issue({ key: 'BAD-1', component: '../etc/passwd' }),
          issue({ key: 'BAD-2', component: '/etc/passwd' }),
          issue({ key: 'BAD-3', component: 'src/../../x.mjs' }),
          issue({ key: 'BAD-4', rule: 'python:S1234' }),
          issue({ key: 'BAD-5', rule: 'squid:S001' }),
          issue({ key: 'BAD-6', component: 'lib/c.mjs' }),
        ],
      };
    },
    async scout(issues) {
      a.calls.scout++;
      assert.deepEqual(issues.map((i) => i.key), ['OK-1']);
      return { value: 'OK-1', costUsd: 0.1 };
    },
  });
  const out = await shift({ directory: dir(), runId: 'run-3', source: REV, adapters: a.adapters });
  assert.equal(out.issues, 1);
  assert.equal(out.reviewer.verdict, 'READY');
});

test('no eligible issue skips scout and fix, documents it, still verifies', async () => {
  const a = adapters({
    async snapshot() {
      a.calls.snapshot++;
      return { issues: [issue({ component: '../x.mjs' })], gate: 'OK', revision: REV };
    },
    async verify(patch) {
      a.calls.verify++;
      assert.equal(patch, null);
      return { testsPassed: true, gate: 'OK', sha: null };
    },
  });
  const out = await shift({ directory: dir(), runId: 'run-4', source: REV, adapters: a.adapters });
  assert.equal(a.calls.scout, 0);
  assert.equal(a.calls.fix, 0);
  assert.equal(a.calls.verify, 1);
  assert.equal(out.skipped.length, 2, 'both skips are documented');
  assert.match(out.skipped[0], /no eligible issue/);
  assert.equal(out.scout, null);
  assert.equal(out.fix, null);
  assert.equal(out.reviewer.verdict, 'HOLD', 'nothing changed, so never READY');
  assert.deepEqual(a.seen.editor, { issues: 0, testsPassed: 1, testsFailed: 0, filesChanged: 0 });
});

test('a revision mismatch fails closed before any model or fix runs', async () => {
  const a = adapters({
    async snapshot() {
      a.calls.snapshot++;
      return { issues: [issue()], gate: 'OK', revision: 'other99' };
    },
  });
  await assert.rejects(shift({ directory: dir(), runId: 'run-5', source: REV, adapters: a.adapters }), /revision/);
  assert.equal(a.calls.scout + a.calls.fix + a.calls.verify, 0);
});

test('bad gate, bad sha, failing tests or missing evidence never yield READY', async () => {
  // Each case breaks exactly one condition; everything else stays valid.
  const cases = [
    { name: 'gate not OK', verify: { testsPassed: true, gate: 'ERROR', sha: DIGEST, issue: fixedEvidence() } },
    { name: 'snapshot gate not OK', verify: { testsPassed: true, gate: 'OK', sha: DIGEST, issue: fixedEvidence() } },
    { name: 'wrong patch sha', verify: { testsPassed: true, gate: 'OK', sha: 'b'.repeat(64), issue: fixedEvidence() } },
    { name: 'tests failing', verify: { testsPassed: false, gate: 'OK', sha: DIGEST, issue: fixedEvidence() } },
    { name: 'no patch sha', verify: { testsPassed: true, gate: 'OK', sha: 'nope', issue: fixedEvidence() } },
    { name: 'short matching sha', verify: { testsPassed: true, gate: 'OK', sha: 'a'.repeat(40), issue: fixedEvidence() } },
  ];
  for (const [i, c] of cases.entries()) {
    const a = adapters({
      async snapshot() {
        a.calls.snapshot++;
        return { issues: [issue()], gate: c.name === 'snapshot gate not OK' ? 'ERROR' : 'OK', revision: REV };
      },
      async fix() {
        a.calls.fix++;
        return { changed: true, sha: c.name === 'short matching sha' ? c.verify.sha : DIGEST, costUsd: 0.1 };
      },
      async verify() {
        a.calls.verify++;
        return c.verify;
      },
      // The model asking for READY must not be able to force it.
      async reviewer(x) {
        a.calls.reviewer++;
        a.seen.reviewer = x;
        return { value: 'READY', costUsd: 0.01 };
      },
    });
    const out = await shift({ directory: dir(), runId: `case-${i}`, source: REV, adapters: a.adapters });
    assert.equal(out.reviewer.verdict, 'HOLD', c.name);
    assert.equal(out.reviewer.requested, 'READY', `${c.name}: the model still asked for READY`);
    const { testsPassed, gateOk, fixed, failing } = a.seen.reviewer;
    assert.ok(!(testsPassed && gateOk && fixed && failing.length === 0), `${c.name}: evidence was withheld`);
  }
});

test('missing, open or foreign-key fixed evidence never yields READY', async () => {
  // Green tests, matching full digest, gate OK: only the issue evidence differs.
  const cases = [
    { name: 'missing evidence', issue: undefined },
    { name: 'no issue field', issue: null },
    { name: 'issue not an object', issue: 'RESOLVED/FIXED' },
    { name: 'open issue', issue: { key: 'KEY-1', status: 'OPEN', resolution: 'FIXED' } },
    { name: 'open with no resolution', issue: { key: 'KEY-1', status: 'OPEN' } },
    { name: 'other key', issue: fixedEvidence('OTHER-9') },
    { name: 'same key wrong case', issue: fixedEvidence('key-1') },
    { name: 'false positive resolution', issue: fixedEvidence('KEY-1', { resolution: 'FALSE-POSITIVE' }) },
    { name: 'resolved but not fixed', issue: fixedEvidence('KEY-1', { resolution: 'WONTFIX' }) },
    { name: 'lower-case resolution', issue: fixedEvidence('KEY-1', { resolution: 'fixed' }) },
    { name: 'resolution as separate entry', issue: { key: 'KEY-1', status: 'RESOLVED', resolutions: ['FIXED'] } },
  ];
  for (const [i, c] of cases.entries()) {
    const a = adapters({
      async verify(patch) {
        a.calls.verify++;
        a.seen.verify = patch;
        const raw = { testsPassed: true, gate: 'OK', sha: DIGEST };
        if (c.issue !== undefined) raw.issue = c.issue;
        return raw;
      },
      async reviewer(request) {
        a.calls.reviewer++;
        a.seen.reviewer = request;
        return { value: 'READY', costUsd: 0.01 };
      },
    });
    const out = await shift({ directory: dir(), runId: `fixed-${i}`, source: REV, adapters: a.adapters });
    assert.equal(out.verify.fixed, false, c.name);
    assert.equal(a.seen.reviewer.fixed, false, `${c.name}: withheld from the model`);
    assert.equal(out.reviewer.requested, 'READY', `${c.name}: the model still asked for READY`);
    assert.equal(out.reviewer.verdict, 'HOLD', c.name);
  }
});

test('both resolved statuses with FIXED reach READY, OK-1 included', async () => {
  for (const [i, status] of ['RESOLVED', 'CLOSED'].entries()) {
    const a = adapters({
      async snapshot() {
        a.calls.snapshot++;
        return { issues: [issue({ key: 'OK-1' })], gate: 'OK', revision: REV };
      },
      async scout() {
        a.calls.scout++;
        return { value: 'OK-1', costUsd: 0.1 };
      },
      async verify(patch) {
        a.calls.verify++;
        a.seen.verify = patch;
        return { testsPassed: true, gate: 'OK', sha: DIGEST, issue: fixedEvidence('OK-1', { status }) };
      },
    });
    const out = await shift({ directory: dir(), runId: `status-${i}`, source: REV, adapters: a.adapters });
    assert.deepEqual(a.seen.verify, { sha: DIGEST, issueKey: 'OK-1' });
    assert.equal(out.verify.fixed, true, status);
    assert.equal(out.verify.issueStatus, status);
    assert.equal(out.scout, 'OK-1');
    assert.equal(out.reviewer.requested, 'READY');
    assert.equal(out.reviewer.verdict, 'READY', status);
    assert.deepEqual(out.skipped, []);
  }
});

test('other failures survive a proven fix: only the picked key is removed', async () => {
  const a = adapters({
    async snapshot() {
      a.calls.snapshot++;
      return { issues: [issue({ key: 'KEY-1' }), issue({ key: 'KEY-2' })], gate: 'OK', revision: REV };
    },
  });
  const out = await shift({ directory: dir(), runId: 'multi-1', source: REV, adapters: a.adapters });
  assert.equal(out.verify.fixed, true);
  assert.deepEqual(a.seen.reviewer.failing, ['KEY-2'], 'the untouched finding is still failing');
  assert.equal(a.seen.reviewer.fixed, true);
  assert.equal(out.reviewer.requested, 'READY');
  assert.equal(out.reviewer.verdict, 'HOLD', 'an open finding is never READY');
});

test('an unchanged fix is never READY, even with passing tests', async () => {
  const a = adapters({
    async fix() {
      a.calls.fix++;
      return { changed: false, sha: DIGEST, costUsd: 0.2 };
    },
  });
  const out = await shift({ directory: dir(), runId: 'run-6', source: REV, adapters: a.adapters });
  assert.equal(out.reviewer.verdict, 'HOLD');
  assert.equal(a.seen.verify, null);
  assert.equal(out.fix.changed, false);
  assert.deepEqual(a.seen.editor, { issues: 1, testsPassed: 1, testsFailed: 0, filesChanged: 0 }, 'no net change is zero files');
});

test('scout picking a key outside the offered list fails closed', async () => {
  const a = adapters({ async scout() { a.calls.scout++; return { value: 'EVIL', costUsd: 0 }; } });
  await assert.rejects(shift({ directory: dir(), runId: 'run-7', source: REV, adapters: a.adapters }), /offered/);
  assert.equal(a.calls.fix, 0, 'no fix after a disallowed pick');
});

test('fix output carrying raw code is rejected', async () => {
  const a = adapters({ async fix() { a.calls.fix++; return { changed: true, sha: DIGEST, code: 'process.exit(1)' }; } });
  await assert.rejects(shift({ directory: dir(), runId: 'run-8', source: REV, adapters: a.adapters }), /raw code/);
  assert.equal(a.calls.verify, 0, 'no verify after a rejected patch');
});

test('predicates allow only eligible src/ JS/TS findings', () => {
  assert.ok(eligibleRule('typescript:S1234'));
  assert.ok(!eligibleRule('ts:S1234'));
  assert.ok(eligibleIssue(issue()));
  assert.ok(!eligibleIssue(issue({ key: 'has space' })));
  assert.ok(!eligibleIssue(issue({ line: 0 })));
  assert.ok(eligibleComponent('src/a/b.tsx'));
  assert.ok(!eligibleComponent('src//a.mjs'));
  assert.ok(!eligibleComponent('src/..'));
  assert.ok(!eligibleComponent('src/a.txt'));
});
