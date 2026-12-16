#!/usr/bin/env node
// Dawn Ledger entry point. Process concerns stay here so report.mjs is testable.
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, loadJson, UsageError, USAGE } from './report.mjs';
import { compare, markdown } from './ledger.mjs';

export const VERSION = '0.1.0';

/** Run the CLI. Returns { code, stdout, stderr }; never touches the process. */
export function run(argv) {
  try {
    const opts = parseArgs(argv);
    if (opts.help) return { code: 0, stdout: USAGE + '\n', stderr: '' };
    if (opts.version) return { code: 0, stdout: VERSION + '\n', stderr: '' };
    const comparison = compare(loadJson(opts.before), loadJson(opts.after));
    const gate = opts.gate ? loadJson(opts.gate) : null;
    const text = opts.json ? JSON.stringify(comparison, null, 2) + '\n' : markdown(comparison, gate);
    const code = opts.strict && !comparison.pagination.comparable ? 4 : 0;
    const warning = code === 4 ? 'dawn-ledger: warning: a snapshot is paginated or of unknown size; missing issues are not treated as fixed\n' : '';
    if (!opts.out) return { code, stdout: text, stderr: warning };
    try {
      writeFileSync(opts.out, text, 'utf8');
    } catch (err) {
      throw new UsageError(`cannot write ${opts.out}: ${err.code ?? err.message}`);
    }
    return { code, stdout: '', stderr: warning + `dawn-ledger: wrote ${opts.out}\n` };
  } catch (err) {
    const known = err instanceof UsageError;
    const message = known ? err.message : `internal error: ${err?.message ?? err}`;
    const hint = known ? '\nTry --help for usage.\n' : '';
    return { code: 2, stdout: '', stderr: `dawn-ledger: ${message}${hint}` };
  }
}

const invokedDirectly = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invokedDirectly) {
  const { code, stdout, stderr } = run(process.argv.slice(2));
  if (stdout) process.stdout.write(stdout.endsWith('\n') ? stdout : stdout + '\n');
  if (stderr) process.stderr.write(stderr);
  process.exitCode = code;
}
