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

### `@vantio/cli` 0.3.26

`packages/vantio-cli/package.json`. Not the npm release.

### `vantio-agent-sdk` 3.1.2

`packages/vantio-agent-sdk-py`. Not the PyPI release. The package changelog says a recorded call can append a live event and flag a first connection to a destination that is not on the allowlist. That heading does not upload a wheel or sdist.

### `@vantio/optics-mcp` 0.1.3 (release candidate, not published)

`packages/vantio-optics-mcp`. Security patch. Not on npm. Publishing waits for an owner's go.

- `zod` moves from `^3.25.0` to `^4.6.6`. A fresh install of 0.1.2 resolves zod 3.25.76, which `npm audit` reports as GHSA-mrhx-c7xc-m3w5 (zod before 4.6.6, high).
- `@modelcontextprotocol/sdk` moves from `^1.29.0` to `^1.32.0`. The 0.1.2 range allows SDK versions with GHSA-22jm-h49p-29qw, GHSA-46jr-4wx8-v453, GHSA-rvq5-wwqv-78pq, GHSA-f897-62hf-6gxq, GHSA-6prh-2h8m-c8cw and GHSA-6qxp-vccf-f47h (all before 1.32.0).
- Node.js `>=20` (was `>=18.3.0`).
- The MCP `initialize` reply reports the package version. 0.1.2 reported `0.1.0`.
- The `optics_upgrade_path` text, two tool notes, the package description and the repository links differ from 0.1.2. These came from earlier changes in this tree, not from this patch.
- `.github/workflows/publish.yml` passes `--provenance` to `npm publish`. That job stays disabled.

### Editor extension 0.1.0

`extensions/vantio-optics`. Commands call the `vantio` binary. Not published as an npm package.
