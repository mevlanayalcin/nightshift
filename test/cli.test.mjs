// CLI end-to-end tests: spawn the real entry point, no network, no shell.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cli, issue, snapshot, tempDir, writeJson } from './helpers.mjs';

// Each case gets its own private temp dir, removed when the case ends.
const withDir = (fn) =>
  test(fn.name, async () => {
    const d = tempDir();
    try {
      assert.equal((await import('node:fs')).statSync(d).mode & 0o077, 0);
      await fn(d);
    } finally {
      rmSync(d, { recursive: true, force: true });
    }
  });

const before = () => snapshot([issue({ key: 'OLD-1', status: 'OPEN' })]);
const after = () => snapshot([issue({ key: 'OLD-1', status: 'OPEN' }), issue({ key: 'NEW-1', component: 'src/b.js', line: 22 })], { total: 2 });

await withDir(async function helpExitsZeroAndListsUsage(d) {
  const r = cli(['--help']);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Dawn Ledger — compare two SonarQube/);
  assert.match(r.stdout, /--before <file>/);
  assert.match(r.stdout, /--strict\s+exit 4/);
  assert.match(r.stdout, /Exit codes: 0 ok \| 2 usage or input error \| 4 pagination not comparable/);
  assert.equal(r.stderr, '', 'help writes nothing to stderr');

  // A second help spelling and --version behave the same way.
  assert.equal(cli(['-h']).stdout, r.stdout);
  const v = cli(['--version']);
  assert.equal(v.code, 0, v.stderr);
  assert.match(v.stdout, /^\d+\.\d+\.\d+\n$/, 'bare semver line');
});

await withDir(async function invalidOptionsAndNonJsonInputExitTwo(d) {
  const okay = writeJson(d, 'ok.json', before());

  const cases = [
    [['--bogus'], /unknown option: --bogus/],
    [['--before', okay], /--after <file> is required/],
    [['--before', okay, '--after'], /--after needs a file path/],
    [['--before', okay, '--after', okay, '--before', okay], /--before given more than once/],
    [[okay], /unexpected argument:/],
    [['--before', join(d, 'missing.json'), '--after', okay], /cannot read .*missing\.json/],
  ];
  for (const [args, pattern] of cases) {
    const r = cli(args);
    assert.equal(r.code, 2, `${args.join(' ')} must exit 2`);
    assert.match(r.stderr, pattern, args.join(' '));
    assert.match(r.stderr, /Try --help for usage\./, 'usage error points at --help');
    assert.equal(r.stdout, '', 'errors never print to stdout');
  }

  // Non-JSON input names the offending file and stays a usage error.
  const junk = join(d, 'junk.json');
  writeFileSync(junk, 'not json at all');
  const r = cli(['--before', junk, '--after', okay]);
  assert.equal(r.code, 2);
  assert.match(r.stderr, /junk\.json is not valid JSON/);
  assert.match(r.stderr, /Try --help for usage\./);
  assert.equal(r.stdout, '');
});

await withDir(async function goodSnapshotsPrintJson(d) {
  const b = writeJson(d, 'before.json', before());
  const a = writeJson(d, 'after.json', after());
  const r = cli(['--before', b, '--after', a, '--json']);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '', 'clean run is silent on stderr');
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.counts, { new: 1, reopened: 0, still_present: 1, resolved: 0, absent: 0, incomplete: 0 });
  assert.equal(out.pagination.comparable, true);
  assert.equal(out.pagination.note, 'both snapshots are exhaustive');
  assert.deepEqual(out.new.map((row) => row.now.key), ['NEW-1']);
  assert.equal(out.new[0].status, 'new');
  // Machine output carries no Markdown framing.
  assert.doesNotMatch(r.stdout, /^# Dawn Ledger/);
});

await withDir(async function nestedErrorGateBlocksReleaseInMarkdown(d) {
  const b = writeJson(d, 'before.json', before());
  const a = writeJson(d, 'after.json', after());
  const gate = writeJson(d, 'gate.json', { projectStatus: { status: 'ERROR', conditions: [{ metricKey: 'bugs' }, { metricKey: 'coverage' }] } });
  const r = cli(['--before', b, '--after', a, '--gate', gate]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stderr, '');
  assert.match(r.stdout, /^# Dawn Ledger — morning handoff/);
  assert.match(r.stdout, /\*\*ERROR\*\* \(2 conditions\) — release blocked/);
  assert.match(r.stdout, /Gate failed: do not release until it passes\./);
  // Rule and type pass through esc(), so their separators are backslash-escaped.
  assert.match(r.stdout, /- \*\*MAJOR\*\* CODE\\_SMELL `squid\\:S001` src\/b\.js:22 — schedule this sprint — NEW/);
  // Synthetic message text never reaches the handoff.
  assert.doesNotMatch(r.stdout, /Synthetic message/);
});

await withDir(async function strictExitFourOnIncompleteSnapshots(d) {
  // The after page claims 40 issues but returns two: not exhaustive, and an
  // earlier key it omits may only be called absent, never fixed.
  const b = writeJson(d, 'before.json', snapshot([issue({ key: 'OLD-1' }), issue({ key: 'GONE-1', line: 3 })]));
  const a = writeJson(d, 'after.json', snapshot([issue({ key: 'OLD-1' }), issue({ key: 'OLD-2', line: 4 })], { total: 40, ps: 5 }));
  const r = cli(['--before', b, '--after', a, '--strict']);
  assert.equal(r.code, 4, 'incomplete snapshots exit 4 under --strict');
  assert.match(r.stderr, /warning: a snapshot is paginated or of unknown size; missing issues are not treated as fixed/);
  assert.match(r.stdout, /not exhaustive/, 'handoff still rendered on stdout');
  assert.match(r.stdout, /not called fixed/);
  // The table label itself carries escaped parens (md.mjs escapes them).
  assert.ok(r.stdout.includes('| ABSENT \\(unverified\\) | 1 |'));
  assert.ok(r.stdout.includes('| INCOMPLETE \\(unknown totals\\) | 1 |'));
  assert.match(r.stdout, /Re-check 2 unverified item\(s\) before closing them\./);

  // Without --strict the same input is exit 0; an exhaustive pair under
  // --strict is also exit 0 with no warning.
  const loose = cli(['--before', b, '--after', a]);
  assert.equal(loose.code, 0);
  assert.equal(loose.stderr, '');
  const full = writeJson(d, 'full.json', snapshot([issue({ key: 'OLD-1' })], { total: 1 }));
  const exact = cli(['--before', b, '--after', full, '--strict', '--json']);
  assert.equal(exact.code, 0, exact.stderr);
  assert.equal(exact.stderr, '');
});

await withDir(async function outWritesFileInsteadOfStdout(d) {
  const b = writeJson(d, 'before.json', before());
  const a = writeJson(d, 'after.json', after());
  const out = join(d, 'handoff.md');
  const r = cli(['--before', b, '--after', a, '--out', out]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, '', 'nothing on stdout when --out is used');
  assert.match(r.stderr, new RegExp(`dawn-ledger: wrote ${out.replaceAll(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
  const text = readFileSync(out, 'utf8');
  assert.match(text, /^# Dawn Ledger — morning handoff/);
  assert.match(text, /\*\*unknown\*\* — no gate status supplied, not verified/);

  // --strict still reports exit 4 while writing the file.
  const short = writeJson(d, 'short.json', snapshot([issue({ key: 'OLD-1' }), issue({ key: 'OLD-2', line: 4 })], { total: 40, ps: 5 }));
  const strictOut = join(d, 'strict.md');
  const s = cli(['--before', b, '--after', short, '--out', strictOut, '--strict']);
  assert.equal(s.code, 4);
  assert.equal(s.stdout, '');
  assert.match(s.stderr, /warning: a snapshot is paginated/);
  assert.match(readFileSync(strictOut, 'utf8'), /not exhaustive/);

  // An unwritable target is a usage error, not a crash.
  const bad = cli(['--before', b, '--after', a, '--out', join(d, 'no-such-dir', 'x.md')]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /cannot write .*no-such-dir/);
  assert.match(bad.stderr, /Try --help for usage\./);
});
