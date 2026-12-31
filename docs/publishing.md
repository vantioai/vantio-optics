# Publishing Optics

This repository does not publish when a pull request merges. A real publish runs only from a matching tag: `cli-v*`, `agent-sdk-v*`, `optics-mcp-v*`, or `py-agent-sdk-v*`. `workflow_dispatch` is dry-run only. Do not dispatch a real publish, and do not create a tag, from this pull request.

The click path for the trusted publishers, tag protection, and the four GitHub environments is `docs/publishing-trusted-publishers.md`.

npm and PyPI use GitHub OIDC trusted publishing only. There is no `NPM_TOKEN`, no `NODE_AUTH_TOKEN` secret, and no long-lived npm or PyPI token.

## Publishing source after the open-core archive

`vantioai/vantio-open-core` is a private archive at `0ec6bf815d2f17ada6534d35c3446203886abca1`. It is no longer a publishing source. Live npm and PyPI metadata for the versions already published still names that repository; those records cannot be edited. The next versions in this tree are unpublished.

Do not publish `@vantio/cli` 0.3.27 or `vantio-agent-sdk` 3.1.2 from this repository. npm and PyPI reject a second upload of a version that already exists. The next CLI release is 0.5.0. The next Python SDK release is 3.2.0, which skips 3.1.3 because open-core holds a different sealed 3.1.3.

| Package | Registry | Latest | Tree now (proposed, not published) | Tag |
| --- | --- | --- | --- | --- |
| `@vantio/cli` | npm | 0.3.27 | 0.5.0 | `cli-v0.5.0` |
| `@vantio/agent-sdk` | npm | 0.2.4 | 0.4.0 | `agent-sdk-v0.4.0` |
| `@vantio/optics-mcp` | npm | 0.1.2 | 0.3.0 | `optics-mcp-v0.3.0` |
| `vantio-agent-sdk` | PyPI | 3.1.2 | 3.2.0 | `py-agent-sdk-v3.2.0` |

## What a tag run does

`.github/workflows/publish.yml` runs `lint-and-test-js` and `test-python` first. Those jobs match `ci.yml`. Then only the job for that tag runs:

- `publish-cli` uses environment `npm-cli` and publishes only `@vantio/cli`.
- `publish-agent-sdk` uses environment `npm-agent-sdk` and publishes only `@vantio/agent-sdk`.
- `publish-optics-mcp` uses environment `npm-optics-mcp` and publishes only `@vantio/optics-mcp`. `publish-mcp-registry` then waits until that npm version exists and publishes `io.github.vantioai/vantio-optics`. `server.json` must match `package.json`.
- `publish-pypi` uses environment `pypi` and uploads only `vantio-agent-sdk`.

Each job checks that the tag equals its prefix plus the manifest version, and that the tagged commit is on `origin/main`. Dry-run jobs do not request an OIDC token. The PyPI tag run records the CI-built sdist sha256 as the release hash.

## Dry-run

A `workflow_dispatch` with `dry_run` true packs and checks. It does not upload, and the MCP dry-run skips the npm wait. A dispatch with `dry_run` false fails.

Do not dispatch this workflow from this pull request.
