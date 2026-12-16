// Dawn Ledger: compare two chronological api/issues/search snapshots.
import { STATUSES, readPage, rank } from './core.mjs';
import { render } from './md.mjs';

export { STATUSES };

const RESOLVED = new Set(['CLOSED', 'RESOLVED']);

export function compare(before, after) {
  for (const [name, snap] of [['before', before], ['after', after]]) {
    if (!snap || typeof snap !== 'object' || Array.isArray(snap) || !Array.isArray(snap.issues)) {
      throw new TypeError(`compare: ${name} snapshot must be an object with an issues array`);
    }
  }
  const b = readPage(before);
  const a = readPage(after);
  const oldByKey = new Map(b.issues.map((i) => [i.key, i]));
  const seen = new Set();
  const rows = [];
  for (const now of a.issues) {
    const prev = oldByKey.get(now.key) ?? null;
    seen.add(now.key);
    let status;
    if (RESOLVED.has(now.status)) {
      // Present in the after page, so only a change of state counts.
      status = prev && !RESOLVED.has(prev.status) ? 'resolved' : 'still_present';
    } else if (prev) {
      status = RESOLVED.has(prev.status) ? 'reopened' : 'still_present';
    } else {
      status = b.complete && a.complete ? 'new' : 'incomplete';
    }
    rows.push({ status, now, prev });
  }
  // A missing key is never resolved: an absent entry still needs verification.
  for (const [key, prev] of oldByKey) {
    if (seen.has(key)) continue;
    const status = a.total !== null && b.total !== null ? 'absent' : 'incomplete';
    rows.push({ status, now: null, prev });
  }

  const comparable = a.complete && b.complete;
  const counts = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  for (const r of rows) counts[r.status]++;
  const pagination = {
    before: facts(b),
    after: facts(a),
    comparable,
    note: comparable ? 'both snapshots are exhaustive' : 'at least one snapshot is paginated or of unknown size: missing issues are not called fixed',
  };
  return { ...rank(rows), counts, pagination };
}

function facts(p) {
  return { total: p.total, pageIndex: p.pageIndex, pages: p.pages, returned: p.returned, complete: p.complete };
}

/** Render the morning handoff. Untrusted fields are escaped; messages omitted. */
export function markdown(comparison, gate) {
  if (!comparison || typeof comparison !== 'object' || !comparison.counts || !comparison.pagination) {
    throw new TypeError('markdown: pass the object returned by compare(before, after)');
  }
  if (gate !== undefined && gate !== null && typeof gate !== 'object') {
    throw new TypeError('markdown: gate must be a quality-gate object or omitted');
  }
  return render(comparison, gate ?? null);
}
