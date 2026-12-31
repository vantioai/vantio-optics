// publish.yml runs the CI test jobs first, publishes with GitHub OIDC and
// named environments, accepts only setup-node's placeholder token, and skips
// a version already published. Order: npm, then the MCP Registry, then PyPI.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const CI = read(".github/workflows/ci.yml");
const PUBLISH = read(".github/workflows/publish.yml");

/** The text of one top-level job, from the line after `  <key>:` to the next job. */
export function jobBlock(yml, key) {
  const lines = yml.split("\n");
  const start = lines.indexOf(`  ${key}:`);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:$/.test(lines[end])) end += 1;
  return lines.slice(start + 1, end).join("\n").replace(/\n+$/, "").replace(/(?:\n {2}#[^\n]*)+$/, "");
}

/** What the token guard step does with a NODE_AUTH_TOKEN value: 0 accept, 1 refuse. */
function guardExit(value) {
  const m = /( {10}case "\$\{NODE_AUTH_TOKEN:-\}" in\n[\s\S]*? {10}esac)\n/.exec(PUBLISH);
  assert.ok(m, "publish.yml has the NODE_AUTH_TOKEN case");
  const script = m[1].replace(/^ {10}/gm, "");
  try {
    execFileSync("bash", ["-c", script], { env: value === undefined ? {} : { NODE_AUTH_TOKEN: value }, stdio: "ignore" });
    return 0;
  } catch (error) {
    return error.status;
  }
}

test("the test jobs in publish.yml are the ci.yml jobs, step for step", () => {
  for (const key of ["lint-and-test-js", "test-python"]) {
    const ci = jobBlock(CI, key);
    assert.ok(ci, `ci.yml has ${key}`);
    assert.equal(jobBlock(PUBLISH, key), ci, `${key} differs from ci.yml`);
  }
});

test("publish jobs are enabled, use OIDC environments, and run npm then MCP then PyPI", () => {
  assert.equal(jobBlock(PUBLISH, "publishing-disabled"), null);
  assert.doesNotMatch(PUBLISH, /^ {4}if: false$/m);
  const npm = jobBlock(PUBLISH, "publish-npm");
  const mcp = jobBlock(PUBLISH, "publish-mcp-registry");
  const pypi = jobBlock(PUBLISH, "publish-pypi");
  assert.match(npm, /^ {4}needs: \[lint-and-test-js, test-python\]$/m);
  assert.match(mcp, /^ {4}needs: \[lint-and-test-js, test-python, publish-npm\]$/m);
  assert.match(pypi, /^ {4}needs: \[lint-and-test-js, test-python, publish-mcp-registry\]$/m);
  assert.match(npm, /^ {4}environment: npm-publish$/m);
  assert.match(mcp, /^ {4}environment: mcp-registry-publish$/m);
  assert.match(pypi, /^ {4}environment: pypi$/m);
  for (const block of [npm, mcp, pypi]) {
    assert.match(block, /^ {6}id-token: write$/m);
    assert.doesNotMatch(block, /secrets\.|password:|PYPI_TOKEN/);
    assert.doesNotMatch(block, /NPM_TOKEN:\s*\$\{\{/);
  }
});

test("the token guard accepts no token or setup-node's placeholder, and refuses a real one", () => {
  assert.equal(guardExit(undefined), 0);
  assert.equal(guardExit(""), 0);
  assert.equal(guardExit("XXXXX-XXXXX-XXXXX-XXXXX"), 0);
  assert.equal(guardExit("not-a-placeholder-value"), 1);
  assert.match(PUBLISH, /test -z "\$\{NPM_TOKEN:-\}"/);
});

test("publish-npm requires the publish.yml workflow ref on main, like PyPI and MCP Registry", () => {
  const block = jobBlock(PUBLISH, "publish-npm");
  assert.match(block, /test "\$GITHUB_REPOSITORY" = "vantioai\/vantio-optics"/);
  assert.match(block, /test "\$GITHUB_EVENT_NAME" = "workflow_dispatch"/);
  assert.match(
    block,
    /test "\$GITHUB_WORKFLOW_REF" = "vantioai\/vantio-optics\/\.github\/workflows\/publish\.yml@refs\/heads\/main"/,
  );
});

test("negative: publish-npm without the workflow ref guard fails the check", () => {
  const stripped = PUBLISH.replace(
    /test "\$GITHUB_WORKFLOW_REF" = "vantioai\/vantio-optics\/\.github\/workflows\/publish\.yml@refs\/heads\/main"\n/g,
    "",
  );
  const block = jobBlock(stripped, "publish-npm");
  assert.doesNotMatch(
    block,
    /test "\$GITHUB_WORKFLOW_REF" = "vantioai\/vantio-optics\/\.github\/workflows\/publish\.yml@refs\/heads\/main"/,
  );
});
test("npm publish skips only the exact version npm already has; PyPI skips existing files", () => {
  const block = jobBlock(PUBLISH, "publish-npm");
  assert.match(block, /published=\$\(npm view "\$name@\$version" version --userconfig=\/dev\/null/);
  assert.match(block, /if \[ "\$published" = "\$version" \]; then\n\s+echo "skip: \$name@\$version is already on npm"\n\s+continue/);
  for (const dir of ["packages/vantio-cli", "packages/vantio-agent-sdk", "packages/vantio-optics-mcp"]) {
    assert.ok(block.includes(dir), dir);
  }
  assert.match(jobBlock(PUBLISH, "publish-pypi"), /^ {10}skip-existing: true$/m);
});

test("negative: a changed CI step, a missing need, a restored if: false, or a stored token is caught", () => {
  const changed = PUBLISH.replace("run: pnpm --filter @vantio/cli run test", "run: pnpm --filter @vantio/cli run test -- --test-skip-pattern=.");
  assert.notEqual(jobBlock(changed, "lint-and-test-js"), jobBlock(CI, "lint-and-test-js"));
  const noNeed = PUBLISH.replace("needs: [lint-and-test-js, test-python]", "needs: [lint-and-test-js]");
  assert.doesNotMatch(jobBlock(noNeed, "publish-npm"), /needs: \[lint-and-test-js, test-python\]/);
  const disabled = PUBLISH.replace("  publish-npm:\n", "  publish-npm:\n    if: false\n");
  assert.match(disabled, /^ {4}if: false$/m);
  const token = PUBLISH.replace("environment: npm-publish", "environment: npm-publish\n    env:\n      NPM_TOKEN: ${{ secrets.NPM_TOKEN }}");
  assert.match(token, /secrets\.NPM_TOKEN/);
  assert.equal(jobBlock("jobs:\n  a:\n    x: 1\n", "missing"), null);
});

// VAN-730: the MCP Registry publish for io.github.vantioai/vantio-optics.
const MCP_JOB = "publish-mcp-registry";

/** Top-level job keys of a workflow, in order. */
function jobKeys(yml) {
  const lines = yml.split("\n");
  const start = lines.indexOf("jobs:");
  return lines.slice(start + 1).map((l) => /^ {2}([A-Za-z0-9_-]+):$/.exec(l)?.[1]).filter(Boolean);
}

/** Run the job's server.json check step in `dir`; returns the exit status. */
function serverCheckExit(block, dir) {
  const m = / {10}node <<'NODE'\n([\s\S]*?)\n {10}NODE\n/.exec(block);
  assert.ok(m, "the MCP job has the server.json check");
  const script = m[1].replace(/^ {10}/gm, "");
  try {
    execFileSync(process.execPath, ["-e", script], { cwd: dir, stdio: "ignore" });
    return 0;
  } catch (error) {
    return error.status;
  }
}

test("every job that uploads is enabled and names its environment", () => {
  const uploads = jobKeys(PUBLISH).filter((k) => !["lint-and-test-js", "test-python"].includes(k));
  assert.deepEqual(uploads, ["publish-npm", MCP_JOB, "publish-pypi"]);
  for (const key of uploads) {
    const block = jobBlock(PUBLISH, key);
    assert.doesNotMatch(block, /^ {4}if: false$/m, `${key} is enabled`);
    assert.match(block, /^ {4}environment: /m, `${key} names an environment`);
  }
});

test("the MCP Registry job runs after publish-npm, in its environment, with GitHub OIDC only", () => {
  const block = jobBlock(PUBLISH, MCP_JOB);
  assert.ok(block, `publish.yml has ${MCP_JOB}`);
  assert.match(block, /^ {4}needs: \[lint-and-test-js, test-python, publish-npm\]$/m);
  assert.match(block, /^ {4}runs-on: ubuntu-latest$/m);
  assert.match(block, /^ {4}environment: mcp-registry-publish$/m);
  assert.match(block, /^ {4}permissions:\n {6}contents: read\n {6}id-token: write$/m);
  assert.match(block, /^ {8}working-directory: packages\/vantio-optics-mcp$/m);
  assert.match(block, /^ {8}run: '"\$RUNNER_TEMP\/mcp-publisher" login github-oidc'$/m);
  assert.match(block, /^ {10}"\$RUNNER_TEMP\/mcp-publisher" publish --skip-existing$/m);
  assert.match(block, /^ {8}run: '"\$RUNNER_TEMP\/mcp-publisher" validate'$/m);
  assert.match(block, /test "\$GITHUB_REPOSITORY" = "vantioai\/vantio-optics"/);
  assert.match(block, /test "\$GITHUB_WORKFLOW_REF" = "vantioai\/vantio-optics\/\.github\/workflows\/publish\.yml@refs\/heads\/main"/);
  assert.match(block, /test "\$GITHUB_EVENT_NAME" = "workflow_dispatch"/);
  assert.match(block, /persist-credentials: false/);
  // No secret or token: the registry login is OIDC.
  assert.doesNotMatch(block, /secrets\.|--token|GITHUB_TOKEN|NPM_TOKEN|NODE_AUTH_TOKEN/);
  // The steps run in this order.
  const order = ["Require the MCP Registry OIDC identity", "Check server.json against package.json", "Download and verify mcp-publisher",
    "Validate server.json", "Wait for the npm version", "Authenticate to the MCP Registry (GitHub OIDC)", "Publish to the MCP Registry"];
  const at = order.map((name) => block.indexOf(`- name: ${name}\n`));
  assert.ok(at.every((i) => i >= 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});

test("mcp-publisher is a pinned release, verified with cosign against the registry's release workflow", () => {
  const block = jobBlock(PUBLISH, MCP_JOB);
  assert.match(block, /^ {6}MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+$/m);
  assert.doesNotMatch(block, /releases\/latest/);
  assert.match(block, /uses: sigstore\/cosign-installer@[0-9a-f]{40} # v/);
  assert.match(block, /base_url="https:\/\/github\.com\/modelcontextprotocol\/registry\/releases\/download\/\$\{MCP_PUBLISHER_VERSION\}"/);
  assert.match(block, /--certificate-identity "https:\/\/github\.com\/modelcontextprotocol\/registry\/\.github\/workflows\/release\.yml@refs\/tags\/\$\{MCP_PUBLISHER_VERSION\}"/);
  assert.match(block, /--certificate-oidc-issuer "https:\/\/token\.actions\.githubusercontent\.com"/);
  // verify-blob comes before the archive is unpacked.
  assert.ok(block.indexOf("cosign verify-blob") < block.indexOf('tar xzf "$archive" mcp-publisher'));
  for (const uses of block.match(/uses: \S+/g)) assert.match(uses, /@[0-9a-f]{40}$/, uses);
});

test("the server.json check passes on this tree and fails on a mismatch", () => {
  const block = jobBlock(PUBLISH, MCP_JOB);
  const pkgDir = join(ROOT, "packages/vantio-optics-mcp");
  assert.equal(serverCheckExit(block, pkgDir), 0);
  const tmp = mkdtempSync(join(tmpdir(), "van730-"));
  try {
    const server = JSON.parse(readFileSync(join(pkgDir, "server.json"), "utf8"));
    const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
    const write = (s, p) => {
      writeFileSync(join(tmp, "server.json"), JSON.stringify(s));
      writeFileSync(join(tmp, "package.json"), JSON.stringify(p));
      return serverCheckExit(block, tmp);
    };
    assert.equal(write(server, pkg), 0);
    assert.equal(write({ ...server, version: "0.1.2" }, pkg), 1);
    assert.equal(write({ ...server, packages: [{ ...server.packages[0], version: "0.1.2" }] }, pkg), 1);
    assert.equal(write(server, { ...pkg, mcpName: undefined }), 1);
    assert.equal(write(server, { ...pkg, name: "@vantio/other" }), 1);
    assert.equal(write({ ...server, packages: [...server.packages, server.packages[0]] }, pkg), 1);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("publish.yml serializes runs, defaults to dry-run, checks tag versions, and pins npm", () => {
  assert.match(PUBLISH, /^concurrency:\n {2}group: publish-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false$/m);
  assert.match(PUBLISH, /dry_run:\n(?: {8}.+\n)* {8}default: true/);
  assert.match(PUBLISH, /npm install -g npm@11\.21\.3/);
  assert.doesNotMatch(PUBLISH, /npm install -g npm@11\n/);
  assert.match(PUBLISH, /GITHUB_REF/);
  assert.match(PUBLISH, /package\.json/);
  assert.match(PUBLISH, /pyproject\.toml/);
  assert.match(PUBLISH, /inputs\.dry_run/);
});

test("negative: a missing concurrency group, a dry-run default of false, or npm@11 is caught", () => {
  assert.doesNotMatch("on:\n  workflow_dispatch:\n", /cancel-in-progress: false/);
  assert.doesNotMatch("default: false", /default: true/);
  assert.match("npm install -g npm@11\n", /npm install -g npm@11\n/);
});

test("negative: a disabled MCP job, a missing publish-npm need, a token or an unpinned publisher is caught", () => {
  const block = jobBlock(PUBLISH, MCP_JOB);
  const disabled = `    if: false\n${block}`;
  assert.match(disabled, /^ {4}if: false$/m);
  const early = block.replace("needs: [lint-and-test-js, test-python, publish-npm]", "needs: [lint-and-test-js, test-python]");
  assert.doesNotMatch(early, /^ {4}needs: \[lint-and-test-js, test-python, publish-npm\]$/m);
  const token = block.replace("login github-oidc", "login github --token ${{ secrets.MCP_GITHUB_TOKEN }}");
  assert.match(token, /secrets\.|--token/);
  const latest = block.replace("releases/download/${MCP_PUBLISHER_VERSION}", "releases/latest/download");
  assert.match(latest, /releases\/latest/);
  const noSkip = block.replace("publish --skip-existing", "publish");
  assert.doesNotMatch(noSkip, /^ {10}"\$RUNNER_TEMP\/mcp-publisher" publish --skip-existing$/m);
  assert.deepEqual(jobKeys("jobs:\n  a:\n    x: 1\n  b:\n    y: 2\n"), ["a", "b"]);
});
