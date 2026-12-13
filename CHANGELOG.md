# Changelog

This file starts at the versions the public registries served on 2026-10-21. It does not restate earlier releases. A heading under "Current registry releases" is a package that was already on npm or PyPI. A heading under "In this tree, not on a registry" is source in this repository and is not a release.

Merging a pull request does not publish.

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

### `vantio export --otlp` and `--otlp-grpc` payload change (VAN-594)

`packages/vantio-cli`. Not released. A collector that reads the earlier payload will see these changes:

- Each run now also sends one root span (kind internal). Call spans (kind client) carry `parentSpanId`. Span counts per run go up by one.
- Runs recorded by this tree have random W3C trace and span ids, so `traceId` is no longer a digest of the Optics trace id for them. A valid `TRACEPARENT`, or a valid `traceparent` header on the call, is reused. Older records keep the digest ids. `otel_trace_id` in `--jsonl`, `--syslog`, and `--webhook` events follows the same rule.
- `url.path` is masked: id-like segments, and the segment after `projects`, become `{id}`.
- `gen_ai.provider.name` uses the OpenTelemetry well-known value (for example `gcp.gemini`, `aws.bedrock`, `azure.ai.openai`, `x_ai`) and is not sent for `unknown`, `other`, or `local`. `vantio.provider` keeps the Optics label.
- `http.request.method` is `_OTHER` for a method that is not an HTTP method (`REQUEST`, `CURL`, `WS`), with `http.request.method_original`.
- MCP tool spans send `mcp.method.name`, `gen_ai.tool.name`, and `gen_ai.operation.name` instead of `http.request.method` and `server.address`. The tool name is also `vantio.destination`.
- Span names follow the conventions for calls they recognize, for example `chat`, `generate_content gemini-2.0-flash`, or `tools/call read_file`.
- New attributes: `server.port`, `gen_ai.operation.name`, `gen_ai.request.model` (only when the URL path names the model), `error.type`. The scope has a version, `schemaUrl` `https://opentelemetry.io/schemas/1.45.0`, and `vantio.semconv.*` attributes. The GenAI and MCP conventions are in Development status upstream.
- The new-destination log record points at the span of the call it is about.
- gRPC export now encodes `parentSpanId`, the scope version and attributes, `schemaUrl`, and boolean attributes such as `vantio.no_host`.
- The root span carries `vantio.verified` `false` and `vantio.verification` `unsigned`, like every exported call span and log record (VAN-598).
- The Python writer (`packages/vantio-agent-sdk-py`) writes `otel` and a call `span_id` by the Node rule: a valid `TRACEPARENT` is reused, an invalid one is ignored. It does not read a call's `traceparent` header.
- `vantio run` gives a call seen only from `/proc` a `span_id` under the run's `otel`, and writes `otel` when no runtime hook did.
- Run record schema v3 minor 2 lists `otel`, call `span_id` and call `otel_parent` (optional).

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
