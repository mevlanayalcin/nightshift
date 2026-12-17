# Night Shift / Dawn Ledger

Operator guide for this repository. Licence MIT. Built with Tirion.

Dawn Ledger compares two SonarQube `api/issues/search` snapshots into a Markdown morning
handoff. Night Shift runs a durable, resumable repair attempt over injected adapters, with a
read-only rehearsal for local use.

## Requirements

Linux, Node.js 22.24.x, npm. Install without package lifecycle scripts.

```sh
npm ci --ignore-scripts
npm test
npm run coverage             # generate coverage/lcov.info before a Sonar scan
```

## Morning handoff

Capture both snapshots in chronological order, then compare them.

```sh
npm run report -- --before before.json --after after.json --gate gate.json
```

`--gate` attaches the `api/qualitygates/project_status` body and a missing gate reads as
**unknown**, never as passing. `--json` prints machine output. `--out` writes a file while
errors stay on stderr. `--strict` exits `4` when a snapshot is paginated or of unknown size,
and `--help` or `--version` exit `0`. Known failures exit `2` with `dawn-ledger:` on stderr,
covering a usage mistake, unreadable input, malformed JSON, a duplicate issue key or an
unwritable `--out` path.

Issue identity is the Sonar key alone, case included. A missing issue is never reported as
fixed. It appears as `absent (unverified)` or `incomplete (unknown totals)`, and only an
explicit `CLOSED` or `RESOLVED` status counts as resolved.

## Local rehearsal

```sh
node src/watch.mjs DIRECTORY RUNID
```

`src/watch.mjs` reads Sonar 13 times at a 299 second cadence, against the fixed loopback
project `nightshift-local` on port 19000. Only those Sonar requests stay local. Omega Scout,
Reviewer and Editor send sanitized fields to the external Adaption DeepSeek endpoint
configured in `src/omega.mjs`. Candidates are filtered by rule and line, and the analysis id
plus selected key are recorded in the private journey database. Raw logs are never published.

The rehearsal is read-only. The Reviewer sees no patch, so every cycle holds, and the
`0.50 USD` check in the watch guards model spend. Costs are estimates and no absolute
provider billing guarantee is made. Keep `SONAR_TOKEN` and `ADAPTION_API_KEY` in the
environment through your secret manager. Fatal errors print a code such as `ENV` only.

## Repair runs

`src/shift.mjs` is separate from the watch. It filters `src/` paths, uses injected
`snapshot`, `fix` and `verify` adapters, and calls real Omega for Scout, Reviewer and Editor.
A fix adapter returns only `{changed, sha, costUsd, usage}`, and raw code is refused whole.
Fix proposals made through Tirion happen before review and require operator-controlled
verification on the same patch SHA-256 digest. A missing or mismatched verification holds. A
Reviewer `READY` is advisory, and nothing is pushed, merged or applied automatically.

The verify adapter is called with `null` when there is no patch, otherwise with
`{sha, issueKey}`, where `issueKey` is the key Scout picked. It returns
`{testsPassed, gate, sha, issue}`: `sha` is the full 64-hex SHA-256 of the applied patch, and
`issue` must come from a fresh query of that one key, as `{key, status, resolution}` plus any
fields of the query response. A run is READY only when the patch changed, tests pass, both
gates read `OK`, the digest matches exactly, and that fresh issue is the same key with status
`RESOLVED` or `CLOSED` and resolution `FIXED`. Only that key leaves the failing list; every
other finding keeps the run on HOLD. The verification checkpoint stores only normalized
evidence fields. The editor summary is stored separately.

Restarting a run reuses its checkpoints. A run started under an older plan therefore cannot
resume. The first step is named `v2-<revision>`. A run recorded under `source-<revision>`
stops with `EPLAN` rather than replaying a decision made before issue evidence was required.
Start such runs under a new run ID.

The proposalAdapter in src/proposal.mjs runs Tirion in a new private directory outside the source tree.
It sends a short code excerpt to Adaption. Use it only with approved, non-sensitive code.
It writes an unapplied one-line diff for the operator to inspect. The SHA-256 digest identifies those exact bytes.

## Durability

Each run lives in `DIRECTORY/.journeys/` as a private `node:sqlite` database with WAL and
`synchronous=FULL`, guarded by `flock -n` on an inherited descriptor. Every atomic
checkpoint commits its state change with its event row. An interrupted step is held unless
declared `retrySafe`, and a changed plan or corrupt checkpoint stops the run. A second
concurrent run is refused with `ELOCK`, while a run cut short by `SIGKILL` resumes without
replaying a completed step. Reproduce both with `node --test test/durable.test.mjs`.

## Secret scanning

The pre-commit hook and the `Checks` workflow run `gitleaks git --redact`, so gitleaks
v8.30.1 is a prerequisite on `PATH`. After checking `gitleaks version`, enable the hook once
per clone with `git config core.hooksPath .githooks`.

## Limitations

A paginated or unknown-size snapshot cannot prove an issue is fixed. The rehearsal covers 13
local samples and makes no SonarQube Cloud claim. Model text is bounded yet still narrative.
Check status belongs to each run, and no contest, submission or award outcome is claimed.

## Offline morning report

Use a completed 38-review patrol log and its SHA-256 from a trusted, separately
retained manifest. Keep the original unchanged. Pick a fresh output path.

```sh
node src/morning.mjs runs/night-shift.log "$EXPECTED_SHA256" morning.html
```

Open the single file locally. Select a bar or use the previous and next buttons to
inspect a review. The source table maps each decision, workload and model charge
to lines in the original JSONL. Print from the report for a static copy.

The command exits 2 for invalid input or an existing output file. It checks the
provided digest, event order, totals, timing and completion before rendering.
A matching digest checks file integrity. Trust in the original collection still
depends on the provenance of the manifest. The page contains validated fields
only, has no remote dependencies and uses hashes for its script and stylesheet.

## Running the patrol

The long run requires a local SonarQube instance on port 19000, a private
`nightshift-dev` analysis pinned to the exact commit, and an Adaption account
for Omega. Check the current model pricing and set provider limits first.
Supply `SONAR_TOKEN` and `ADAPTION_API_KEY` through your secret manager. Never
put these in the log. Ensure an approved Tirion profile and binary are present
at `~/.local/bin/tirion` with profile `adaption` if you allow proposal generation. Run from a clean snapshot.

```sh
npm run coverage
# Run your local Sonar scanner with sonar.scm.revision set to the full HEAD.
umask 077
run=$(mktemp -d)
rev=$(git rev-parse HEAD)
mkdir "$run/runs"
log="$run/runs/night-shift.log"
stamp() {
  printf '{"at":"%s","event":"%s","revision":"%s","status":%s}\n' \
    "$(date -u +%FT%T.%3NZ)" "$1" "$rev" "$2" >> "$log"
}
stamp controller-start 0
rc=0
node src/patrol.mjs "$run" "$rev" >> "$log" || rc=$?
stamp controller-exit "$rc"
sha256sum "$log"
```

The worker emits UTC JSONL to stdout. The external supervisor must capture
stdout in a new private log with controller-start and controller-exit records.
The offline report requires this complete envelope. The worker persists a
private SQLite journey under the supplied directory. Each check exercises
seeded synthetic input pages locally. Reviewer inspects live gate and issue
counts every ten minutes. HOLD increases the next test batch. Scout and Tirion
are used only for a real eligible issue. Editor prepares a private handoff.
The 38 reviews span 370 minutes. Repeated reads of one analysis are explicitly
counted as one distinct analysis. Token charges are estimates.

## Operator-verified change

`src/bridge.mjs` connects a stable Sonar snapshot to the repair journey. Inject
a proposal adapter and an operator-controlled validation function. The operator
inspects the exact diff, tests a disposable copy and scans that copy in the
same local project with the first 40 characters of the patch digest as its
analysis revision. Validation returns the diff bytes, full digest, source
revision, selected issue key, test totals and exit code. A second stable
analysis must confirm the same issue as fixed. Other open issues or any test
failure keep the change on hold. The bridge never runs model text or merges a
change. A failed attempt retains its own evidence and run ID.

Boolean CLI options support bare flags, lowercase `true` or `false` after
an equals sign, and separate lowercase values. For example, `--strict=false`
keeps the partial-page caveat visible without requesting exit code 4.
