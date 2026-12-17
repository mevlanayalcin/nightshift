// Dawn Ledger overnight quality matrix. SYNTHETIC test data only: the pages below
// are generated in memory and never leave this process — no agent, no SonarQube
// API, no file. Their job is to exercise compare()/markdown() offline.
import { hash } from 'node:crypto';
import { compare, markdown } from './ledger.mjs';

export const SYNTHETIC = 'synthetic';
export const MARKER = 'MATRIXPRIVATE';
const UNSAFE = '<unsafe>';
const RULES = ['js:S1', 'js:S2', 'py:S3', 'web:S4', 'java:S5'];
// Includes literal markup and Markdown characters: exercise() must scrub them from the report.
export const COMPONENTS = ['src/a.js', 'src/<unsafe>b.js', 'src/markdown\*_[x].md', 'src/html.html', 'src/plain.js'];
const SEVERITIES = ['BLOCKER', 'CRITICAL', 'MAJOR', 'MINOR', 'INFO'];
const TYPES = ['BUG', 'VULNERABILITY', 'CODE_SMELL', 'SECURITY_HOTSPOT'];
const STATUSES = ['new', 'reopened', 'still_present', 'resolved', 'absent', 'incomplete'];
export const ID_PREFIX = 'MATRIX-';

const pick = (xs, n) => xs[n % xs.length];

/** mulberry32: tiny, deterministic, and independent of host RNG state. */
function sampler(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Sample variation: case flips, explicit resolutions, the private marker. */
function issue(i, seed, rnd) {
  const site = pick(COMPONENTS, seed + i);
  const closed = rnd() < 0.3;
  return {
    key: ID_PREFIX + (i + 1),
    rule: (rnd() < 0.3 ? pick(RULES, i).toUpperCase() : pick(RULES, seed + i)),
    severity: pick(SEVERITIES, seed + i),
    type: pick(TYPES, i),
    component: rnd() < 0.2 ? site.toUpperCase() : site,
    line: 1 + Math.floor(rnd() * 900),
    message: rnd() < 0.3 ? `${MARKER} look-alike ${UNSAFE} text` : `Synthetic sample ${i}`,
    status: closed ? (i % 2 ? 'RESOLVED' : 'CLOSED') : 'OPEN',
    creationDate: new Date(Date.UTC(2026, 0, 1) + i * 86400000).toISOString(),
  };
}

function shuffle(xs, rnd) {
  const out = [...xs];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Build a before/after pair over a shared key range. Each mode keeps one open
 * issue that later closes (an explicit transition), one that vanishes, one that
 * is retained and one that reopens from a closed state.
 */
function pages(seed, size) {
  const rnd = sampler(seed);
  const n = Math.max(3, size);
  const before = Array.from({ length: n }, (_, i) => issue(i, seed, rnd));
  // Key 0 must start open so that its close is a genuine open -> closed transition;
  // the head of the retained range is closed so key 2's reopening is genuine too.
  before[0] = { ...before[0], status: 'OPEN' };
  before[2] = { ...before[2], status: 'CLOSED' };
  const after = before.slice(2).map((b) => ({ ...b, status: b.key === before[2].key ? 'OPEN' : b.status }));
  after.push({ ...before[0], status: 'CLOSED' }, { ...issue(n, seed, rnd), status: 'OPEN' });
  return { before: shuffle(before, rnd), after: shuffle(after, rnd), keys: n + 1 };
}

/** 0 = both exhaustive, 1 = after paged with a strictly larger total, 2 = after total unknown. */
function envelope(list, mode, keys) {
  if (mode === 0) return { total: list.length, p: 1, ps: list.length, issues: list };
  if (mode === 1) return { paging: { total: keys + 7, pageIndex: 1, pageSize: list.length }, issues: list };
  return { issues: list };
}

/** The invariants compare() must honour; throws with the invariant name only. */
function check(name, ok) {
  if (!ok) throw new Error(`invariant failed: ${name}`);
}

function classify(before, after, mode) {
  const c = compare(before, after);
  const rows = STATUSES.flatMap((s) => c[s] ?? []);
  const now = new Set(after.issues.map((i) => i.key));
  const prev = new Map(before.issues.map((i) => [i.key, i]));
  const union = new Set([...now, ...prev.keys()]);

  check('exactly-once', rows.length === union.size && new Set(rows.map((r) => (r.now ?? r.prev).key)).size === union.size);
  check('no-resolved-without-transition', c.resolved.every((r) => !isResolved(r.prev.status) && isResolved(r.now.status)));
  check('missing-never-fixed', c.absent.every((r) => !now.has(r.prev.key) && r.now === null));
  check('incomplete-not-comparable', mode === 0 || (c.pagination.comparable === false && c.incomplete.length + c.absent.length > 0));
  check('retained-keys-present', c.still_present.every((r) => prev.has(r.now.key) && now.has(r.now.key)));
  return c;
}

const isResolved = (s) => s === 'CLOSED' || s === 'RESOLVED';

/** Status per key must be permutation-invariant. */
export function byKey(before, after) {
  const c = compare(before, after);
  const map = {};
  for (const s of STATUSES) for (const r of c[s]) map[(r.now ?? r.prev).key] = s;
  return map;
}

/** The synthetic before/after pair for a seed and size. Test data only. */
export function build(seed, size) {
  requireInputs(seed, size);
  const { before, after, keys } = pages(seed, size);
  return { before: envelope(before, 0, keys), after: envelope(after, seed % 3, keys), keys };
}

/** Offline overnight workload: returns { seed, size, mode, keys, digest }. */
export function exercise(seed, size) {
  requireInputs(seed, size);
  const mode = seed % 3;
  const { before, after, keys } = build(seed, size);
  const c = classify(before, after, mode);
  const text = markdown(c);
  check('no-unsafe-markup', !text.includes(UNSAFE));
  check('no-private-marker', !text.includes(MARKER));
  check('permutation-invariant', sameMap(byKey(before, after), byKey({ ...before, issues: [...before.issues].reverse() }, { ...after, issues: [...after.issues].reverse() })));
  const union = unionCount(c, before, after, keys);
  check('key-union-matches-pair', union === keys);
  return { seed, size, mode, keys: union, digest: hash('sha256', text, 'hex') };
}

function unionCount(c, before, after, keys) {
  const n = STATUSES.reduce((t, s) => t + c[s].length, 0);
  const union = new Set([...before.issues, ...after.issues].map((i) => i.key));
  return n === union.size && union.size === keys ? union.size : -1;
}

function sameMap(x, y) {
  const a = Object.keys(x);
  return a.length === Object.keys(y).length && a.every((k) => x[k] === y[k]);
}

function requireInputs(seed, size) {
  if (!Number.isSafeInteger(seed) || seed < 1 || seed >= 1e9) {
    throw new TypeError('exercise: seed must be a positive safe integer below 1e9');
  }
  if (!Number.isInteger(size) || size < 1 || size > 500) {
    throw new TypeError('exercise: size must be an integer from 1 to 500');
  }
}
