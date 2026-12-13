# Changelog

This file starts at the versions the public registries served on 2026-10-21. It does not restate earlier releases. A heading under "Current registry releases" is a package that was already on npm or PyPI. A heading under "In this tree, not on a registry" is source in this repository and is not a release.

Merging a pull request does not publish.

## Proposed releases for VAN-729 (not published)

These four versions are proposed for the first publish from this repository. Zach confirms the numbers on the release-prep pull request. None of them is on npm or PyPI. Merging does not publish, and nothing here creates a tag.

| Package | Published | Proposed | Changes counted from |
| --- | --- | --- | --- |
| `@vantio/cli` | 0.3.27 | 0.4.0 | `69f511b` (tree matched npm 0.3.27) |
| `@vantio/agent-sdk` | 0.2.4 | 0.3.0 | `69f511b` (tree matched npm 0.2.4) |
| `@vantio/optics-mcp` | 0.1.2 | 0.2.0 | `69f511b` (tree matched npm 0.1.2) |
| `vantio-agent-sdk` | 3.1.2 | 3.2.0 | `69f511b` (tree matched PyPI 3.1.2). 3.1.3 is skipped: open-core holds a different sealed 3.1.3. |

Optics observes and records metadata. It does not stop, change or hold back a call. Phantom Engine is in development (Roadmap); nothing in these releases enforces a rule.

### Breaking changes

All four are minor bumps because of these changes. Read them before you upgrade a script or a reader.

1. **One `--json` contract, `vantio.optics.cli.v1`** (`@vantio/cli`). Every `--json` document starts with `"schema": "vantio.optics.cli.v1"`, every key is snake_case, and `host` is the destination host everywhere. Export lines, syslog bodies and the webhook body move to `vantio.optics.export.v2`. `vantio run --json` keeps stdout for the JSON and sends the program's stdout to stderr. The full key table is under "`@vantio/cli` 0.4.0 candidate (unreleased): BREAKING `--json` output" below.
2. **Run-record schema v3** (all four packages). The Node hook, `vantio demo`, `vantio run` and the Python SDK write `schema_version` `3`, described by `run-record.v3.json` (shipped in `@vantio/cli`, `@vantio/optics-mcp` and `vantio-agent-sdk`). No key is renamed. Every reader (the CLI commands and the optics-mcp server) skips a record that does not match v3, or has a newer `schema_version`. A record with no `schema_version`, or a version below 3, is read as before. See [docs/run-record-schema.md](docs/run-record-schema.md).
3. **Exit code 2 when a record was skipped** (`@vantio/cli`). `prove --list`, `prove` and `tail` without `--run`, `search`, `discover`, `coverage`, `destinations` and `export` read the other runs, print one stderr line per skipped file, count it in `skipped_records` with `--json`, and exit 2. They exit 0 when nothing was skipped. A run named with `--run`, `--from` or in `diff` that cannot be read exits 1. A named run that matches no run log now exits 1; it used to print a message and exit 0.

Also changed for callers:

- `@vantio/cli`: the `vantio run` option that withheld MCP frames was removed and exits 2 with a note. The MCP block settings act like observe, with one stderr note. The MCP finding label `WOULD_BLOCK` is now `WOULD_FLAG`.
- `@vantio/agent-sdk`: `reportAnomaly()` does not send to an ingest URL that is not http or https, that holds credentials, or that is plain http to another machine, and it does not follow redirects. It warns instead.
- `vantio-agent-sdk`: `@shield` on a function that is not async raises `TypeError` when it is applied.
- `@vantio/optics-mcp`: moves from zod 3 to zod 4. `tools/list` input schemas drop `"additionalProperties": false`, and validation error wording changes.
- `@vantio/optics-mcp`: needs Node.js 20 or later (`engines.node` `>=20`, was `>=18.3.0`). Its `@modelcontextprotocol/sdk` dependency pulls in `@hono/node-server` 2.x, which declares Node 20, and Node 18 is past end of life. `@vantio/cli` and `@vantio/agent-sdk` have no production dependencies and keep `>=18.3.0` and `>=18.0.0`.

### `@vantio/cli` 0.4.0 (proposed)

Output and exit codes:

- `--json` contract `vantio.optics.cli.v1` and exit code 2 for skipped records (see Breaking changes).
- `prove --list --json` prints JSON. Every command answers `--help` and `-h`, including `vantio run --help`. An unknown command or flag gets a "Did you mean" hint. `export --jsonl=- | head` exits 0 with no stack trace. `NO_COLOR`, or output that is not a terminal, turns colour off (VAN-588).
- A run under `vantio run` that records 0 calls ends with one stderr line that says so and names `VANTIO_EXTRA_LLM_HOSTS` (VAN-581).
- The launch-time line for a Node call says `Optics status: Observed`. `discover --json` takes `application_status` from the recorded HTTP statuses (VAN-641).

Run records and reports:

- `prove` writes an "Optics observation report" (`vantio-observation-<id>.html` by default). It states origin (demo, real or unknown), scope, completeness and that the report is unsigned. Completeness is `unknown`, with the reason, when a signal ended the program, the origin is unknown, or `/proc` sampling was the only source. `run --json` adds `scope` and `completeness_reason`, and `optics_status` is `PARTIAL` for a record that is not complete (VAN-600, VAN-611).
- Under `vantio run`, calls from child processes (Node `spawn`, `exec`, `fork`, worker threads; Python `subprocess`, `multiprocessing`, `os.fork`) reach the run record. A child that had not finished writing makes the run read `partial` (VAN-709).
- `vantio run` keeps a running record while the program runs, and passes stop signals and Ctrl-C to the program (VAN-458, VAN-402).
- `vantio run <program>` attaches the hook when `<program>` is a script whose first line names node or python (VAN-597).
- A record keeps at most `VANTIO_RUN_RECORD_MAX_CALLS` calls (default 100000) and says when it was truncated. `live.jsonl` rotates at `VANTIO_LIVE_JOURNAL_MAX_BYTES` (64 MiB) and is read by byte offset, so non-ASCII text no longer reads as a bad line (VAN-590).
- A call to a known destination takes no lock and does no write on the caller's path; journal lines are batched (VAN-584).
- Recorded URL paths, hosts, error fields and MCP names are masked by pattern before they are written, and old records are masked again when read or exported. Masking may miss some secrets. `VANTIO_UNMASK=1` turns it off (VAN-592).

Readers:

- `prove`, `search`, `tail`, `diff`, `discover` and `status` read `$VANTIO_HOME/runs` when `VANTIO_HOME` is set and not blank (VAN-214).
- `discover`, `search`, `coverage`, `destinations` and `export` leave `vantio demo` runs out unless `--include-demo` is given (VAN-516, VAN-590, VAN-600).
- An exact run id wins over a prefix match, and `prove` and `tail` pick only a run log as the most recent run (VAN-400, VAN-415).

Export:

- `export` checks every destination before it reads a run or sends anything, and exits 1 on a refused URL (VAN-409).
- `export --follow` sends an observation for every call, plus the `new_destination` event (VAN-710).
- `export --syslog=<file>` and `--syslog=-` exit 0 after the write (VAN-605).
- Every event is exported with `verified: false` (OTLP: `vantio.verified=false`) and the reason `unsigned` or `unverifiable`. The CLI does not verify signatures (VAN-598).
- Coverage, destinations and export use the time on MCP records (VAN-408).

MCP awareness (observe only, VAN-583):

- Every MCP frame is forwarded unchanged. Injection and rug-pull checks stay as findings in the record. A server with no entry in the operator file gets the same scan (VAN-599).
- The operator file keeps only its `approved` pins. Allow and deny rules in it are ignored, with one stderr note.
- CR line ends and any-case keys are read (VAN-455).

Recording fixes:

- A `node:http` request that throws while it is created is recorded as an error (VAN-401). `promisify(exec)` keeps Node's shape and a `curl` exec is recorded once (VAN-385). A `curl -K` or `wget -i` file is read only when it is a regular file (VAN-394). A stale `seen.lock` is taken over (VAN-386).
- `NODE_OPTIONS` values are quoted safely. On Windows `--import` gets a `file:` URL. On Node older than 18.18 the program starts without `--import` and MCP awareness is off, with a note (VAN-591).

Removed: the unused `blocked_hosts` list and the byte-based cost estimate (cost now reads unknown).

Package: `bin/vantio.js` ships executable (VAN-254). `repository.url` names `vantioai/vantio-optics`. Shipped files name no retired product (VAN-582) and no prices.

### `@vantio/agent-sdk` 0.3.0 (proposed)

- `reportAnomaly()` refuses an ingest URL that is not http or https, holds credentials, or is plain http to a host other than `localhost`, `127.0.0.1` or `::1`. It warns and does not send. It no longer follows redirects, so the identity header is not sent on to another host.
- CommonJS TypeScript consumers (`.cts`, `module` `node16`/`nodenext`) get `dist/cjs/index.d.ts` for the `require` condition, so TS1471 and TS1479 no longer appear. The build fails if an exports target is missing. Optional options accept `undefined` under `exactOptionalPropertyTypes` (VAN-591).
- `fetchPolicy()` returns fresh copies of its lists. It still loads no policy and returns `DEFAULT_POLICY` with every control off. Its warning, and the one from `redactPII()`, say Phantom Engine is in development (Roadmap). The `VantioPolicy` fields are documented as reserved; Optics does not read them (VAN-583, VAN-600).
- The package description and keywords name no retired product and no upgrade path.
- The package ships its MIT `LICENSE` file.

### `@vantio/optics-mcp` 0.2.0 (proposed)

- **Breaking:** needs Node.js 20 or later (`engines.node` `>=20`, was `>=18.3.0`), because `@hono/node-server` 2.x, which `@modelcontextprotocol/sdk` 1.32 depends on, declares Node 20. With npm's `engine-strict`, an install on Node 18 fails; without it, npm warns (VAN-306).
- The `initialize` handshake reports the package version. 0.1.2 reported `0.1.0` (VAN-310).
- Run records are checked against `schemas/run-record.v3.json`, which now ships in the package. A record that does not match, or that cannot be read, is skipped and counted in `skipped_records`; a cut-short line in `mcp-observations.jsonl` is skipped the same way (VAN-593, VAN-404).
- `optics_prove` writes an Optics observation report: origin, scope, completeness and a Program exit row, unsigned. A missing error count reads unknown. Cost reads unknown (VAN-600, VAN-601, VAN-611, VAN-583).
- `optics_discover_local` leaves `vantio demo` runs out unless `include_demo` is true, and returns `demo_runs_skipped`, `unknown_origin_runs` and `calls_without_host` (VAN-516, VAN-600).
- The machine comes from `system_hostname` (`machine` as fallback). A run is matched by exact id or a unique prefix only (VAN-590).
- Paths read from records are masked by the same rules as the CLI. `runs_dir` and `path` are shown from `~`. A tool failure returns a fixed message, not the JavaScript error. `VANTIO_HOME` is honored, and a blank value is unset (VAN-592, VAN-214, VAN-395).
- Tool text says Phantom Engine is in development (Roadmap). The description and `server.json` name no retired product and no upgrade path.
- `server.json` names the package folder with `repository.subfolder`, the key the MCP Registry schema (`2025-12-11`) defines. 0.1.2 used `subdirectory`, which the registry drops (VAN-730).
- Depends on zod 4 (`^4.6.6`, locked 4.6.7) and `@modelcontextprotocol/sdk` `^1.32.0`. zod 3.25.76 has GHSA-mrhx-c7xc-m3w5, and zod 3 has no fix (VAN-308, VAN-586). `tools/list` input schemas no longer carry `"additionalProperties": false`; unknown keys are still dropped. Validation error wording follows zod 4.
- The lock resolves hono 4.13.26 (was 4.13.13), `@hono/node-server` 2.1.11 (was 2.1.5), body-parser 2.4.0 (was 2.3.0) and cross-spawn 7.1.2 (was 7.0.6), all through `@modelcontextprotocol/sdk`. `pnpm-workspace.yaml` keeps the same floors as vantio-open-core for these and for fast-uri, ip-address and qs. `pnpm audit --prod` reports no advisory (VAN-306, VAN-308).
- The package ships its MIT `LICENSE` file.

### `vantio-agent-sdk` 3.2.0 (proposed)

See [packages/vantio-agent-sdk-py/CHANGELOG.md](packages/vantio-agent-sdk-py/CHANGELOG.md), "3.2.0". It records schema v3 run records, child-process records, path masking, the live block and Run Summary under `vantio run python`, the urllib method fix, typing (`py.typed`, `shield` overloads), and the `@shield` `TypeError` on a function that is not async.

## `@vantio/cli` 0.3.27

npm release, published `2026-11-19T05:36:28.325Z` from `vantioai/vantio-open-core` (`8d0ee95`, release gate run 44457365638). npm latest. The registry tarball is byte-identical to the sealed open-core artifact: sha256 `02939ca6c6b5f3677e368b005d75da7550d01243d7158bc006e3ef420c1e2f4d`, 98062 bytes. Registry signatures, no provenance attestation.

- `vantio run python` installs the Python wrap when `vantio-agent-sdk` is installed. 0.3.26 raised `TypeError` and recorded no Python calls (#10).
- `node:http`, `node:https` and `node:http2` calls record method, path, HTTP status, content type, content length and duration. 0.3.26 recorded them as `REQUEST` with no status (#11).

## Registry check on 2026-11-19

npm and PyPI now serve versions published on 2026-10-21 after the checks below:

- `@vantio/cli` 0.3.26, npm latest until 0.3.27, published `2026-10-21T22:43:41.535Z`. Registry signatures, no provenance attestation. Known issue: with `vantio-agent-sdk` installed, `vantio run python` raises `TypeError` while installing the Python wrap and records no Python calls. 0.3.24 does not have this issue. Fixed in 0.3.27.
- `vantio-agent-sdk` 3.1.2, PyPI latest, uploaded `2026-10-21T22:37:53Z`. Wheel and sdist.

`@vantio/agent-sdk` 0.2.4 and `@vantio/optics-mcp` 0.1.2 are unchanged.

## Registry releases checked on 2026-10-21 (superseded)

The headings below were the registry latest on 2026-10-21. npm latest is now `@vantio/cli` 0.3.27 and PyPI latest is `vantio-agent-sdk` 3.1.2 (checked 2026-12-13).

### `@vantio/cli` 0.3.24

npm release. The registry `time.modified` value checked on 2026-10-21 was `2026-09-26T04:49:18.489Z`. License MIT. Node.js `>=18.3.0`.

The tarball metadata has registry signatures and no provenance attestation. This repository does not keep a separate changelog file beside the CLI. Do not treat the 0.3.26 source in `packages/vantio-cli` as the npm package. On 2026-10-21, `npm install -g @vantio/cli` installed 0.3.24. Pin `@vantio/cli@0.3.27` today.

### `@vantio/agent-sdk` 0.2.4

npm release. The registry `time.modified` value checked on 2026-10-21 was `2026-08-23T01:07:57.890Z`. License MIT. Node.js `>=18.0.0`. The source version matches 0.2.4. This package does not write `~/.vantio/runs`. Node records come from `vantio run` in `@vantio/cli`.

### `@vantio/optics-mcp` 0.1.2

npm release. The registry `time.modified` value checked on 2026-10-21 was `2026-08-23T01:07:59.870Z`. License MIT. Node.js `>=18.3.0`. The source version matches 0.1.2. It reads local run logs.

### `vantio-agent-sdk` 3.1.1

PyPI release. License MIT. Python `>=3.10`.

The package changelog in this tree records 3.1.1 as a publication of the 3.1.0 behavior line, with no SDK behavior change of its own. The 3.1.1 wheel was read on 2026-10-21:

- `vantio.__version__` is `3.1.1`.
- `vantio/_telemetry.py` matches this tree. The ping stays off unless `VANTIO_TELEMETRY=1`. `VANTIO_TELEMETRY_DISABLED=1` and `DO_NOT_TRACK=1` keep it off.
- `vantio/_outcome.py`, `vantio/_process_wrap.py`, and `vantio/sdk.py` match this tree.
- A run log written by the wheel sets `vantio_run_log` to `"1"`, `schema_version` to `2`, `schema_status` to `unstable-pre-1.0`, and `workflow` to `sight_loop`.
- `vantio/_http_observe.py` does not match this tree. This tree is 3.1.2 and that file is larger.

`vantio-agent-sdk==3.0.14` is still on PyPI. It is not the latest release. Pin `==3.1.2` for the current one.

## In this tree, not on a registry

As of 2026-11-19 the two versions below are also on the registries. The notes under them describe this tree.

### Unreleased: status words and the key line say only what was checked (VAN-641, source only)

Not released. Merging does not publish.

- The line `vantio run` prints when a Node `http`, `https`, `http2`, `net` or WebSocket call starts now says `Optics status: Observed`. It said `Successful` before any response existed, including for calls that got HTTP 500.
- `vantio discover --json` takes `application_status` from the recorded HTTP statuses: `APPLICATION_ERROR` for 400–599, `PARTIAL` when the calls differ. It said `SUCCESS` for any host with a call.
- With `VANTIO_API_KEY` set, the CLI and the Python SDK print `VANTIO_API_KEY is set in this environment.` and nothing more.

### Unreleased: reports never read complete when Optics could not see the whole run (VAN-611, source only)

- Completeness is `unknown`, with the reason, when the program was ended by a signal, the record's origin is unknown, or `/proc` sampling was the only source. Every report format and the MCP `optics_prove` add a Program exit row; `prove --json` adds `exit_code` and `exit_signal`.
- `vantio run --json` adds `scope` (for example `/proc sampling only`) and `completeness_reason`. `optics_status` is `SUCCESS` only for a complete record and `PARTIAL` otherwise, including a program ended by a signal (`completeness_reason` names it). `OPTICS_ERROR` now means only Optics' own failure (no run record written); before, a signal set it.
- `vantio discover`, `vantio search` and MCP `optics_discover_local` leave `vantio demo` runs out unless `--include-demo` (`include_demo`) is given, and count unknown-origin runs apart (`demo_runs_skipped`, `unknown_origin_runs`).
- `vantio coverage` lists each process ID once per run.
- Run record schema v3 minor 1 documents `origin`, `scope`, `truncated`, `calls_limit`, `calls_dropped`, `calls_deferred` and `journal_lines_dropped`.
- Optics output has no prices. Phantom Engine wording is "in development (Roadmap)"; observation reports are not called proofs.
- The Node and Python hooks write `final_flush: true` in the final record they finished writing at exit. A program ended by `SIGTERM` (or another signal that is not `SIGKILL`) after that write reads `complete`, with the signal shown; without `final_flush`, or after `SIGKILL`, completeness stays `unknown`.
- Under `vantio run`, calls made only in a child process reach the run record (VAN-709): Node `spawn`, `exec`, `fork` and worker threads, and Python `subprocess`, `multiprocessing` and `os.fork` children write a part file that `vantio run` merges into the final record. A child that had not finished writing reads `partial` (`child_processes_unfinished`), never `complete`. The record also writes the `/proc` sample interval (`sampler_interval_ms`, default 20, `VANTIO_PROC_SAMPLE_INTERVAL_MS`). Above 20 ms with a native child process, or with a hook that did not confirm it loaded, it reads `partial` ("sampling interval <n>ms").
- One run file that cannot be read or is not valid JSON (for example cut short by a crash) no longer stops `prove --list`, `prove`, `tail`, `search`, `discover`, `coverage`, `destinations` or `export`. Each skips it with one stderr line, counts it in `skipped_records` with `--json` (`prove --json` and `tail --json` for the most recent run too), reads the other runs, and exits 2 (exit 0 when nothing was skipped); a cut-short line in `mcp-observations.jsonl` is skipped the same way, and the MCP server counts the file in `skipped_records` too. A run named with `--run` (or in `diff`) that cannot be read is still exit 1 (VAN-404) A run record skipped for not matching its schema (VAN-593) now also prints its line with `--json` and sets exit 2.

### Path masking (VAN-592, source only)

Not in a published release. `packages/vantio-cli` and `packages/vantio-agent-sdk-py` mask secret-looking path segments before a run record or `live.jsonl` is written: known key prefixes and JSON Web Tokens become `{secret}`, emails become `{email}`, and long random IDs become `{id}`. Hosts lose `user:password@`. MCP server and tool names pass the same rules. On by default. `VANTIO_UNMASK=1` turns it off for local debugging and prints one warning on stderr. Paths are masked by pattern and masking may miss some secrets. Records written before this change are masked again when the CLI, the optics MCP server or an export reads them, and a stored path that cannot be handled safely (oversized, binary or not a path) is omitted. The request that is sent is not changed. Rules and limits: `docs/products/optics/PRIVACY-AND-SECURITY.md`, "Path masking".
### Unreleased: Optics observes only (VAN-583)

Not released. Merging does not publish.

- `vantio run --mcp-enforce` was removed. Passing it exits 2 with a short note. `VANTIO_MCP_INJECTION=block`, `VANTIO_MCP_RUG_PULL=block` and `VANTIO_MCP_MODE=enforce` act like `log` / `observe`, with one stderr note. Every MCP frame is forwarded unchanged.
- The MCP observation label `WOULD_BLOCK` is now `WOULD_FLAG`. Readers treat an older record that says `WOULD_BLOCK` as `WOULD_FLAG`.
- The operator file (`VANTIO_MCP_POLICY`) keeps only its `approved` pins, which feed rug-pull findings. Allow/deny rules in it (`default`, `tools`, `class_defaults`, `argument_rules`, `server_requests`) are ignored, with one stderr note. Rule-based control is Phantom Engine (Roadmap).
- The unused `blocked_hosts` list and the byte-based cost estimate were removed. The run summary and `vantio prove` show the cost as unknown.
- An MCP server with no entry in the operator file gets the same injection and naming scan as a listed one (VAN-599). It was recorded as `server_unlisted` and not scanned. Its records now carry `"server_unlisted": true`; findings only, no frame changes. Rug-pull findings still need `approved` pins.
### `@vantio/cli` 0.4.0 candidate (unreleased): BREAKING `--json` output, `vantio.optics.cli.v1`

Not on npm. For the next minor release. VAN-588, approved by Zach on 2026-12-09 (VAN-599 item 14): one breaking change, with no period that prints both key sets.

**BREAKING.** Every `--json` document the CLI prints now follows one versioned contract, `vantio.optics.cli.v1`:

- Every document starts with `"schema": "vantio.optics.cli.v1"`, then `schema_status` (still `unstable-pre-1.0`) and `command`. A later key change bumps the version.
- Every key is snake_case.
- `host` is the destination host of a call in every command. `system_hostname` is the machine. An MCP tool row names the tool in `tool` and has `host` null.
- Status fields use the tokens `vantio status --json` lists in `vocabulary`. A recorded call's `optics_status` is `SUCCESS` everywhere, export included.
- With `--json`, stdout carries only the JSON document. `vantio run --json` sends the program's own stdout to stderr. With `export --jsonl=-` or `--syslog=-`, the one-line status goes to stderr.
- Export lines, syslog bodies and the webhook body move to `vantio.optics.export.v2`.

Run files on disk (`~/.vantio/runs/*.json`, `live.jsonl`, `seen-destinations.json`) are **not** changed. They keep `hostname` and their own keys. The run-record schema is VAN-593. OTLP attributes are not changed.

| Command | Old key | New key |
| --- | --- | --- |
| every `--json` document | (none) | `schema`: `vantio.optics.cli.v1` |
| `run`, `demo`, `discover`, `prove`, `prove` summary, `search`, `tail`, `status` (all nested objects) | `opticsStatus` | `optics_status` |
| `run`, `demo`, `discover`, `prove`, `prove` summary, `search`, `tail` | `applicationStatus` | `application_status` |
| `demo`, and `calls[]` in `prove`, `search`, `tail` | `httpStatus` | `http_status` |
| `calls[]` in `prove`, `search`, `tail` | `hostname` | `host` |
| `coverage`: `connections[]`, `systems[].connections[]`, `systems[].under_authority[]`, `systems[].outside_authority[]` | `destination` | `host` (a connection row) |
| `coverage` and `destinations`, an MCP tool row (`kind` `mcp_tool`) | `destination` (the tool label) | `tool`, with `host` null |
| `coverage`: `system`, `systems[]` | `hostname` | `system_hostname` |
| `coverage`: `systems[]` | `host_source` | `system_hostname_source` |
| `coverage` | `schema`: `vantio.optics.coverage.v1` | `schema`: `vantio.optics.cli.v1` |
| `destinations`: `alerts[]` | `destination` | `host` |
| `destinations`: `alerts[]` | `schema`: `vantio.optics.new_destination.v1` | removed (the document's `schema` covers it) |
| `destinations` | `schema`: `vantio.optics.new_destination.v1` | `schema`: `vantio.optics.cli.v1` |
| `export --json` | `schema`: `vantio.optics.export.v1` | `schema`: `vantio.optics.cli.v1`, plus `event_schema`: `vantio.optics.export.v2` |
| export lines, syslog body, webhook `events[]` | `destination` | `host`, or `tool` with `host` null for an MCP tool. Every line has both keys |
| export lines, syslog body, webhook `events[]` | `optics_status`: `OBSERVED` | `optics_status`: `SUCCESS` |
| export lines, syslog body, webhook body | `schema`: `vantio.optics.export.v1` | `schema`: `vantio.optics.export.v2` |

Unchanged: `coverage`'s `allowlist` echo keeps the allowlist file's keys (`destinations`, `mcp_tools`). `discover` `hosts[].host` and `diff` `hosts_changed[].host` already used `host`.

Output streams:

| Command | Before | After |
| --- | --- | --- |
| `vantio run --json <program>` | The program's stdout and the JSON shared stdout | stdout is the JSON only. The program's stdout goes to stderr |
| `vantio export --jsonl=-` / `--syslog=-` | `Exported N event(s) …` printed on stdout after the events | That line goes to stderr |
### `@vantio/cli` 0.4.0 candidate (unreleased)

Not on npm. VAN-588:

- `prove --run`, `tail --run`, `search --run` and `diff` exit **1** with one stderr line when a named run matches no run log. They used to print a stdout message and exit 0. No run at all (`tail`, `prove --list` on an empty folder) still exits 0. `tail --run=<id> --follow` still waits.
- `prove --list --json` prints JSON: `command`, `list`, `count`, and `runs[]` with `trace_id`, `total_calls`, `total_bytes`, `started_at`, `generated_at` and `run_state`. It used to ignore `--json`. Other `--json` shapes are unchanged.
- `vantio run --help` and `-h` print the run help. Every command, including `logout`, answers `--help` and `-h`. `logout --help` deletes nothing.
- An unknown command or flag gets a "Did you mean" hint when a known name is one or two edits away.
- `vantio export --jsonl=- | head` ends with exit 0 and no stack trace when the reader closes.
- `NO_COLOR` with any non-empty value, or a stdout or stderr that is not a terminal, turns off ANSI colour in `vantio run` output.

### `@vantio/cli` 0.3.26

`packages/vantio-cli/package.json`. Not the npm release.

### `vantio-agent-sdk` 3.1.2

`packages/vantio-agent-sdk-py`. Not the PyPI release. The package changelog says a recorded call can append a live event and flag a first connection to a destination that is not on the allowlist. That heading does not upload a wheel or sdist.

### Unreleased: run record schema v3 (VAN-593)

Source only. Not in a published npm or PyPI release.

- Run records follow one JSON Schema (draft 2020-12): `packages/vantio-cli/schemas/run-record.v3.json`, shipped in `@vantio/cli`, with the same file in `@vantio/optics-mcp` and in the `vantio-agent-sdk` package (`vantio/schemas/`). The Node interceptor, the Python SDK, `vantio demo`, and the record `vantio run` finishes write `schema_version` `3`. No existing key is renamed.
- `prove`, `diff`, `tail`, `search`, `discover`, `coverage`, `destinations`, `export` and the optics-mcp server check each record. A record that does not match schema v3, or has a newer `schema_version`, is skipped with one stderr line, or counted as `skipped_records` with `--json`. A record with no `schema_version`, or a version below 3, is read as before. See [docs/run-record-schema.md](docs/run-record-schema.md).

### Editor extension 0.1.0

`extensions/vantio-optics`. Commands call the `vantio` binary. Not published as an npm package.
