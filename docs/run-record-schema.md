# Run record schema

Status: Roadmap. This is in source (VAN-593). It is not in a published `@vantio/cli`, `@vantio/optics-mcp` or `vantio-agent-sdk` release.

Optics writes one JSON file per run in `~/.vantio/runs/<trace>.json` (or `$VANTIO_HOME/runs`). The file is metadata only. It never holds prompts, completions, bodies or header values.

## The schema file

`packages/vantio-cli/schemas/run-record.v3.json`, JSON Schema draft 2020-12. The same bytes ship in three places, and a test fails if they differ:

| Package | Path in the package |
| --- | --- |
| `@vantio/cli` | `schemas/run-record.v3.json` |
| `@vantio/optics-mcp` | `schemas/run-record.v3.json` |
| `vantio-agent-sdk` (Python) | `vantio/schemas/run-record.v3.json` |

Writers that produce it: the Node interceptor (`vantio run node ...`), the Python SDK (`vantio run python ...` and `shield()`), `vantio demo`, and the record `vantio run` finishes for a program it saw only from `/proc`.

## Versioning rule

`schema_version` is the major version, a whole number.

- Adding an optional field is a minor change. `schema_version` stays the same. The schema file's `x-vantio-schema-minor` goes up.
- Removing, renaming or retyping a field, or making an optional field required, is a major change. `schema_version` goes up and the file gets a new name (`run-record.v4.json`).

Unknown fields are allowed at every level, so a reader of 3.0 reads a record written under 3.1.

Records already on disk carry `schema_version` 2 (or none), and their fields differ between Node and Python and between releases. To keep reading them, the frozen schema starts at 3 rather than reusing 2.

## How readers treat a record

`prove`, `diff`, `tail`, `search`, `discover`, `coverage`, `destinations`, `export` and the optics-mcp server check each file in the runs folder. `vantio status` counts only the records that are read and prints nothing for the rest.

| Record | Result |
| --- | --- |
| No `vantio_run_log` `"1"` | Not a run record. Skipped silently, as before. |
| No `schema_version`, or 0 to 2 | Legacy. Read as before, with the same tolerance for missing fields. |
| `schema_version` 3 and matches the schema | Read. |
| `schema_version` 3 and does not match | Skipped. |
| `schema_version` is not a whole number | Skipped. |
| `schema_version` above 3 | Skipped. The reader is older than the writer. |

A skipped record never stops a listing. It prints one line on stderr, for example:

```
vantio discover: skipped /home/me/.vantio/runs/0xabc.json: does not match run-record schema v3: $.summary: missing
vantio prove: skipped /home/me/.vantio/runs/0xdef.json: schema_version 4 is newer than this reader (3); update @vantio/cli
```

With `--json`, the line still goes to stderr, stdout stays the JSON document, and the output has `skipped_records`, the number skipped. A file that cannot be read or is not valid JSON is skipped and counted the same way (`could not read the file (...)`). A command that skipped any file exits 2 (VAN-404). `optics_list_runs` in the MCP server returns `skipped_records` too, and the server writes the stderr line (stdout carries the protocol).

When one record is asked for by id (`prove --run`, `tail --run`, `search --run`, `diff`) and it is skipped, the command prints the one line and exits 1. Without an id, `prove` and `tail` use the newest record that is read. `prove --from <file>` renders a file that is not a run record as before.

The check needs no package. Each reader carries a small validator for the keywords the schema uses (`type`, `const`, `required`, `properties`, `additionalProperties`, `items`, `minimum`, `minLength`, `$ref`). `format` is an annotation and is not checked.

## Required fields

Required only where both the Node and the Python writer always write the field.

| Level | Required | Nullable |
| --- | --- | --- |
| Record | `vantio_run_log`, `schema_version`, `plane`, `data_note`, `trace_id`, `program`, `system_hostname`, `started_at`, `generated_at`, `duration_ms`, `cli_version`, `calls`, `summary`, `residual` | `duration_ms` (start time unknown), `cli_version` (Python outside `vantio run`) |
| `calls[]` | `hostname`, `provider`, `action`, `mediation`, `ts` | `hostname` (no known host; listed, not counted), `provider`, `mediation`, `ts` |
| `summary` | `total_calls`, `total_bytes`, `calls_without_host`, `hosts` | `total_bytes` (a counted call has no size) |
| `residual` | `note` | |

Optional call fields with a type: `method`, `path`, `scheme`, `request_bytes`, `bytes`, `status`, `ok`, `content_type`, `duration_ms`, `error`, `error_class` (all nullable), `redactions`, and from `vantio run` `port`, `pid`, `ppid`, `program`. Python's `bytes` and `request_bytes` are null when the size is unknown.

`run_state` (`"running"`) and `update_interval_ms` appear only while the program runs.

## Minor 1: what the record is (VAN-590, VAN-584, VAN-600)

Minor 1 added these fields. They are optional in the schema, so a 3.0 record still matches. The Node and Python writers, `vantio demo` and `vantio run` write them.

| Field | Meaning |
| --- | --- |
| `origin` | `real` (an Optics hook or `vantio run` wrote it) or `demo` (`vantio demo` wrote it). Missing or any other value reads as unknown origin: never counted as real traffic, completeness unknown. |
| `scope` | `runtimes`, `hooks`, `proc_sampling`: which hooks attached, and whether `vantio run` sampled `/proc` sockets. |
| `truncated` | `true` when `calls` lists fewer calls than the summary counts. Missing reads as completeness unknown. |
| `calls_limit`, `calls_dropped` | With `truncated: true`: the most calls listed, and the calls counted but not listed. |
| `calls_deferred` | First sightings that waited for a busy seen lock. 0 when none. |
| `journal_lines_dropped` | `live.jsonl` lines not written (full queue, lock busy at exit, write error). 0 when none. |
| `child_processes_unfinished` | `vantio run`, final record: child processes or worker threads whose calls may not all be in `calls`. Above 0 reads partial. |
| `sampler_interval_ms`, `sampling_gap` | `vantio run`, final record: the `/proc` sample interval, and why a slower interval may have missed a socket (`native_child`, `hook_not_confirmed`). A `sampling_gap` reads partial. |
| `final_flush` | `true` in a final record the Node or Python hook finished writing at exit. A running record never has it. A program ended by a signal other than `SIGKILL` reads complete only when it is `true`. |

## Minor 2: W3C ids for OTLP export (VAN-594)

`x-vantio-schema-minor` is 2. These fields are optional, so a 3.0 or 3.1 record still matches. The Node and Python writers and `vantio run` (for calls seen only from `/proc`) write them.

| Field | Meaning |
| --- | --- |
| `otel` | `trace_id`, `span_id`, `parent_span_id`: the run's W3C trace and root span. A valid `TRACEPARENT` in the run's environment gives the trace id and the parent span id; an invalid one is ignored and the trace id is random. |
| call `span_id` | The call's W3C span id, a child of the run's root span. |
| call `otel_parent` | Node only: `trace_id` and `span_id` of a valid `traceparent` header on the call. Only the ids are kept. |

A record without `otel` is exported with ids derived from `trace_id`, as before.

## Fields only one runtime writes

These stay optional. The schema names each one, so a test fails if a writer adds a field the schema does not list.

| Runtime | Fields |
| --- | --- |
| Node | `pid`, `ppid`, `node_version`, `platform`, `arch`, `free_mode`; call `content_type`, `redactions`; summary `providers`, `errors`, `by_host`, `by_provider`, `redacted`, `blocked` (always 0), `est_spend_usd` |
| Python | `runtime`, `mediation`, `schema_status`, `workflow`, `status_labels`; call and summary outcome labels (`opticsStatus`, `applicationStatus`, `applicationLabel`, `nextAction` and others), call `failure_kind`, `failure_response`, `bytes_observed`; when present, `run_id` and call `remote_addresses` |
| `vantio run` | `processes`, `socket_observation`, `exit_code`, `exit_signal`; `pid`, `ppid`, `platform` when the runtime did not set them |

Readers use: `trace_id`, `started_at`, `generated_at`, `duration_ms`, `cli_version`, `program`, `system_hostname`, `pid`, `ppid`, `node_version`, `platform`, `arch`, `runtime`, `run_state`, `update_interval_ms`, `processes`, `exit_code`, `exit_signal`, `schema_version`, `summary.total_calls`, `summary.total_bytes`, `summary.calls_without_host`, `summary.hosts`, `summary.providers`, `summary.errors`, `summary.by_host`, and per call `hostname`, `provider`, `method`, `path`, `action`, `status`, `ok`, `bytes`, `bytes_observed`, `duration_ms`, `ts`, `error`, `error_class`, `mediation`, `redactions`, `pid`, `ppid`, `program`. The MCP server also reads `machine`, which no writer sets; it shows `—`.

## Not in this version

The Node and Python field names stay as they are. Whether the record moves to one JSON shape with one naming style is an open question (VAN-588). That change would be a major version.
