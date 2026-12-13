# Changelog

## Unreleased

Source changes only. This heading does not change the version in `pyproject.toml`, upload a wheel or sdist, or create a tag.

- Under `vantio run python ...`, the package keeps `~/.vantio/runs/<trace>.json` up to date while the program runs. The record carries `run_state` `running` and `update_interval_ms`. It is rewritten every 5 seconds and when a new destination is seen. `VANTIO_RUN_RECORD_INTERVAL_MS` changes the interval (minimum 1000; `0` or `off` writes only the final record). The final record replaces it and has no `run_state`. Both writes use a temp file and a rename.
- A `urllib.request.Request` subclass that overrides `get_method()` is recorded with the method it returns.
- Recorded paths are masked by pattern (masking may miss some secrets) before the run record or `live.jsonl` is written (VAN-592). Known key prefixes and JSON Web Tokens become `{secret}`, emails `{email}`, and long random IDs `{id}`. Hosts lose `user:password@`. The rules match `@vantio/cli` and share one test case list. `VANTIO_UNMASK=1` turns masking off and prints one warning on stderr. The request that is sent is not changed.
- Run records carry `schema_version` `3` and match `vantio/schemas/run-record.v3.json`, the run record schema shared with the Node CLI (VAN-593). No key is renamed.
- Run records carry W3C ids for `vantio export --otlp` (VAN-594): `otel` with the run's `trace_id`, root `span_id` and `parent_span_id`, and a `span_id` on each call. A valid `TRACEPARENT` in the environment is reused, so the run joins the app's trace; an invalid one is ignored and the trace id is random. Only the ids are kept. A `traceparent` header on a call is not read.
- The package ships a `py.typed` marker in the wheel and the sdist, so mypy and pyright read its annotations.
- `shield` has typing overloads. pyright accepts `async with shield() as ctx`, `@shield` and `@shield(trace_id=...)` on async functions, and keeps the wrapped function's parameters and return type.
- `@shield` on a function that is not async raises `TypeError` when it is applied. Before this, the body ran first and the call then failed with "object ... can't be used in 'await' expression".

## 3.1.3

Source version for the urllib method fix. This heading records the version in `pyproject.toml`. It does not upload a wheel or sdist and it does not create a tag.

- urllib calls record the method urllib sends. An explicit `Request.method` wins; otherwise a call with a body (the `data` argument or the Request's own `data`) is `POST`, and one without is `GET`. Before this, `urlopen(Request(url, data=..., method="POST"))` was recorded as `GET`, and an explicit `PUT`, `DELETE` or `PATCH` Request was recorded as `GET` or `POST`.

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
