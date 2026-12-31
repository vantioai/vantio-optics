# Founder runbook: trusted publishers and GitHub environments

Audience: Zach. This is the click path for the first publish from `vantioai/vantio-optics`.

Do these steps only after:

1. GitHub Actions billing is restored and CI is green on `main`.
2. Draft PR #141 is reviewed.
3. Draft PR #142 is reviewed and merged to `main`. The workflow refuses any ref other than `refs/heads/main`.

Do not dispatch `.github/workflows/publish.yml` from a pull request. Do not create a tag as part of this setup. Do not paste tokens into GitHub secrets. npm, PyPI, and the MCP Registry jobs use GitHub OIDC only.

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

Publish order after a later dispatch: npm, then MCP Registry, then PyPI.

---

## 1. Create the three GitHub environments

Do this once per environment name: `npm-publish`, `mcp-registry-publish`, `pypi`.

1. Open https://github.com/vantioai/vantio-optics
2. Click **Settings**. If Settings is hidden, open the repository **⋯** menu, then **Settings**.
3. In the left sidebar, under **Security**, click **Environments**. Direct URL: https://github.com/vantioai/vantio-optics/settings/environments
4. Click **New environment**.
5. In **Name**, type the environment name exactly:
   - first environment: `npm-publish`
   - second environment: `mcp-registry-publish`
   - third environment: `pypi`
6. Click **Configure environment**.
7. Optional, recommended: under **Deployment protection rules**, check **Required reviewers**. Add yourself. Leave **Prevent self-review** unchecked unless a second reviewer will approve every dispatch.
8. Leave **Wait timer** unchecked. Wait minutes: none.
9. Set **Allow administrators to bypass configured protection rules** to none. Leave it unchecked.
10. Under **Deployment branches and tags**, choose **Selected branches and tags**.
11. Click **Add deployment branch or tag rule**.
12. **Ref type**: `Branch`. **Name pattern**: `main`. Click **Add rule**.
13. Do **not** add environment secrets. Do **not** add environment variables. These jobs use OIDC, not stored tokens.
14. Repeat steps 4–13 for the other two environment names.

After this, the Environments page lists:

- `npm-publish`
- `mcp-registry-publish`
- `pypi`

---

## 2. Point npm trusted publishing at this repository

Do this once per package. npm trusted publisher records cannot be edited. Delete the old record, then add a new one.

Packages and settings URLs:

| Package | Settings URL |
| --- | --- |
| `@vantio/cli` | https://www.npmjs.com/package/@vantio/cli/access |
| `@vantio/agent-sdk` | https://www.npmjs.com/package/@vantio/agent-sdk/access |
| `@vantio/optics-mcp` | https://www.npmjs.com/package/@vantio/optics-mcp/access |

If those URLs 404, open the package page, then **Settings**.

For each package:

1. Sign in at https://www.npmjs.com as a maintainer of the `@vantio` scope.
2. Open the package **Settings** / **Access** page from the table above.
3. Find **Trusted Publisher** (npm also labels this **Trusted publishing**).
4. If a GitHub Actions publisher already names:
   - Organization or user: `vantioai`
   - Repository: `vantio-open-core`
   then delete that connection. If none exists, skip the delete.
5. Click **GitHub Actions** under **Select your publisher**.
6. Fill every field:
   - **Organization or user**: `vantioai`
   - **Repository**: `vantio-optics`
   - **Workflow filename**: `publish.yml`
   - **Environment name**: `npm-publish`
   - **Allowed actions**: allow direct **npm publish**. Leave **npm stage publish** allowed if the form requires at least one action. Do **not** rely on `npm stage publish` for this workflow: `publish.yml` calls `npm publish`.
7. Click **Set up** / **Add trusted publisher** (the button label on the form).
8. Confirm the saved record shows:
   - Provider: GitHub Actions
   - Organization: `vantioai`
   - Repository: `vantio-optics`
   - Workflow: `publish.yml`
   - Environment: `npm-publish`

A new trusted publisher expires if the first successful publish does not happen within 2 days. Create these records only when you are ready to dispatch.

Optional after a successful publish: on the same package Settings page, open **Publishing access**, choose **Require two-factor authentication and disallow tokens**, then **Update Package Settings**. Trusted publishers keep working.

Repeat for all three packages. The environment name is `npm-publish` for every npm package. It is not `mcp-registry-publish`.

---

## 3. Point PyPI trusted publishing at this repository

1. Sign in at https://pypi.org as a maintainer of `vantio-agent-sdk`.
2. Open https://pypi.org/manage/project/vantio-agent-sdk/settings/publishing/
   Alternate path: https://pypi.org/manage/projects/ → **vantio-agent-sdk** → **Manage** → **Publishing**.
3. Under **Add a new publisher**, choose **GitHub**.
4. Fill every field:
   - **Owner**: `vantioai`
   - **Repository name**: `vantio-optics`
   - **Workflow name**: `publish.yml`
   - **Environment name**: `pypi`
5. Click **Add**.
6. Confirm the publisher list shows GitHub Actions, `vantioai/vantio-optics`, workflow `publish.yml`, environment `pypi`.

Leave any existing publisher that names `vantioai/vantio-open-core` and workflow `pypi-publish.yml` in place until a publish from `vantio-optics` succeeds. Then remove that open-core publisher so the archive cannot upload.

Do not create a PyPI API token. The workflow uses `pypa/gh-action-pypi-publish` with OIDC.

The next PyPI version from this tree is `3.2.0`. Do not republish `3.1.2`.

---

## 4. MCP Registry

There is no separate MCP Registry publisher form and no token to create.

The `publish-mcp-registry` job:

- uses environment `mcp-registry-publish`
- logs in with `mcp-publisher login github-oidc`
- runs only after `publish-npm` has published `@vantio/optics-mcp`

You already created the `mcp-registry-publish` environment in section 1. No further registry click is required for OIDC.

---

## 5. What not to do

- Do not add `NPM_TOKEN`, `NODE_AUTH_TOKEN`, `PYPI_TOKEN`, or an MCP token to repository secrets or environment secrets.
- Do not dispatch `publish.yml` until billing is restored, CI is green, this runbook is done, and you intend to publish `@vantio/cli@0.5.0`, `@vantio/agent-sdk@0.4.0`, `@vantio/optics-mcp@0.3.0`, and `vantio-agent-sdk==3.2.0`.
- Do not dispatch from a branch other than `main`. The workflow checks `GITHUB_WORKFLOW_REF` = `vantioai/vantio-optics/.github/workflows/publish.yml@refs/heads/main`.
- Do not use a self-hosted runner. npm trusted publishing requires a GitHub-hosted runner. The workflow uses `ubuntu-latest`.

---

## 6. First dispatch, later, after you decide to publish

This runbook does not dispatch. When you do:

1. Open https://github.com/vantioai/vantio-optics/actions/workflows/publish.yml
2. Click **Run workflow**.
3. **Use workflow from**: Branch `main`.
4. Leave **dry_run** checked for the first dispatch. The default is true, so the jobs pack and check and do not upload.
5. Click **Run workflow**.
6. If environments have required reviewers, approve `npm-publish`, then `mcp-registry-publish`, then `pypi` as each job waits.
7. When you intend to upload, dispatch again and uncheck **dry_run**.

A version already on the registry is skipped. A re-dispatch after a partial failure publishes only the rest.

---

## 7. After a publish

Check npm provenance and PyPI attestations. These commands read the registry. They do not publish.

```bash
npm view @vantio/cli@0.5.0 dist.attestations
npm view @vantio/agent-sdk@0.4.0 dist.attestations
npm view @vantio/optics-mcp@0.3.0 dist.attestations
npm audit signatures
```

`npm view` should show attestations for each published version. `npm audit signatures` checks registry signatures for the installed packages.

For PyPI attestations, open the published files and confirm each file shows a provenance attestation from the `pypi` environment:

- https://pypi.org/project/vantio-agent-sdk/3.2.0/#files
- https://pypi.org/integrity/vantio-agent-sdk/3.2.0/vantio_agent_sdk-3.2.0-py3-none-any.whl/provenance
- https://pypi.org/integrity/vantio-agent-sdk/3.2.0/vantio_agent_sdk-3.2.0.tar.gz/provenance
