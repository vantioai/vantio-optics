# Founder runbook: trusted publishers and GitHub environments

Audience: Zach. This is the click path for the first publish from `vantioai/vantio-optics`.

Do these steps only after:

1. GitHub Actions billing is restored and CI is green on `main`.
2. Draft PR #141 is reviewed.
3. Draft PR #142 is reviewed and merged to `main`.

Do not dispatch `.github/workflows/publish.yml` from a pull request. Do not create a tag as part of this setup. Do not paste tokens into GitHub secrets, repository secrets, or environment secrets. npm and PyPI publishing use GitHub OIDC trusted publishing only. There is no `NPM_TOKEN`, no `NODE_AUTH_TOKEN` secret, and no long-lived npm or PyPI token.

Filled values used everywhere:

| Field | Value |
| --- | --- |
| GitHub organization | `vantioai` |
| GitHub repository | `vantio-optics` |
| Workflow filename | `publish.yml` |
| Default branch | `main` |
| npm packages | `@vantio/cli`, `@vantio/agent-sdk`, `@vantio/optics-mcp` |
| PyPI project | `vantio-agent-sdk` |
| MCP server | `io.github.vantioai/vantio-optics` |

Release order is four tag runs:

1. `cli-v` plus the `@vantio/cli` version, environment `npm-cli`
2. `agent-sdk-v` plus the `@vantio/agent-sdk` version, environment `npm-agent-sdk`
3. `optics-mcp-v` plus the `@vantio/optics-mcp` version, environment `npm-optics-mcp`. That tag publishes `@vantio/optics-mcp` to npm, waits until that version is on npm, then publishes `io.github.vantioai/vantio-optics` to the MCP Registry.
4. `py-agent-sdk-v` plus the `vantio-agent-sdk` version, environment `pypi`

A `workflow_dispatch` is dry-run only. A real publish runs only from a matching tag.

---

## 1. Protect the release tags

Only release maintainers may create these tags. Do this in the repository rules. This runbook does not change repository settings.

1. Open https://github.com/vantioai/vantio-optics/settings/rules
2. Click **New ruleset**, then **New tag ruleset**.
3. Name: `release-tags`.
4. Enforcement: **Active**.
5. Under **Target tags**, add:
   - `cli-v*`
   - `agent-sdk-v*`
   - `optics-mcp-v*`
   - `py-agent-sdk-v*`
6. Restrict tag creation, update, and deletion to release maintainers.
7. Save the ruleset.

---

## 2. Create one GitHub environment per package

Do this once per environment name: `npm-cli`, `npm-agent-sdk`, `npm-optics-mcp`, `pypi`.

| Environment | Tag pattern |
| --- | --- |
| `npm-cli` | `cli-v*` |
| `npm-agent-sdk` | `agent-sdk-v*` |
| `npm-optics-mcp` | `optics-mcp-v*` |
| `pypi` | `py-agent-sdk-v*` |

1. Open https://github.com/vantioai/vantio-optics
2. Click **Settings**. If Settings is hidden, open the repository **⋯** menu, then **Settings**.
3. In the left sidebar, under **Security**, click **Environments**. Direct URL: https://github.com/vantioai/vantio-optics/settings/environments
4. Click **New environment**.
5. In **Name**, type the environment name from the table.
6. Click **Configure environment**.
7. Optional, recommended: under **Deployment protection rules**, check **Required reviewers**. Add yourself. Leave **Prevent self-review** unchecked unless a second reviewer will approve every release.
8. Leave **Wait timer** unchecked. Wait minutes: none.
9. Set **Allow administrators to bypass configured protection rules** to none. Leave it unchecked.
10. Under **Deployment branches and tags**, choose **Selected branches and tags**.
11. Click **Add deployment branch or tag rule**.
12. **Ref type**: `Tag`. **Name pattern**: the tag pattern from the table. Click **Add rule**.
13. Do **not** add a branch rule for `main`. A real publish runs only from the matching tag.
14. Do **not** add environment secrets. Do **not** add environment variables. These jobs use OIDC, not stored tokens.
15. Repeat steps 4–14 for the other environment names.

---

## 3. Point npm trusted publishing at this repository

Do this once per package. npm trusted publisher records cannot be edited. Delete the old record, then add a new one.

Zach's npm security key is used only for this one-time trusted-publisher setup in the npm web UI. It is not stored in the repository, a workflow, an environment, or this runbook.

| Package | Environment | Settings URL |
| --- | --- | --- |
| `@vantio/cli` | `npm-cli` | https://www.npmjs.com/package/@vantio/cli/access |
| `@vantio/agent-sdk` | `npm-agent-sdk` | https://www.npmjs.com/package/@vantio/agent-sdk/access |
| `@vantio/optics-mcp` | `npm-optics-mcp` | https://www.npmjs.com/package/@vantio/optics-mcp/access |

If those URLs 404, open the package page, then **Settings**.

For each package:

1. Sign in at https://www.npmjs.com as a maintainer of the `@vantio` scope. Use the npm security key only if npm asks for it during this setup.
2. Open the package **Settings** / **Access** page from the table above.
3. Find **Trusted Publisher** (npm also labels this **Trusted publishing**).
4. If a GitHub Actions publisher already names organization `vantioai` and repository `vantio-open-core`, delete that connection. If none exists, skip the delete.
5. Click **GitHub Actions** under **Select your publisher**.
6. Fill every field:
   - **Organization or user**: `vantioai`
   - **Repository**: `vantio-optics`
   - **Workflow filename**: `publish.yml`
   - **Environment name**: the environment for that package from the table
   - **Allowed actions**: allow direct **npm publish**. Leave **npm stage publish** allowed if the form requires at least one action. Do **not** rely on `npm stage publish`: `publish.yml` calls `npm publish`.
7. Click **Set up** / **Add trusted publisher**.
8. Confirm the saved record binds workflow `publish.yml` and that package's environment.

A new trusted publisher expires if the first successful publish does not happen within 2 days. Create these records only when you are ready to tag.

Optional after a successful publish: on the same package Settings page, open **Publishing access**, choose **Require two-factor authentication and disallow tokens**, then **Update Package Settings**. Trusted publishers keep working.

---

## 4. Point PyPI trusted publishing at this repository

1. Sign in at https://pypi.org as a maintainer of `vantio-agent-sdk`.
2. Open https://pypi.org/manage/project/vantio-agent-sdk/settings/publishing/
3. Under **Add a new publisher**, choose **GitHub**.
4. Fill every field:
   - **Owner**: `vantioai`
   - **Repository name**: `vantio-optics`
   - **Workflow name**: `publish.yml`
   - **Environment name**: `pypi`
5. Click **Add**.
6. Confirm the publisher list shows GitHub Actions, `vantioai/vantio-optics`, workflow `publish.yml`, environment `pypi`.

Do not create a PyPI API token. The workflow uses `pypa/gh-action-pypi-publish` with OIDC.

The next PyPI version from this tree is `3.2.0`. Do not republish `3.1.2`. The matching tag is `py-agent-sdk-v3.2.0`.

---

## 5. MCP Registry

There is no separate MCP Registry publisher form and no token to create.

The `publish-mcp-registry` job:

- runs only on an `optics-mcp-v*` tag
- uses environment `npm-optics-mcp`
- waits until `@vantio/optics-mcp` is on npm
- logs in with `mcp-publisher login github-oidc`

The dry-run job skips that npm wait.

---

## 6. What not to do

- Do not add `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `PYPI_TOKEN`, or an MCP token to repository secrets or environment secrets.
- Do not use a long-lived npm or PyPI token for publish.
- Do not dispatch `publish.yml` with **dry_run** unchecked. A real publish runs only from a matching tag.
- Do not use a self-hosted runner. npm trusted publishing requires a GitHub-hosted runner. The workflow uses `ubuntu-latest`.

---

## 7. Dry-run, later, after you decide to check the workflow

This runbook does not dispatch. When you do a dry run:

1. Open https://github.com/vantioai/vantio-optics/actions/workflows/publish.yml
2. Click **Run workflow**.
3. **Use workflow from**: Branch `main`.
4. Leave **dry_run** checked. The default is true.
5. Choose **package**: `all`, or one package.
6. Click **Run workflow**.

A dry run packs and checks. It does not upload. It does not use the publish environments.

---

## 8. Tag runs, later, after you decide to publish

This runbook does not create a tag. When you do, create the four tags in this order, and wait for each run to finish:

1. `cli-v0.5.0`
2. `agent-sdk-v0.4.0`
3. `optics-mcp-v0.3.0` — npm first, then the MCP Registry
4. `py-agent-sdk-v3.2.0`

Each job checks that the tag matches its manifest version. Before any upload, the job fetches `origin/main` and runs `git merge-base --is-ancestor HEAD origin/main`. A tag whose commit is not on `main` fails. A version already on the registry is skipped.

Dry-run jobs do not request `id-token: write`. Only a tag-run publish job, inside its environment, requests that permission.

The PyPI jobs set `SOURCE_DATE_EPOCH` from the tagged commit timestamp (`git log -1 --format=%ct`) and rebuild the sdist. Two clean builds of that commit produce the same sdist sha256. The sha256 printed by the tag-run job is the release hash. Record that CI-built hash. Do not replace it with a hash from a later local rebuild.

---

## 9. After a publish

Check npm provenance and PyPI attestations. These commands read the registry. They do not publish.

```bash
npm view @vantio/cli@0.5.0 dist.attestations
npm view @vantio/agent-sdk@0.4.0 dist.attestations
npm view @vantio/optics-mcp@0.3.0 dist.attestations
npm audit signatures
```

For PyPI attestations:

- https://pypi.org/project/vantio-agent-sdk/3.2.0/#files
- https://pypi.org/integrity/vantio-agent-sdk/3.2.0/vantio_agent_sdk-3.2.0-py3-none-any.whl/provenance
- https://pypi.org/integrity/vantio-agent-sdk/3.2.0/vantio_agent_sdk-3.2.0.tar.gz/provenance
