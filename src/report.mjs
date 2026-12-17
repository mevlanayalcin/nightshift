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
  Boolean options accept =true/=false or a separate true/false (lowercase).
  -h, --help        show this help and exit 0
  -V, --version     show the version and exit 0

Exit codes: 0 ok | 2 usage or input error | 4 pagination not comparable (--strict)
Statuses:  new, reopened, still_present, resolved, absent, incomplete.
           Missing issues are never reported as fixed. They are "absent" (unverified) or "incomplete".
           An issue is identified by its Sonar key alone.`;

const FLAGS = new Set(['json', 'strict', 'help', 'h', 'version', 'V']);
const VALUES = new Set(['before', 'after', 'gate', 'out']);
const BOOLEAN_LITERALS = new Map([['true', true], ['false', false]]);
const CANONICAL = { h: 'help', V: 'version' };

export class UsageError extends Error {}

/** Map a documented alias to its canonical option name. */
function canonicalKey(key) {
  return CANONICAL[key] ?? key;
}

/** Turn a bare or assigned boolean option into true/false, rejecting malformed values. */
function booleanValue(key, assigned) {
  if (assigned === undefined) return true;
  const value = BOOLEAN_LITERALS.get(assigned);
  if (value === undefined) throw new UsageError(`--${key} expects true or false, got: ${assigned}`);
  return value;
}

/** A separated value is only taken when it is not another option and is a lone lowercase boolean. */
function separatedBoolean(key, next) {
  if (next === undefined || next.startsWith('--')) return { value: true, consumed: false };
  if (!BOOLEAN_LITERALS.has(next)) return { value: true, consumed: false };
  return { value: booleanValue(key, next), consumed: true };
}

/** A value option needs a non-empty path that is not another option. */
function valuePath(key, assigned, next) {
  const value = assigned === undefined ? next : assigned;
  const missing = value === undefined || value === '' || (assigned === undefined && value.startsWith('--'));
  if (missing) throw new UsageError(`--${key} needs a file path`);
  return value;
}

/** Store one option, refusing a repeat of the same canonical name. */
function put(opts, seen, key, value) {
  const target = canonicalKey(key);
  if (seen.has(target)) throw new UsageError(`--${target} given more than once`);
  seen.add(target);
  opts[target] = value;
}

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
    const assigned = eq === -1 ? undefined : name.slice(eq + 1);
    if (FLAGS.has(key)) {
      const bare = booleanValue(key, assigned);
      if (assigned !== undefined) { put(opts, seen, key, bare); continue; }
      const separated = separatedBoolean(key, argv[i + 1]);
      if (separated.consumed) i++;
      put(opts, seen, key, separated.value);
      continue;
    }
    if (!VALUES.has(key)) throw new UsageError(`unknown option: --${key}`);
    if (seen.has(canonicalKey(key))) throw new UsageError(`--${key} given more than once`);
    if (assigned === undefined) { put(opts, seen, key, valuePath(key, assigned, argv[i + 1])); i++; }
    else put(opts, seen, key, valuePath(key, assigned, undefined));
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
