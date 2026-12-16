// Dawn Ledger core: snapshot parsing, identity, ranking. Pure; no I/O.
export const STATUSES = ['new', 'reopened', 'still_present', 'resolved', 'absent', 'incomplete'];
export const SEV_RANK = { BLOCKER: 0, CRITICAL: 1, MAJOR: 2, MINOR: 3, INFO: 4 };
export const SEV_ACTION = {
  BLOCKER: 'stop and fix before shipping',
  CRITICAL: 'fix before shipping',
  MAJOR: 'schedule this sprint',
  MINOR: 'batch with nearby work',
  INFO: 'triage later',
};
const TYPES = new Set(['BUG', 'VULNERABILITY', 'CODE_SMELL', 'SECURITY_HOTSPOT']);

const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const nonEmpty = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
const str = (v) => (typeof v === 'string' ? v : '');

/**
 * Read a search page. The issue key is the identity, so it is required and kept
 * verbatim (case included). A snapshot without an issues array, or with any
 * issue missing a key or repeating one, is rejected rather than guessed at.
 * Issue messages are never read.
 */
export function readPage(snap) {
  const pick = (...v) => (v.find((x) => int(x) !== null) ?? null);
  const total = pick(snap?.paging?.total, snap?.total);
  const pageIndex = pick(snap?.paging?.pageIndex, snap?.p) ?? 1;
  const pageSize = pick(snap?.paging?.pageSize, snap?.ps);
  if (!Array.isArray(snap?.issues)) throw new TypeError('snapshot must have an issues array');
  const issues = snap.issues.map((raw, idx) => toIssue(raw, idx));
  const keys = new Set();
  for (const issue of issues) {
    if (keys.has(issue.key)) throw new TypeError(`snapshot has a duplicate issue key: ${issue.key}`);
    keys.add(issue.key);
  }
  const returned = issues.length;
  const pages = total === null ? null : Math.max(1, Math.ceil(total / (pageSize || returned || 1)));
  const complete = total !== null && returned === total && pageIndex === 1 && pageSize !== 0 && pages === 1;
  return { issues, total, pageIndex, pages, returned, complete };
}

function toIssue(raw, idx) {
  if (!raw || typeof raw !== 'object') throw new TypeError(`snapshot issue ${idx} is not an object`);
  const key = nonEmpty(raw.key);
  if (!key) throw new TypeError(`snapshot issue ${idx} has no key`);
  const rule = nonEmpty(raw.rule);
  return {
    key,
    type: TYPES.has(raw.type) ? raw.type : null,
    severity: typeof raw.severity === 'string' && Object.hasOwn(SEV_RANK, raw.severity) ? raw.severity : 'MAJOR',
    component: nonEmpty(raw.component),
    line: Number.isInteger(raw.line) && raw.line > 0 && raw.line < 1e9 ? raw.line : null,
    rule,
    tool: rule?.includes(':') ? rule.slice(0, rule.indexOf(':')) : 'unknown-tool',
    status: nonEmpty(raw.status),
    created: Number.isNaN(Date.parse(str(raw.creationDate))) ? null : Date.parse(raw.creationDate),
  };
}

/** Sonar issue keys are stable: the key alone is the identity, case preserved. */
export function identity(i) {
  return i.key;
}

/** Group actionable rows by file, preserving each file's incoming rank. */
export function groupByFile(rows) {
  const files = new Map();
  for (const r of rows) {
    const file = (r.now ?? r.prev).component ?? 'unknown-file';
    if (!files.has(file)) files.set(file, []);
    files.get(file).push(r);
  }
  return [...files].map(([file, items]) => ({ file, items })).sort((x, y) => x.file.localeCompare(y.file));
}

/** Severity first (BLOCKER..INFO), then the oldest entry, then identity. */
export function rank(rows) {
  const at = (r) => r.now ?? r.prev;
  const sev = (r) => SEV_RANK[at(r).severity] ?? 9;
  const age = (r) => at(r).created ?? Number.MAX_SAFE_INTEGER;
  const order = (x, y) => sev(x) - sev(y) || age(x) - age(y) || identity(at(x)).localeCompare(identity(at(y)));
  const by = (s) => rows.filter((r) => r.status === s).sort(order);
  const action = Object.fromEntries(STATUSES.map((s) => [s, by(s)]));
  const open = [...action.new, ...action.reopened];
  return { ...action, action, ranked: [...open, ...action.still_present], files: groupByFile(open) };
}
