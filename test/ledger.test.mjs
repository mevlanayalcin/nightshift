import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, markdown } from '../src/ledger.mjs';
import { issue, snapshot } from './helpers.mjs';

test('classifies new, still_present, reopened and resolved by key alone', () => {
  const before = snapshot([
    issue({ key: 'A' }),
    issue({ key: 'B', line: 20, message: 'Synthetic two' }),
    issue({ key: 'C', line: 30, message: 'Synthetic three', status: 'CLOSED' }),
    issue({ key: 'D', line: 40, message: 'Synthetic four' }),
  ]);
  const after = snapshot([
    issue({ key: 'A' }),
    issue({ key: 'B', line: 20, message: 'Synthetic two' }),
    issue({ key: 'C', line: 30, message: 'Synthetic three', status: 'OPEN' }), // same key, reopened
    issue({ key: 'E', line: 50, message: 'Synthetic five' }),
  ]);
  const c = compare(before, after);
  assert.equal(c.counts.new, 1);
  assert.equal(c.counts.reopened, 1);
  assert.equal(c.counts.still_present, 2);
  assert.equal(c.counts.resolved, 0, 'D vanished; disappearance is not resolution');
  assert.equal(c.counts.absent, 1);
  assert.equal(c.counts.incomplete, 0);
  assert.ok(c.pagination.comparable);
});

test('an explicitly CLOSED or RESOLVED issue is resolved, not absent', () => {
  const before = snapshot([issue({ key: 'A' }), issue({ key: 'B', line: 2 }), issue({ key: 'C', line: 3 })]);
  const after = snapshot([
    issue({ key: 'A', status: 'CLOSED' }),
    issue({ key: 'B', line: 2, status: 'RESOLVED' }),
    issue({ key: 'C', line: 3 }),
  ]);
  const c = compare(before, after);
  assert.equal(c.counts.resolved, 2);
  assert.equal(c.counts.still_present, 1);
  assert.equal(c.counts.absent, 0);
  assert.deepEqual(c.resolved.map((r) => r.now.key), ['A', 'B']);
});

test('an already-resolved issue stays resolved without becoming new', () => {
  const before = snapshot([issue({ key: 'A', status: 'CLOSED' })]);
  const after = snapshot([issue({ key: 'A', status: 'CLOSED' })]);
  const c = compare(before, after);
  assert.equal(c.counts.new, 0);
  assert.equal(c.counts.resolved, 0);
  assert.equal(c.counts.reopened, 0);
  assert.equal(c.counts.still_present, 1);
});

test('the same key survives a moved file, changed line and changed message', () => {
  const before = snapshot([issue({ key: 'XYZ-1', component: 'src/a.js', line: 10, message: 'Synthetic one' })]);
  const after = snapshot([issue({ key: 'XYZ-1', component: 'src/moved/b.js', line: 99, message: 'Synthetic other' })]);
  const c = compare(before, after);
  assert.equal(c.counts.still_present, 1);
  assert.equal(c.counts.new, 0);
  assert.equal(c.counts.resolved + c.counts.absent, 0);
  assert.equal(c.still_present[0].now.component, 'src/moved/b.js');
});

test('keys keep their case: a lowercased key is a different issue', () => {
  const before = snapshot([issue({ key: 'AbC-1' })]);
  const c = compare(before, snapshot([issue({ key: 'abc-1' })]));
  assert.equal(c.counts.new, 1);
  assert.equal(c.counts.absent, 1);
});

test('a fully vanished issue is absent, never resolved, on an exhaustive pair', () => {
  const c = compare(snapshot([issue({ key: 'A' }), issue({ key: 'B', line: 2 })]), snapshot([issue({ key: 'A' })]));
  assert.equal(c.counts.resolved, 0, 'disappearing is not resolution');
  assert.equal(c.counts.absent, 1);
  assert.equal(c.pagination.comparable, true);
});

test('a vanished issue is absent, never resolved, on a paginated snapshot', () => {
  const before = snapshot([issue({ key: 'A' }), issue({ key: 'B', line: 2, message: 'Synthetic two' })], { total: 2 });
  const after = snapshot([issue({ key: 'A' })], { total: 9, ps: 2 }); // page 1 of several
  const c = compare(before, after);
  assert.equal(c.counts.resolved, 0, 'missing must not be reported as fixed');
  assert.equal(c.counts.absent, 1);
  assert.equal(c.pagination.comparable, false);
});

test('unknown totals yield incomplete rather than resolved', () => {
  const before = { issues: [issue({ key: 'A' }), issue({ key: 'B', line: 2 })] };
  const after = { issues: [issue({ key: 'A' })] };
  const c = compare(before, after);
  assert.equal(c.counts.resolved, 0);
  assert.equal(c.counts.absent, 0);
  assert.equal(c.counts.incomplete, 1);
  assert.equal(c.pagination.comparable, false);
  assert.match(markdown(c, null), /INCOMPLETE/);
});

test('a new issue on an unknown-total page is incomplete, not new', () => {
  const c = compare({ issues: [] }, { issues: [issue({ key: 'A' })] });
  assert.equal(c.counts.new, 0);
  assert.equal(c.counts.incomplete, 1);
});

test('a snapshot with more issues than its total is not treated as exhaustive', () => {
  const before = snapshot([issue({ key: 'A' })]);
  const after = { total: 1, p: 1, ps: 2, issues: [issue({ key: 'A' }), issue({ key: 'B', line: 2 })] };
  const c = compare(before, after);
  assert.equal(c.pagination.comparable, false);
  assert.equal(c.counts.resolved, 0);
});

test('nested paging facts are preferred, legacy total/p/ps as fallback', () => {
  const before = { paging: { total: 2, pageIndex: 1, pageSize: 100 }, issues: [issue({ key: 'A' }), issue({ key: 'B', line: 2 })] };
  const after = { paging: { total: 2, pageIndex: 2, pageSize: 1 }, issues: [issue({ key: 'B', line: 2 })] };
  const paginated = compare(before, after);
  assert.equal(paginated.pagination.after.pageIndex, 2);
  assert.equal(paginated.pagination.after.pages, 2);
  assert.equal(paginated.pagination.comparable, false);
  assert.equal(paginated.counts.absent, 1);
  assert.equal(paginated.counts.incomplete, 0);

  const nested = compare(
    { total: 1, p: 1, ps: 1, paging: { total: 1, pageIndex: 1, pageSize: 50 }, issues: [issue({ key: 'A' })] },
    { total: 1, p: 9, ps: 1, paging: { total: 1, pageIndex: 1, pageSize: 50 }, issues: [issue({ key: 'A' })] },
  );
  assert.equal(nested.pagination.after.pageIndex, 1, 'nested pageIndex wins over legacy p');
  assert.equal(nested.pagination.after.total, 1, 'nested total wins over legacy total');
  assert.equal(nested.pagination.after.pages, 1);
  assert.equal(nested.pagination.comparable, true);
});

test('malformed snapshots are rejected', () => {
  assert.throws(() => compare({ issues: [] }, { total: 0 }), /issues array/);
  assert.throws(() => compare({}, { issues: [] }), /issues array/);
  assert.throws(() => compare({ issues: [] }, { issues: [{ rule: 'squid:S001' }] }), /no key/);
  assert.throws(() => compare({ issues: [] }, { issues: [issue({ key: '' })] }), /no key/);
  assert.throws(() => compare({ issues: [] }, { issues: [issue({ key: '   ' })] }), /no key/);
  assert.throws(() => compare({ issues: [] }, { issues: ['x'] }), /not an object/);
  assert.throws(() => compare({ issues: [] }, { issues: [issue({ key: 'A' }), issue({ key: 'A' })] }), /duplicate/);
  assert.throws(() => compare({ issues: [issue({ key: 'A' }), issue({ key: 'A' })] }, { issues: [] }), /duplicate/);
});

test('no digest fields survive on parsed or compared issues', () => {
  const c = compare(snapshot([]), snapshot([issue({ key: 'A', message: 'Synthetic secret-looking message' })]));
  const json = JSON.stringify(c);
  assert.ok(!json.includes('msgHash'), 'no msgHash field');
  assert.ok(!json.includes('Synthetic secret-looking message'), 'message text not kept');
  assert.ok(!Object.keys(c.new[0].now).some((k) => /hash|digest|message/i.test(k)));
});

test('ranks by severity first, then oldest age', () => {
  const before = snapshot([]);
  const after = snapshot([
    issue({ key: 'I', severity: 'INFO', creationDate: '2020-01-01T00:00:00+0000', message: 'm1' }),
    issue({ key: 'M', severity: 'MAJOR', creationDate: '2026-01-01T00:00:00+0000', message: 'm2' }),
    issue({ key: 'M2', severity: 'MAJOR', creationDate: '2024-01-01T00:00:00+0000', message: 'm3' }),
    issue({ key: 'B', severity: 'BLOCKER', creationDate: '2026-02-01T00:00:00+0000', message: 'm4' }),
  ]);
  const keys = compare(before, after).ranked.map((r) => r.now.key);
  assert.deepEqual(keys, ['B', 'M2', 'M', 'I']);
});

test('groups actionable rows by file, keeping rank within a file', () => {
  const c = compare(snapshot([]), snapshot([
    issue({ key: 'A', component: 'src/b.js', severity: 'MINOR', message: 'm1' }),
    issue({ key: 'B', component: 'src/a.js', severity: 'BLOCKER', message: 'm2' }),
    issue({ key: 'C', component: 'src/a.js', severity: 'MAJOR', message: 'm3' }),
  ], { total: 3 }));
  assert.deepEqual(c.files.map((f) => f.file), ['src/a.js', 'src/b.js']);
  assert.deepEqual(c.files[0].items.map((r) => r.now.key), ['B', 'C']);
});

test('unknown severity and line metadata is normalized, other fields preserved', () => {
  const after = { total: 1, p: 1, ps: 100, issues: [issue({ key: 'A', severity: 'WEIRD', line: -4, component: 'src/x.js', rule: 'squid:S002' })] };
  const c = compare(snapshot([]), after);
  assert.equal(c.counts.new, 1);
  assert.equal(c.new[0].now.severity, 'MAJOR');
  assert.equal(c.new[0].now.line, null);
  assert.equal(c.new[0].now.component, 'src/x.js');
  assert.equal(c.new[0].now.tool, 'squid');
});

test('compare and markdown reject non-object input', () => {
  assert.throws(() => compare(null, {}), TypeError);
  assert.throws(() => compare({}, []), TypeError);
  assert.throws(() => markdown(null), TypeError);
  assert.throws(() => markdown({ counts: {}, pagination: {} }, 'FAILED'), TypeError);
});

test('unknown previous total cannot prove a finding is new', () => {
  const out = compare({ issues: [] }, snapshot([issue()]));
  assert.equal(out.counts.new, 0);
  assert.equal(out.counts.incomplete, 1);
});
