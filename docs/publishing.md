# Publishing Optics

This repository does not publish when a pull request merges. `.github/workflows/publish.yml` is `workflow_dispatch` only, and its publish jobs (npm, PyPI and the MCP Registry) are disabled with `if: false`. Do not dispatch that workflow.

## Freeze while open-core publishes

Until the npm and PyPI trusted publishers point at this repository, `vantioai/vantio-open-core` is the publishing source. It publishes `@vantio/cli` 0.3.27 and `vantio-agent-sdk` 3.1.2 from sealed bytes. The `package.json` and `pyproject.toml` links here name this repository, so a pack from this tree does not match those sealed bytes. Do not publish those versions from here.

During the freeze, package code in `packages/` and `extensions/vantio-optics` should stay byte-identical to open-core `main` when both trees change. Make a code change in both repositories in the same change window when you touch shared package sources.

The freeze ends when the first release after 0.3.27 and 3.1.2 is cut from this repository, the trusted publishers are switched as described below, and the package directories are removed from open-core.

Registry check on 2026-11-19:

| Package | Registry | Latest | Tree on 2026-11-19 | Tree now (VAN-729, proposed, not published) |
| --- | --- | --- | --- | --- |
| `@vantio/cli` | npm | 0.3.27 | 0.3.27 | 0.4.0 |
| `@vantio/agent-sdk` | npm | 0.2.4 | 0.2.4 | 0.3.0 |
| `@vantio/optics-mcp` | npm | 0.1.2 | 0.1.2 | 0.2.0 |
| `vantio-agent-sdk` | PyPI | 3.1.2 | 3.1.2 | 3.2.0 |

npm and PyPI reject a second upload of a version that already exists. A later publish from this tree is a new version, not a copy of 0.3.24 or 3.1.1.

## What the registries show today

`@vantio/cli@0.3.27` has registry signatures and no provenance attestation (`dist.attestations` is absent). `vantio-open-core`'s `.github/workflows/npm-publish.yml` does not call `npm publish` and does not set `id-token: write`. That file is not evidence that npm trusted publishing released any CLI version. 0.3.27 was published by `scripts/release/promote_npm.mjs --publish` in open-core after release gate run 44457365638.

PyPI trusted publishing for `vantio-agent-sdk` is wired in `vantio-open-core` at `.github/workflows/pypi-publish.yml`. That workflow requires all of the following before it will upload:

- `GITHUB_REPOSITORY` is `vantioai/vantio-open-core`
- `GITHUB_WORKFLOW_REF` is `vantioai/vantio-open-core/.github/workflows/pypi-publish.yml@refs/heads/main`
- GitHub environment name `pypi`
- `id-token: write`
- `pypa/gh-action-pypi-publish`

That workflow is pinned to a sealed 3.1.3 artifact (custody tag `custody-py-3.1.3`). PyPI's latest on 2026-11-19 was 3.1.2. This repository does not contain that seal, those digests, or that custody tag.

## Switch npm trusted publishing to this repository

Do this once per package: `@vantio/cli`, `@vantio/agent-sdk`, and `@vantio/optics-mcp`. npm trusted publisher connections cannot be edited. Delete the old connection and create a new one. Docs: https://docs.npmjs.com/trusted-publishers

1. Merge a commit that contains `.github/workflows/publish.yml` on the default branch of `vantioai/vantio-optics`. The file must exist before the first publish. Leave `if: false` in place until the publisher records below exist and you intend to release a new version.
2. On npmjs.com open the package, then Settings, then Trusted Publisher.
3. If a GitHub Actions publisher names organization `vantioai` and repository `vantio-open-core`, delete that connection. If none exists, skip the delete.
4. Add a GitHub Actions publisher:
   - Organization or user: `vantioai`
   - Repository: `vantio-optics`
   - Workflow filename: `publish.yml` (filename only, with the `.yml` extension)
   - Environment name: `npm-publish` (must match the workflow `environment:` name)
   - Allowed actions: allow direct `npm publish`. The `publish-npm` job calls `npm publish`, not `npm stage publish`.
5. Create a GitHub Environment named `npm-publish` on `vantioai/vantio-optics`. Put required reviewers on it if you want a person to approve the dispatch. npm does not create that environment for you.
6. Use a GitHub-hosted runner (`ubuntu-latest`). npm trusted publishing does not accept self-hosted runners. Do not copy the open-core `VANTIO_ENROLLED_RUNNER` selector into this job.
7. The publish job needs `permissions: id-token: write` and `contents: read`. Do not set `NPM_TOKEN` or `NODE_AUTH_TOKEN` on the publish step.
8. Node.js must be `>=22.14.0` and the npm CLI must be `>=11.5.1`. Provenance is attached automatically for a public package published from a public repository. Do not set `provenance` to false.
9. Each package's `repository.url` must be `git+https://github.com/vantioai/vantio-optics.git`. That value is already set in this tree. Publish from the package directory so the monorepo `directory` field stays accurate.
10. A new trusted publisher must complete a successful publish within 2 days or the configuration expires. After it works, revoke leftover automation tokens you no longer need (npm package settings, Publishing access, "Require two-factor authentication and disallow tokens" is the token lockdown; trusted publishers keep working).
11. Only then delete the `publishing-disabled` job, remove `publishing-disabled` from `needs`, and remove `if: false` from `publish-npm`. Keep `lint-and-test-js` and `test-python` in `needs`. Dispatch for a version that is not already on npm. The publish step skips, and logs, a package whose exact version is already on npm, so a re-dispatch after a partial failure publishes only the rest. `@vantio/cli` 0.3.27 is already on npm, so the next CLI release must be a new version. `@vantio/agent-sdk` 0.2.4 and `@vantio/optics-mcp` 0.1.2 are already on npm, so publishing them again fails until their versions change. Do not dispatch from this pull request.

`workflow_dispatch` validation uses the workflow file that was triggered. The `publish-npm`, `publish-pypi`, and `publish-mcp-registry` jobs each require `GITHUB_WORKFLOW_REF` to be `vantioai/vantio-optics/.github/workflows/publish.yml@refs/heads/main`, the same guard as the PyPI and MCP Registry jobs today. Keep the publish command in `publish.yml` itself. Do not hide `npm publish` behind a reusable workflow with a different filename.

## Switch PyPI trusted publishing to this repository

Project: `vantio-agent-sdk`. Docs: https://docs.pypi.org/trusted-publishers/

1. On GitHub, create an Environment named `pypi` on `vantioai/vantio-optics`.
2. On https://pypi.org/manage/project/vantio-agent-sdk/settings/publishing/ add a GitHub Actions publisher:
   - Owner: `vantioai`
   - Repository name: `vantio-optics`
   - Workflow name: `publish.yml`
   - Environment name: `pypi`
3. The workflow job must set `permissions: id-token: write`, `environment: pypi`, and use `pypa/gh-action-pypi-publish` with no password and no token. The disabled job in `publish.yml` is that shape.
4. After a publish from this repository succeeds, remove the publisher that names `vantioai/vantio-open-core` and workflow `pypi-publish.yml`. Until you remove it, open-core can still match its own workflow.
5. Do not republish 3.1.1. The next PyPI upload from this tree is a new version. The tree's current version is 3.2.0, proposed in VAN-729. The version number skips 3.1.3, because open-core holds a different sealed 3.1.3. Confirm that version is the one you mean before you delete `publishing-disabled`, remove it from `needs`, and remove `if: false` from `publish-pypi`. The upload sets `skip-existing: true`, so a file already on PyPI is skipped on a re-dispatch.
6. Do not dispatch the workflow from this pull request. Do not create a tag as part of turning the publisher around.

## Publish the MCP Registry entry from this repository

Server name: `io.github.vantioai/vantio-optics`, described by `packages/vantio-optics-mcp/server.json` (schema `2025-12-11`). Today `vantioai/vantio-open-core` publishes it from `.github/workflows/mcp-registry-publish.yml`, and the registry shows 0.1.2. The VAN-729 open-core change removes that option, so after it merges only this repository can update the entry (VAN-730). Docs: https://modelcontextprotocol.io/registry/github-actions

The `publish-mcp-registry` job in `publish.yml` logs in with GitHub OIDC (`mcp-publisher login github-oidc`). There is no token or secret to create. The registry accepts the `io.github.vantioai/` namespace from a workflow in a `vantioai` repository.

Steps for Zach:

1. On GitHub, create an Environment named `mcp-registry-publish` on `vantioai/vantio-optics` (Settings, then Environments, then New environment). The name must match the job's `environment:`. Put required reviewers on it if a person should approve the registry step. Add no secrets to it.
2. Leave `publish-mcp-registry` disabled until `publish-npm` is enabled and has published `@vantio/optics-mcp` at the `server.json` version. The job `needs` `publish-npm`, so it runs only after that job succeeds. Its own wait step also checks that the exact version is on npm, and the registry rejects a version whose npm `package.json` has no matching `mcpName`.
3. In the same reviewed change that enables `publish-npm`, remove `if: false` from `publish-mcp-registry` and remove `publishing-disabled` from its `needs`. Keep `lint-and-test-js`, `test-python` and `publish-npm` in `needs`.
4. Dispatch `publish.yml` once. The job checks that `server.json` matches `package.json` (name, `mcpName`, version, identifier), downloads `mcp-publisher` at the pinned `MCP_PUBLISHER_VERSION` and verifies it with cosign, runs `mcp-publisher validate`, waits for the npm version, logs in with OIDC, and runs `mcp-publisher publish --skip-existing`. A version the registry already holds with the same `server.json` is skipped, so a re-dispatch after a partial failure succeeds. The same version with a different `server.json` fails; change the version instead.
5. After the publish, check https://registry.modelcontextprotocol.io/v0/servers?search=io.github.vantioai/vantio-optics shows the new version. Then the open-core option can go (VAN-729).

Bump `version` and `packages[0].version` in `server.json` with `packages/vantio-optics-mcp/package.json`. `packages/vantio-optics-mcp/test/server_json_registry.test.js` fails if they differ, if `server.json` does not match the registry schema, or if it has a key the registry would drop.

## What stays disabled until those steps are done

`.github/workflows/publish.yml` has these parts:

- A `publishing-disabled` job that fails if someone dispatches the workflow.
- `lint-and-test-js` and `test-python`: the `ci.yml` jobs, step for step, on the dispatched commit. `test/publish-workflow.test.js` fails if they differ from `ci.yml`.
- `publish-npm` and `publish-pypi` jobs with `if: false`, so they do not run, do not request an OIDC token, and do not upload. Both need `publishing-disabled` and both test jobs.
- `publish-mcp-registry` with `if: false`. It needs `publishing-disabled`, both test jobs and `publish-npm`, uses the `mcp-registry-publish` environment, and logs in with GitHub OIDC.

The npm job's token check accepts an unset or empty `NODE_AUTH_TOKEN`, or the placeholder `XXXXX-XXXXX-XXXXX-XXXXX` that `actions/setup-node` exports when `registry-url` is set and no token is given. Any other value fails the job, so npm publishes through OIDC only.

Enabling publishing means, in order: trusted publishers point at `vantioai/vantio-optics` and `publish.yml`, the GitHub environments `npm-publish`, `pypi` and `mcp-registry-publish` exist, the version is new, then a reviewed change deletes `publishing-disabled`, removes it from `needs`, and removes `if: false`. This pull request does not do that.
