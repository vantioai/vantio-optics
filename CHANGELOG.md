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

### Unreleased: Optics observes only (VAN-583)

Not released. Merging does not publish.

- `vantio run --mcp-enforce` was removed. Passing it exits 2 with a short note. `VANTIO_MCP_INJECTION=block`, `VANTIO_MCP_RUG_PULL=block` and `VANTIO_MCP_MODE=enforce` act like `log` / `observe`, with one stderr note. Every MCP frame is forwarded unchanged.
- The MCP observation label `WOULD_BLOCK` is now `WOULD_FLAG`. Readers treat an older record that says `WOULD_BLOCK` as `WOULD_FLAG`.
- The operator file (`VANTIO_MCP_POLICY`) keeps only its `approved` pins, which feed rug-pull findings. Allow/deny rules in it (`default`, `tools`, `class_defaults`, `argument_rules`, `server_requests`) are ignored, with one stderr note. Rule-based control is Phantom Engine (Roadmap).
- The unused `blocked_hosts` list and the byte-based cost estimate were removed. The run summary and `vantio prove` show the cost as unknown.
- An MCP server with no entry in the operator file gets the same injection and naming scan as a listed one (VAN-599). It was recorded as `server_unlisted` and not scanned. Its records now carry `"server_unlisted": true`; findings only, no frame changes. Rug-pull findings still need `approved` pins.

### `@vantio/cli` 0.3.26

`packages/vantio-cli/package.json`. Not the npm release.

### `vantio-agent-sdk` 3.1.2

`packages/vantio-agent-sdk-py`. Not the PyPI release. The package changelog says a recorded call can append a live event and flag a first connection to a destination that is not on the allowlist. That heading does not upload a wheel or sdist.

### Editor extension 0.1.0

`extensions/vantio-optics`. Commands call the `vantio` binary. Not published as an npm package.
