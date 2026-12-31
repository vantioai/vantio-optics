// publish.yml runs the CI test jobs first. A real publish runs only from a
// matching per-package tag. workflow_dispatch is dry-run only. npm and PyPI
// use GitHub OIDC trusted publishing.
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

const PUBLISH_JOBS = [
  ["publish-cli", "npm-cli", "cli-v"],
  ["publish-agent-sdk", "npm-agent-sdk", "agent-sdk-v"],
  ["publish-optics-mcp", "npm-optics-mcp", "optics-mcp-v"],
  ["publish-pypi", "pypi", "py-agent-sdk-v"],
];

/** The text of one top-level job, from the line after `  <key>:` to the next job. */
export function jobBlock(yml, key) {
  const lines = yml.split("\n");
  const start = lines.indexOf(`  ${key}:`);
  if (start < 0) return null;
  let end = start + 1;
  while (end < lines.length && !/^ {2}[A-Za-z0-9_-]+:$/.test(lines[end])) end += 1;
  return lines.slice(start + 1, end).join("\n").replace(/\n+$/, "").replace(/(?:\n {2}#[^\n]*)+$/, "");
}

/** Top-level job keys of a workflow, in order. */
function jobKeys(yml) {
  const lines = yml.split("\n");
  const start = lines.indexOf("jobs:");
  return lines.slice(start + 1).map((l) => /^ {2}([A-Za-z0-9_-]+):$/.exec(l)?.[1]).filter(Boolean);
}

test("the test jobs in publish.yml are the ci.yml jobs, step for step", () => {
  for (const key of ["lint-and-test-js", "test-python"]) {
    const ci = jobBlock(CI, key);
    assert.ok(ci, `ci.yml has ${key}`);
    assert.equal(jobBlock(PUBLISH, key), ci, `${key} differs from ci.yml`);
  }
});

test("publish.yml accepts per-package tags and dry-run dispatch only", () => {
  assert.match(PUBLISH, /cli-v\*/);
  assert.match(PUBLISH, /agent-sdk-v\*/);
  assert.match(PUBLISH, /optics-mcp-v\*/);
  assert.match(PUBLISH, /py-agent-sdk-v\*/);
  assert.match(PUBLISH, /dry_run:\n(?: {8}.+\n)* {8}default: true/);
  assert.match(jobBlock(PUBLISH, "refuse-real-dispatch"), /inputs\.dry_run != true/);
  assert.match(jobBlock(PUBLISH, "refuse-real-dispatch"), /exit 1/);
  assert.doesNotMatch(PUBLISH, /GITHUB_WORKFLOW_REF/);
  assert.match(PUBLISH, /^concurrency:\n {2}group: publish-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}\n {2}cancel-in-progress: false$/m);
  assert.match(PUBLISH, /npm install -g npm@11\.21\.3/);
});

test("each real publish job runs only for its own tag, environment, and package", () => {
  for (const [key, env, prefix] of PUBLISH_JOBS) {
    const block = jobBlock(PUBLISH, key);
    assert.ok(block, key);
    assert.match(block, new RegExp(`startsWith\\(github\\.ref, 'refs/tags/${prefix}'\\)`));
    assert.match(block, new RegExp(`^ {4}environment: ${env}$`, "m"));
    assert.match(block, /^ {6}id-token: write$/m);
    assert.match(block, new RegExp(prefix.replace("-v", "-v")));
    assert.doesNotMatch(block, /^ {4}if: false$/m);
  }
  assert.match(jobBlock(PUBLISH, "publish-cli"), /packages\/vantio-cli/);
  assert.doesNotMatch(jobBlock(PUBLISH, "publish-cli"), /packages\/vantio-agent-sdk|packages\/vantio-optics-mcp/);
  assert.match(jobBlock(PUBLISH, "publish-agent-sdk"), /packages\/vantio-agent-sdk/);
  assert.match(jobBlock(PUBLISH, "publish-optics-mcp"), /packages\/vantio-optics-mcp/);
  assert.match(jobBlock(PUBLISH, "publish-pypi"), /py-agent-sdk-v/);
  assert.match(jobBlock(PUBLISH, "publish-pypi"), /^ {10}skip-existing: true$/m);
});

test("publish.yml references no NPM_TOKEN, NODE_AUTH_TOKEN secret, or PyPI token", () => {
  assert.doesNotMatch(PUBLISH, /NPM_TOKEN/);
  assert.doesNotMatch(PUBLISH, /NODE_AUTH_TOKEN/);
  assert.doesNotMatch(PUBLISH, /PYPI_TOKEN|PYPI_API_TOKEN|password:/);
  assert.doesNotMatch(PUBLISH, /secrets\./);
  for (const key of jobKeys(PUBLISH).filter((name) => name.startsWith("publish-"))) {
    assert.match(jobBlock(PUBLISH, key), /^ {6}id-token: write$/m, key);
    assert.match(jobBlock(PUBLISH, key), /^ {4}environment: /m, key);
  }
});

test("dry-run jobs do not request an OIDC token", () => {
  const dry = jobKeys(PUBLISH).filter((name) => name.startsWith("dry-run-"));
  assert.ok(dry.length >= 5, dry.join(","));
  for (const key of dry) {
    const block = jobBlock(PUBLISH, key);
    assert.doesNotMatch(block, /id-token:/, key);
    assert.doesNotMatch(block, /^ {4}environment: /m, key);
  }
});

test("each publish job requires the tagged commit to be on origin/main", () => {
  for (const key of jobKeys(PUBLISH).filter((name) => name.startsWith("publish-"))) {
    const block = jobBlock(PUBLISH, key);
    assert.match(block, /fetch-depth: 0/, key);
    assert.match(block, /git fetch origin main/, key);
    assert.match(block, /git merge-base --is-ancestor HEAD origin\/main/, key);
  }
});

test("the PyPI jobs set SOURCE_DATE_EPOCH from the commit timestamp", () => {
  for (const key of ["publish-pypi", "dry-run-pypi"]) {
    const block = jobBlock(PUBLISH, key);
    assert.match(block, /SOURCE_DATE_EPOCH=\$\(git log -1 --format=%ct\)/, key);
  }
});

test("dry-run skips the npm wait for optics-mcp; a real MCP run waits after the npm publish", () => {
  const dry = jobBlock(PUBLISH, "dry-run-mcp-registry");
  const real = jobBlock(PUBLISH, "publish-mcp-registry");
  assert.match(dry, /dry-run: skip the npm wait/);
  assert.doesNotMatch(dry, /Wait for the npm version/);
  assert.match(real, /^ {4}needs: \[lint-and-test-js, test-python, publish-optics-mcp\]$/m);
  assert.match(real, /^ {4}environment: npm-optics-mcp$/m);
  assert.match(real, /Wait for the npm version/);
  assert.match(real, /publish-optics-mcp must publish it first/);
  assert.match(real, /server\.json/);
  const order = ["Check server.json against package.json", "Wait for the npm version", "Publish to the MCP Registry"];
  const at = order.map((name) => real.indexOf(`- name: ${name}\n`));
  assert.ok(at.every((i) => i >= 0), JSON.stringify(at));
  assert.deepEqual([...at].sort((a, b) => a - b), at);
});

test("negative: a stored npm token, a dry-run id-token, or a missing main check is caught", () => {
  assert.match(`${PUBLISH}\nNPM_TOKEN: \${{ secrets.NPM_TOKEN }}\n`, /NPM_TOKEN/);
  const dry = `${jobBlock(PUBLISH, "dry-run-cli")}\n      id-token: write\n`;
  assert.match(dry, /id-token: write/);
  assert.doesNotMatch("permissions:\n      contents: read\n", /git merge-base --is-ancestor HEAD origin\/main/);
});

const MCP_JOB = "publish-mcp-registry";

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
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("mcp-publisher is a pinned release, verified with cosign against the registry's release workflow", () => {
  const block = jobBlock(PUBLISH, MCP_JOB);
  assert.match(block, /^ {6}MCP_PUBLISHER_VERSION: v\d+\.\d+\.\d+$/m);
  assert.doesNotMatch(block, /releases\/latest/);
  assert.match(block, /uses: sigstore\/cosign-installer@[0-9a-f]{40} # v/);
  assert.ok(block.indexOf("cosign verify-blob") < block.indexOf('tar xzf "$archive" mcp-publisher'));
});
