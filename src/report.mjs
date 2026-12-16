// Dawn Ledger CLI: read two snapshots, print a Markdown handoff or JSON.
import { readFileSync } from 'node:fs';

export const USAGE = `Dawn Ledger — compare two SonarQube api/issues/search snapshots.

Usage:
  dawn-ledger --before <file> --after <file> [options]

Required:
  --before <file>   earlier snapshot JSON (chronologically first)
  --after  <file>   later snapshot JSON (chronologically second)

Options:
  --gate <file>     quality gate JSON, e.g. {"projectStatus":{"status":"ERROR","conditions":[...]}}
  --json            print machine JSON instead of Markdown
  --out <file>      write to <file> instead of stdout (errors still go to stderr)
  --strict          exit 4 when a snapshot is paginated or has unknown totals
  -h, --help        show this help and exit 0
  -V, --version     show the version and exit 0

Exit codes: 0 ok | 2 usage or input error | 4 pagination not comparable (--strict)
Statuses:  new, reopened, still_present, resolved, absent, incomplete.
           Missing issues are never reported as fixed. They are "absent" (unverified) or "incomplete".
           An issue is identified by its Sonar key alone.`;

const FLAGS = new Set(['json', 'strict', 'help', 'h', 'version', 'V']);
const VALUES = new Set(['before', 'after', 'gate', 'out']);

export class UsageError extends Error {}

/** Parse argv (after the node binary and script) into options. Throws UsageError. */
export function parseArgs(argv) {
  const opts = { json: false, strict: false, help: false, version: false, before: null, after: null, gate: null, out: null };
  const seen = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--') && arg !== '-h' && arg !== '-V') throw new UsageError(`unexpected argument: ${arg}`);
    const name = arg.replace(/^--?/, '');
    const eq = name.indexOf('=');
    const key = eq === -1 ? name : name.slice(0, eq);
    if (seen.has(key)) throw new UsageError(`--${key} given more than once`);
    seen.add(key);
    if (key === 'help' || key === 'h') { opts.help = true; continue; }
    if (key === 'version' || key === 'V') { opts.version = true; continue; }
    if (FLAGS.has(key)) { opts[key] = true; continue; }
    if (!VALUES.has(key)) throw new UsageError(`unknown option: --${key}`);
    const value = eq === -1 ? argv[++i] : name.slice(eq + 1);
    if (value === undefined || value === '' || (eq === -1 && value.startsWith('--'))) {
      throw new UsageError(`--${key} needs a file path`);
    }
    const target = key === 'out' ? 'out' : key;
    if (opts[target] !== null) throw new UsageError(`--${key} given more than once`);
    opts[target] = value;
  }
  if (opts.help || opts.version) return opts;
  for (const required of ['before', 'after']) {
    if (!opts[required]) throw new UsageError(`--${required} <file> is required`);
  }
  return opts;
}

/** Read and parse one JSON file with a precise, path-naming error. */
export function loadJson(file) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch (err) {
    throw new UsageError(`cannot read ${file}: ${err.code ?? err.message}`);
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new UsageError(`${file} is not valid JSON: ${err.message}`);
  }
}
