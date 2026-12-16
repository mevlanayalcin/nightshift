import test from 'node:test';
import assert from 'node:assert/strict';
import { compare, markdown } from '../src/ledger.mjs';
import { esc } from '../src/md.mjs';
import { issue, snapshot } from './helpers.mjs';

const hostile = [
  '# [x](javascript:alert(1))',
  '<img src=x onerror=alert(1)>',
  '**bold** _it_ `code` | pipe',
  'line\nbreak\r\n\r## heading',
  '[link](https://evil.example)',
];

test('esc neutralizes Markdown, HTML, link and control syntax', () => {
  for (const raw of hostile) {
    const out = esc(raw);
    assert.doesNotMatch(out, /(^|\s)(#{1,6}\s|-{2,}\s|>\s)/, `structural: ${JSON.stringify(out)}`);
    assert.doesNotMatch(out, /<[^>]*>|javascript:|\)\(|\s{2}/, `has structure: ${JSON.stringify(out)}`);
    assert.doesNotMatch(out, /[\r\n\u0000]/, 'no raw newlines');
    for (const ch of out) assert.ok(ch.charCodeAt(0) >= 32, 'no control chars');
  }
  assert.equal(esc(''), '');
  assert.equal(esc(null), '');
});

test('hostile component, rule and severity cannot inject into the handoff', () => {
  const c = compare(snapshot([]), snapshot([issue({ component: hostile[0] + '\n## Fake heading', rule: hostile[1], severity: 'BLOCKER' })], { total: 1 }));
  const md = markdown(c, { status: 'OK', conditions: [] });
  assert.doesNotMatch(md, /<img/, 'raw HTML escaped');
  assert.doesNotMatch(md, /\(javascript:/, 'link syntax escaped');
  assert.ok(md.includes('\\#\\# Fake heading'), 'heading markers escaped');
  assert.equal(md.split('\n').filter((l) => l.startsWith('## ')).length >= 5, true, 'only our own headings remain');
});

test('issue messages are never reproduced in the output', () => {
  const secretish = 'Synthetic token ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
  const c = compare(snapshot([]), snapshot([issue({ message: secretish })], { total: 1 }));
  const md = markdown(c, null);
  const json = JSON.stringify({ ...c, ranked: undefined, action: undefined });
  assert.ok(!md.includes('ABCDEFGHIJKLMNOP'), 'message text not in Markdown');
  assert.ok(!json.includes('ABCDEFGHIJKLMNOP'), 'message text not in serialized comparison');
  assert.ok(!json.includes('msgHash'), 'no digest field either');
});

test('gate states render as unknown, OK and FAILED', () => {
  const c = compare(snapshot([]), snapshot([]));
  assert.match(markdown(c, null), /## Quality gate\n\n\*\*unknown\*\*/);
  assert.match(markdown(c, {}), /\*\*unknown\*\* — no gate status supplied, not verified/);
  assert.match(markdown(c, { status: 'OK' }), /\*\*OK\*\* \(0 conditions\) — within thresholds/);
  const failed = markdown(c, { status: 'FAILED', conditions: [{}, {}] });
  assert.match(failed, /\*\*FAILED\*\* \(2 conditions\) — release blocked/);
  assert.match(failed, /Gate failed: do not release/);
});

test('ERROR gate status blocks release, including nested projectStatus', () => {
  const c = compare(snapshot([]), snapshot([]));
  const flat = markdown(c, { status: 'ERROR' });
  assert.match(flat, /\*\*ERROR\*\* \(0 conditions\) — release blocked/);
  assert.match(flat, /Gate failed: do not release/);
  const nested = markdown(c, { projectStatus: { status: 'ERROR', conditions: [{}, {}, {}] } });
  assert.match(nested, /\*\*ERROR\*\* \(3 conditions\) — release blocked/);
  assert.match(nested, /Gate failed: do not release/);
  const okNested = markdown(c, { projectStatus: { status: 'OK', conditions: [] } });
  assert.match(okNested, /\*\*OK\*\* \(0 conditions\) — within thresholds/);
  assert.doesNotMatch(okNested, /Gate failed/);
});

test('handoff includes summary, per-file sections and next steps', () => {
  const before = snapshot([issue({ key: 'A' })]);
  const after = snapshot([issue({ key: 'A' }), issue({ key: 'B', line: 22, message: 'Synthetic new', component: 'src/b.js' })], { total: 2 });
  const md = markdown(compare(before, after), { status: 'FAILED' });
  for (const heading of ['# Dawn Ledger', '## Quality gate', '## Summary', '## New', '## Reopened', '## Still present', '## By file', '## Next steps']) {
    assert.ok(md.includes(heading), `missing ${heading}`);
  }
  assert.match(md, /### `src\\?\/b\.js` \(1\)/, 'new file grouped');
  assert.match(md, /\*\*MAJOR\*\*/, 'severity shown');
});

test('pagination warning appears when snapshots are not comparable', () => {
  const c = compare(snapshot([issue({ key: 'A' }), issue({ key: 'B', line: 2, message: 'm2' })]), snapshot([issue({ key: 'A' })], { total: 40, ps: 5 }));
  const md = markdown(c, null);
  assert.match(md, /not exhaustive/);
  assert.match(md, /not called fixed/);
  assert.ok(md.includes('ABSENT \\(unverified\\) | 1'));
});
