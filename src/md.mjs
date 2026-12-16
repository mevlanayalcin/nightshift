// Dawn Ledger renderer: every untrusted field passes through esc(); only counts,
// rule keys, file paths and severities are printed.
import { STATUSES, SEV_ACTION } from './core.mjs';

const LABEL = {
  new: 'NEW',
  reopened: 'REOPENED',
  still_present: 'STILL PRESENT',
  resolved: 'RESOLVED',
  absent: 'ABSENT (unverified)',
  incomplete: 'INCOMPLETE (unknown totals)',
};
const LIMIT = { list: 50, files: 25, perFile: 10 };

/** Escape untrusted text so it cannot inject Markdown, HTML or link syntax. */
export function esc(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(/[\\`*_[\]()#+\-!|<>~^=:@$]/g, (c) => '\\' + c)
    .replace(/\s+/g, ' ')
    .trim();
}

const code = (v) => '`' + esc(v).replace(/`/g, '') + '`';

function line(r) {
  const i = r.now ?? r.prev;
  const site = i.component ? esc(i.component) + (i.line ? ':' + i.line : '') : '_(unknown file)_';
  const action = SEV_ACTION[i.severity] ?? 'review';
  const tag = r.status === 'still_present' ? '' : ' — ' + esc(LABEL[r.status] ?? r.status);
  return '- **' + esc(i.severity) + '**' + (i.type ? ' ' + esc(i.type) : '') + ' ' + code(i.rule ?? 'unknown-rule') + ' ' + site + ' — ' + action + tag;
}

function pageNote(p) {
  if (p.complete) return 'total ' + p.total + ', exhaustive';
  if (p.total === null) return p.returned + ' returned, total unknown';
  return p.returned + ' of ' + p.total + ' returned (page ' + p.pageIndex + ' of ' + p.pages + '), not exhaustive';
}

/** api/qualitygates/project_status nests the gate state under projectStatus. */
function gateStatus(gate) {
  const status = gate?.projectStatus?.status ?? gate?.status;
  return typeof status === 'string' && status.trim() ? esc(status).toUpperCase() : null;
}

function gateConditions(gate) {
  const conditions = gate?.projectStatus?.conditions ?? gate?.conditions;
  return Array.isArray(conditions) ? conditions.length : 0;
}

function gateLine(gate) {
  const status = gateStatus(gate);
  if (!status) return '**unknown** — no gate status supplied, not verified';
  const n = gateConditions(gate);
  const verdict = status === 'ERROR' || status === 'FAILED' ? 'release blocked' : status === 'OK' ? 'within thresholds' : 'not verified';
  return '**' + status + '** (' + n + ' condition' + (n === 1 ? '' : 's') + ') — ' + verdict;
}

/** Render the morning handoff from a compare() result plus an optional gate. */
export function render(c, gate) {
  const n = (s) => c.counts?.[s] ?? 0;
  const out = ['# Dawn Ledger — morning handoff', '', '## Quality gate', '', gateLine(gate), ''];
  out.push('## Summary', '', '| Status | Issues |', '| --- | ---: |');
  for (const s of STATUSES) out.push('| ' + esc(LABEL[s] ?? s) + ' | ' + n(s) + ' |');
  out.push('', 'Snapshots: before — ' + pageNote(c.pagination.before) + '; after — ' + pageNote(c.pagination.after) + '.');
  if (!c.pagination.comparable) {
    out.push('', '> ' + esc(c.pagination.note) + '. Resolution requires an explicit status change.');
  }
  out.push('');
  const section = (title, rows) => {
    out.push('## ' + title + ' (' + rows.length + ')', '');
    if (!rows.length) out.push('_None._');
    else for (const r of rows.slice(0, LIMIT.list)) out.push(line(r));
    if (rows.length > LIMIT.list) out.push('- …' + (rows.length - LIMIT.list) + ' more in the JSON output');
    out.push('');
  };
  section('New', c.new ?? []);
  section('Reopened', c.reopened ?? []);
  section('Still present (ranked by severity, then age)', c.still_present ?? []);
  out.push('## By file — new + reopened', '');
  if (!(c.files ?? []).length) out.push('_No new work grouped by file._', '');
  for (const f of (c.files ?? []).slice(0, LIMIT.files)) {
    out.push('### ' + code(f.file) + ' (' + f.items.length + ')', '');
    for (const r of f.items.slice(0, LIMIT.perFile)) out.push(line(r));
    if (f.items.length > LIMIT.perFile) out.push('- …' + (f.items.length - LIMIT.perFile) + ' more here');
    out.push('');
  }
  if ((c.files ?? []).length > LIMIT.files) out.push('- …' + (c.files.length - LIMIT.files) + ' more files in the JSON output', '');
  out.push('## Next steps', '');
  const steps = [];
  if (n('new') + n('reopened')) steps.push('Work the new/reopened list top-down: blockers and criticals first.');
  if (!c.pagination.comparable) steps.push('Capture an exhaustive snapshot before treating anything as fixed.');
  if (n('absent') || n('incomplete')) steps.push('Re-check ' + (n('absent') + n('incomplete')) + ' unverified item(s) before closing them.');
  if (n('resolved') && c.pagination.comparable) steps.push('Confirmed ' + n('resolved') + ' resolved issue(s): keep their tests green.');
  const status = gateStatus(gate);
  if (!status) steps.push('Attach the quality gate status; it is currently unknown.');
  if (status === 'ERROR' || status === 'FAILED') steps.push('Gate failed: do not release until it passes.');
  if (!steps.length) steps.push('Nothing new; keep the gate green.');
  for (const s of steps) out.push('- ' + s);
  out.push('', '---', '_Dawn Ledger: status comes only from these two snapshots. Absent items are unverified, not fixed._', '');
  return out.join('\n');
}
