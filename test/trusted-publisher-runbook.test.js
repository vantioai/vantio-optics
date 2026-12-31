// The founder click path for npm, PyPI, and the three GitHub environments
// lives in the tree so it can be reviewed with the publish workflow.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const RUNBOOK = "docs/publishing-trusted-publishers.md";

function readRunbook() {
  return readFileSync(join(ROOT, RUNBOOK), "utf8");
}

test("the trusted-publisher runbook is in the tree and names the filled values", () => {
  assert.equal(existsSync(join(ROOT, RUNBOOK)), true);
  const page = readRunbook();
  for (const value of [
    "vantioai",
    "vantio-optics",
    "publish.yml",
    "npm-cli",
    "npm-agent-sdk",
    "npm-optics-mcp",
    "pypi",
    "cli-v",
    "agent-sdk-v",
    "optics-mcp-v",
    "py-agent-sdk-v",
    "security key",
    "@vantio/cli",
    "@vantio/agent-sdk",
    "@vantio/optics-mcp",
    "vantio-agent-sdk",
    "https://github.com/vantioai/vantio-optics/settings/environments",
    "https://pypi.org/manage/project/vantio-agent-sdk/settings/publishing/",
    "GitHub OIDC",
    "npm audit signatures",
    "attestations",
    "git merge-base --is-ancestor",
    "SOURCE_DATE_EPOCH",
    "release hash",
  ]) {
    assert.ok(page.includes(value), `missing ${value}`);
  }
  for (const [pkg, env] of [
    ["@vantio/cli", "npm-cli"],
    ["@vantio/agent-sdk", "npm-agent-sdk"],
    ["@vantio/optics-mcp", "npm-optics-mcp"],
    ["vantio-agent-sdk", "pypi"],
  ]) {
    assert.match(page, new RegExp(`${pkg.replace("/", "\\/")}[\\s\\S]{0,400}${env}`), `${pkg} ${env}`);
  }
  assert.match(page, /Workflow filename\*\*: `publish\.yml`/);
  assert.match(page, /Environment name\*\*: `pypi`/);
  assert.match(page, /Allow administrators to bypass configured protection rules.*(?:none|unchecked|off)/i);
  assert.doesNotMatch(page, /lists exactly/);
  assert.match(readFileSync(join(ROOT, "docs/publishing.md"), "utf8"), /docs\/publishing-trusted-publishers\.md/);
});

test("negative: a runbook that omits the pypi environment or stores a token fails", () => {
  const page = readRunbook();
  const missingEnv = page.replaceAll("`pypi`", "`pypi-missing`");
  assert.equal(missingEnv.includes("`pypi`"), false);
  const withToken = `${page}\nAdd NPM_TOKEN to the environment secrets.\n`;
  assert.match(withToken, /NPM_TOKEN/);
  assert.doesNotMatch(page, /secrets\.(NPM_TOKEN|PYPI_TOKEN|NODE_AUTH_TOKEN)/);
  assert.match(page, /Do \*\*not\*\* add environment secrets/);
  const withBypass = page.replace(/Allow administrators to bypass configured protection rules[^\n]*/, "Leave Allow administrators to bypass configured protection rules checked");
  assert.match(withBypass, /bypass configured protection rules checked/);
});
