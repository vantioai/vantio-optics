# Changelog

## 3.2.0 (proposed, not published)

Proposed in VAN-729 for the first PyPI upload from `vantioai/vantio-optics`. Zach confirms the version on the release-prep pull request. This heading does not upload a wheel or sdist and does not create a tag. Changes are counted from the published 3.1.2. The version number skips 3.1.3: that source version was never on PyPI, and open-core holds a different sealed 3.1.3.

Optics observes and records metadata. It does not stop, change or hold back a call. Phantom Engine is in development (Roadmap).

Breaking or behavior changes to read first:

- Run records carry `schema_version` `3` and match `vantio/schemas/run-record.v3.json`, the schema shared with the Node CLI (VAN-593). No key is renamed. The `vantio` CLI readers skip a record that does not match.
- `@shield` on a function that is not async raises `TypeError` when it is applied. Before this, the body ran first and the call then failed with "object ... can't be used in 'await' expression".
- Under `vantio run python ...`, the process wrap prints the per-call block and the exit Run Summary, as the Node hook does (VAN-589). `shield()` used alone stays silent.

Changes:

- Under `vantio run python ...`, the package keeps `~/.vantio/runs/<trace>.json` up to date while the program runs. The record carries `run_state` `running` and `update_interval_ms`. It is rewritten every 5 seconds and when a new destination is seen. `VANTIO_RUN_RECORD_INTERVAL_MS` changes the interval (minimum 1000; `0` or `off` writes only the final record). The final record replaces it and has no `run_state`. Both writes use a temp file and a rename.
- A `urllib.request.Request` subclass that overrides `get_method()` is recorded with the method it returns.
- Recorded paths are masked by pattern (masking may miss some secrets) before the run record or `live.jsonl` is written (VAN-592). Known key prefixes and JSON Web Tokens become `{secret}`, emails `{email}`, and long random IDs `{id}`. Hosts lose `user:password@`. The rules match `@vantio/cli` and share one test case list. `VANTIO_UNMASK=1` turns masking off and prints one warning on stderr. The request that is sent is not changed.
- The package ships a `py.typed` marker in the wheel and the sdist, so mypy and pyright read its annotations.
- `shield` has typing overloads. pyright accepts `async with shield() as ctx`, `@shield` and `@shield(trace_id=...)` on async functions, and keeps the wrapped function's parameters and return type.
- urllib calls record the method urllib sends. An explicit `Request.method` wins; otherwise a call with a body (the `data` argument or the Request's own `data`) is `POST`, and one without is `GET`. Before this, `urlopen(Request(url, data=..., method="POST"))` was recorded as `GET`, and an explicit `PUT`, `DELETE` or `PATCH` Request was recorded as `GET` or `POST`.
- Python runs record `request_bytes` and `bytes` per call when the size is known (otherwise null), run-level `duration_ms`, `cli_version` from `vantio run`, and `summary.total_bytes` (VAN-589).
- Run records write `origin`, `scope` and `truncated`. A process-wide wrap with no recorded call writes a zero-call record, and a run with no supported call says "No supported calls were recorded." (VAN-600). The final record a hook finished writing at exit carries `final_flush: true` (VAN-611).
- Under `vantio run`, a `subprocess`, `multiprocessing` or `os.fork` child that loaded the hook writes its calls to a part file that `vantio run` merges into the run record (VAN-709).
- A run under `vantio run` that records 0 calls ends with one stderr line that names `VANTIO_EXTRA_LLM_HOSTS` (VAN-581).
- A record keeps at most `VANTIO_RUN_RECORD_MAX_CALLS` calls (default 100000) and records `calls_limit` and `calls_dropped` past it. `live.jsonl` rotates at `VANTIO_LIVE_JOURNAL_MAX_BYTES` (VAN-590).
- The `vantio run python` `sitecustomize` runs the next `sitecustomize` on `sys.path`, so a user's own file still loads (VAN-590).
- A known destination takes no seen lock and does no write on the caller's thread. Journal lines are batched by a background thread, and every append and rotation uses one journal lock (VAN-584).
- A forked child never waits on a lock that was held at `fork()` (VAN-492). A stale `seen.lock` is taken over, and event-stream bodies are recorded as a gap instead of being cloned (VAN-386).
- A streaming httpx body counts as unknown length, and `urlopen` uses the standard library default timeout again (VAN-384).
- A `curl -K` or `wget -i` path is read only when it is a regular file (VAN-394).
- MCP awareness forwards every frame unchanged; findings stay in the record. The byte-based cost estimate was removed (VAN-583).
- `VANTIO_HOME` is trimmed, and a blank value is unset, as in the CLI (VAN-214, VAN-584).
- With `VANTIO_API_KEY` set, the package prints only `VANTIO_API_KEY is set in this environment.` (VAN-641).
- Module docstrings and package metadata name no retired product. The project URLs point at the public `vantioai/vantio-optics` repository, and Phantom Engine and Enterprise are labelled Roadmap.

## 3.1.2

Source version for the live destination record. This heading records the version in `pyproject.toml`. It does not upload a wheel or sdist and it does not create a tag.

A recorded call appends a live event when the call is stored. The first connection from a program to a destination that is not on the allowlist is flagged. The clock is taken from the call timestamp. Prompts and query strings stay out of that event.

## 3.1.1

Publication record for this source version on PyPI, 2026-10-16. This heading does not by itself upload a wheel or sdist.

This record does not change SDK behavior. Enforcement removal and the http.client status fix are separate changes.

## 3.1.0

- HTTP 400–599 is stored with `ok` false for urllib, requests, httpx, aiohttp, and urllib3. urllib HTTP errors are application outcomes and are not labeled `network_error`.
- Recorded calls and the run summary separate `opticsStatus` (Optics status) from `applicationStatus` (machine token). The customer lines are Optics status, observed outcome (`applicationOutcomeLabel`), and provider response. `APPLICATION_ERROR` stays the machine category. `schema_status` on the run log is `unstable-pre-1.0`.
- DNS, connection, TLS, and timeout errors are classified from a bounded exception chain (`__cause__`, `__context__`, exception `.reason`, and exception `args`) for urllib, requests, httpx, aiohttp, and urllib3. A final HTTP status wins over a nested transport error on that same attempt. urllib3's own retry re-enters that attempt and is stored as the final response. The chain limits are an internal safety cap, not a compatibility promise. Unknown hosts use Upstream wording on those transport lines.
- `socket.connect`, `connect_ex`, `create_connection`, and a distinct `SSLSocket.connect` store `duration_ms` measured around the real connect.
- Telemetry stays off unless `VANTIO_TELEMETRY=1`. `VANTIO_TELEMETRY_DISABLED=1` and `DO_NOT_TRACK=1` still override that opt-in.
- Phantom Engine and Enterprise APIs remain separately provisioned. The package-local MIT license is unchanged.
- `vantio.__version__` is 3.1.0.

## 3.0.15

Documentation correction for anonymous telemetry. The payload schema, including the `hosts` field, and send behavior are unchanged.

- Telemetry stays off unless `VANTIO_TELEMETRY=1`. `VANTIO_TELEMETRY_DISABLED=1` and `DO_NOT_TRACK=1` still override that opt-in.
- The automatic once-per-process run ping is sent when `shield()` starts, before HTTP observations are recorded, so `callCount` on that ping is 0 and `hosts` is empty.
- Free Optics still needs no account and no API key. Control-plane variables stay labeled as Phantom Engine / Enterprise.
- `vantio.__version__` matches the package version, 3.0.15.

## 3.0.14

Packaging metadata correction only. No SDK behavior change.

- Corrects public package metadata to reflect the current Optics, Phantom Engine, and Vantio Enterprise product model.
- Removes stale Gate project metadata from the published package (project URL and long description as served by PyPI).
- Does not reintroduce Gate as a current standalone SKU.
- Does not claim external verification or customer validation.

## 3.0.13

Packaging metadata only. PyPI long description and project URLs matched the public ladder then in effect. Continuous Assurance is named as the platform trust loop, not a fifth product. No SDK behavior change.

> **Historical note:** this release originally listed Gate as a separate paid SKU. Gate is the
> internal name for the Enforce function set inside Phantom Engine; it is not a current standalone
> public product.
