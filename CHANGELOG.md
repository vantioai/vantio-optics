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

## Current registry releases

### `@vantio/cli` 0.3.24

npm release. The registry `time.modified` value checked on 2026-10-21 was `2026-09-26T04:49:18.489Z`. License MIT. Node.js `>=18.3.0`.

The tarball metadata has registry signatures and no provenance attestation. This repository does not keep a separate changelog file beside the CLI. Do not treat the 0.3.26 source in `packages/vantio-cli` as the npm package. `npm install -g @vantio/cli` installs 0.3.24.

### `@vantio/agent-sdk` 0.2.4

npm release. The registry `time.modified` value checked on 2026-10-21 was `2026-08-23T01:07:57.890Z`. License MIT. Node.js `>=18.0.0`. The source version matches 0.2.4. This package does not write `~/.vantio/runs`. Node records come from `vantio run` in `@vantio/cli`.

### `@vantio/optics-mcp` 0.1.2

npm release. The registry `time.modified` value checked on 2026-10-21 was `2026-08-23T01:07:59.870Z`. License MIT. Node.js `>=18.3.0`. The source version matches 0.1.2. It reads local run logs and does not enforce.

### `vantio-agent-sdk` 3.1.1

PyPI release. License MIT. Python `>=3.10`.

The package changelog in this tree records 3.1.1 as a publication of the 3.1.0 behavior line, with no SDK behavior change of its own. The 3.1.1 wheel was read on 2026-10-21:

- `vantio.__version__` is `3.1.1`.
- `vantio/_telemetry.py` matches this tree. The ping stays off unless `VANTIO_TELEMETRY=1`. `VANTIO_TELEMETRY_DISABLED=1` and `DO_NOT_TRACK=1` keep it off.
- `vantio/_outcome.py`, `vantio/_process_wrap.py`, and `vantio/sdk.py` match this tree.
- A run log written by the wheel sets `vantio_run_log` to `"1"`, `schema_version` to `2`, `schema_status` to `unstable-pre-1.0`, and `workflow` to `sight_loop`.
- `vantio/_http_observe.py` does not match this tree. This tree is 3.1.2 and that file is larger.

`vantio-agent-sdk==3.0.14` is still on PyPI. It is not the latest release. Pin `==3.1.1` for the current one.

## In this tree, not on a registry

As of 2026-11-19 the two versions below are also on the registries. The notes under them describe this tree.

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

### `@vantio/cli` 0.3.26

`packages/vantio-cli/package.json`. Not the npm release.

### `vantio-agent-sdk` 3.1.2

`packages/vantio-agent-sdk-py`. Not the PyPI release. The package changelog says a recorded call can append a live event and flag a first connection to a destination that is not on the allowlist. That heading does not upload a wheel or sdist.

### Editor extension 0.1.0

`extensions/vantio-optics`. Commands call the `vantio` binary. Not published as an npm package.
