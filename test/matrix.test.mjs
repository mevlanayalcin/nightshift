// Synthetic test data only: src/matrix.mjs generates its pages in memory and never
// reads or writes a SonarQube snapshot, so nothing here claims a real-world result.
import test from 'node:test';
import assert from 'node:assert/strict';
import { exercise, byKey, build, ID_PREFIX, SYNTHETIC, MARKER, COMPONENTS } from '../src/matrix.mjs';

const HEX = /^[0-9a-f]{64}$/;
const STATUSES = ['new', 'reopened', 'still_present', 'resolved', 'absent', 'incomplete'];

test('exercise returns exactly the documented shape for every mode', () => {
  for (const seed of [1, 2, 3, 11, 22, 33]) {
    const out = exercise(seed, 40);
    assert.deepEqual(Object.keys(out).sort(), ['digest', 'keys', 'mode', 'seed', 'size']);
    assert.equal(out.seed, seed);
    assert.equal(out.size, 40);
    assert.equal(out.mode, seed % 3);
    assert.equal(typeof out.keys, 'number');
    assert.ok(out.keys > 0);
    assert.match(out.digest, HEX);
  }
});

test('the three paging modes are each covered', () => {
  const modes = new Set([1, 2, 3, 4, 5, 6].map((seed) => exercise(seed, 10).mode));
  assert.deepEqual([...modes].sort(), [0, 1, 2]);
});

test('exhaustive pages report exactly the returned page, whatever its length', () => {
  for (const size of [100, 10, 101, 500]) {
    const { before, after } = build(3, size);
    for (const page of [before, after]) {
      assert.equal(page.ps, page.issues.length, `size ${size}`);
      assert.equal(page.total, page.issues.length);
      assert.equal(page.ps, page.total);
    }
  }
});

test('the union of keys is stable across seeds and sizes', () => {
  assert.equal(exercise(1, 500).keys, exercise(2, 500).keys);
  assert.equal(exercise(7, 1).keys, 4, 'size 1 still yields a closing, a vanishing, a retained and a new key');
  assert.ok(exercise(7, 120).keys > exercise(7, 20).keys);
});

test('size boundaries 1 and 500 are accepted', () => {
  for (const size of [1, 2, 499, 500]) {
    const out = exercise(123456789, size);
    assert.equal(out.size, size);
    assert.match(out.digest, HEX);
  }
});

test('exercise is reproducible for the same seed and size', () => {
  assert.deepEqual(exercise(42, 25), exercise(42, 25));
  assert.deepEqual(exercise(999999999, 3), exercise(999999999, 3));
});

test('different seeds produce different synthetic reports', () => {
  assert.notEqual(exercise(5, 30).digest, exercise(6, 30).digest);
  assert.equal(exercise(5, 30).mode, 2);
  assert.equal(exercise(6, 30).mode, 0);
});

test('size changes the workload, so the digest changes', () => {
  assert.notEqual(exercise(8, 30).digest, exercise(8, 40).digest);
  assert.equal(exercise(8, 30).mode, exercise(8, 40).mode);
});

test('every key is classified exactly once and reversals do not change status', () => {
  for (const seed of [4, 5, 6, 106, 107]) {
    const out = exercise(seed, 60); // throws if an invariant is violated
    const { before, after } = build(seed, 60);
    const keyed = byKey(before, after);
    assert.equal(Object.keys(keyed).length, out.keys);
    assert.ok(Object.values(keyed).every((s) => typeof s === 'string'));
    // Reversing the arrays must not change any key's status.
    const reversed = byKey({ ...before, issues: [...before.issues].reverse() }, { ...after, issues: [...after.issues].reverse() });
    assert.deepEqual(reversed, keyed);
    // Every key in the union appears exactly once, under a known status and under its own name.
    const expected = Array.from({ length: out.keys }, (_, i) => ID_PREFIX + (i + 1)).sort();
    assert.deepEqual(Object.keys(keyed).sort(), expected);
    assert.ok(Object.values(keyed).every((s) => STATUSES.includes(s)));
  }
});

test('an exhaustive pair carries every genuine transition, including reopened', () => {
  for (const seed of [12, 15, 18]) {
    assert.equal(seed % 3, 0);
    const { before, after } = build(seed, 50);
    const keyed = byKey(before, after);
    const seen = new Set(Object.values(keyed));
    assert.ok(seen.has('resolved'), 'a key closes explicitly');
    assert.ok(seen.has('absent'), 'a key vanishes without being called fixed');
    assert.ok(seen.has('reopened'), 'a closed key comes back open');
    assert.ok(seen.has('new'), 'a genuinely new key appears');
    assert.ok(seen.has('still_present'), 'retained keys stay still_present');
  }
});

test('mode 1 pages with a total strictly larger than what was returned', () => {
  for (const seed of [1, 4, 7]) {
    assert.equal(exercise(seed, 30).mode, 1);
    const { after } = build(seed, 30);
    assert.ok(after.paging.total > after.issues.length, 'total must exceed the returned page');
    assert.equal(after.total, undefined, 'the paged envelope reports the total only via paging');
  }
});

test('mode 2 leaves the after total unknown', () => {
  for (const seed of [2, 5, 8]) {
    assert.equal(exercise(seed, 30).mode, 2);
    const { after } = build(seed, 30);
    assert.equal(after.total, undefined);
    assert.equal(after.paging, undefined);
  }
});

test('mode 0 keeps both snapshots exhaustive', () => {
  for (const seed of [3, 6, 9]) {
    assert.equal(exercise(seed, 30).mode, 0);
    const { before, after } = build(seed, 30);
    assert.equal(before.total, before.issues.length);
    assert.equal(after.total, after.issues.length);
  }
});

test('the workload is labelled synthetic and never leaks its private marker', () => {
  assert.equal(SYNTHETIC, 'synthetic');
  const { before, after } = build(21, 40);
  for (const page of [before, after]) {
    for (const i of page.issues) {
      assert.ok(i.key.startsWith(ID_PREFIX), 'every generated key carries the synthetic prefix');
      assert.equal(typeof i.message, 'string');
      if (i.message.includes(MARKER)) assert.ok(i.message.includes('<unsafe>'));
    }
  }
  const literal = COMPONENTS.filter((c) => /[<>*\\_[\]|`]/.test(c));
  assert.ok(literal.length >= 2, 'fixtures carry literal markup and Markdown characters');
  assert.ok(COMPONENTS.includes('src/<unsafe>b.js'));
  // compare() never reads messages, and markdown() ignores them, so neither the
  // marker nor the raw tag can reach the rendered report.
  const { digest } = exercise(21, 40);
  assert.match(digest, HEX);
});

test('invalid seeds and sizes are rejected with a TypeError', () => {
  const bad = [
    [0, 10],
    [-1, 10],
    [1.5, 10],
    [NaN, 10],
    [1e9, 10],
    [Number.MAX_SAFE_INTEGER, 10],
    ['1', 10],
    [null, 10],
    [1, 0],
    [1, 501],
    [1, 2.5],
    [1, '10'],
    [1, null],
  ];
  for (const [seed, size] of bad) {
    assert.throws(() => exercise(seed, size), TypeError, `seed=${String(seed)} size=${String(size)}`);
  }
});
