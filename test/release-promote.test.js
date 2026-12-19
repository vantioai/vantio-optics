// WS-7A: promote scripts stay local, publish jobs stay disabled, and
// path-prefix.js stays out of the observe-only CLI copy (VAN-583).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PUBLISH = readFileSync(join(ROOT, ".github/workflows/publish.yml"), "utf8");
const CI = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8");

test("promote scripts and the PyPI promote tests are present", () => {
  for (const rel of [
    "scripts/release/promote_npm.mjs",
    "scripts/release/promote_pypi.py",
    "scripts/release/PROMOTE-NPM.md",
    "scripts/release/test_promote_pypi.py",
  ]) {
    assert.equal(existsSync(join(ROOT, rel)), true, rel);
  }
});

test("publish.yml jobs stay disabled and do not call the promote scripts", () => {
  assert.match(PUBLISH, /^on:\n  workflow_dispatch:/m);
  for (const key of ["publish-npm", "publish-pypi", "publish-mcp-registry"]) {
    const start = PUBLISH.indexOf(`  ${key}:`);
    assert.ok(start >= 0, key);
    const block = PUBLISH.slice(start, start + 400);
    assert.match(block, /^ {4}if: false$/m, `${key} keeps if: false`);
  }
  assert.doesNotMatch(PUBLISH, /promote_npm\.mjs|promote_pypi\.py|stage_sealed_pypi\.py/);
  assert.doesNotMatch(CI, /promote_npm\.mjs --publish|promote_pypi\.py --publish|twine upload|npm publish/);
});

test("negative: a publish.yml that dropped if: false would fail the disable check", () => {
  const enabled = PUBLISH.replace(/\n {4}if: false\n/, "\n");
  const start = enabled.indexOf("  publish-npm:");
  const block = enabled.slice(start, start + 400);
  assert.doesNotMatch(block, /^ {4}if: false$/m);
});

test("PyPI promote tests pass against a local index and do not upload", () => {
  const result = spawnSync("python3", ["-m", "unittest", "scripts.release.test_promote_pypi", "-v"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stderr, /OK/);
});

test("negative: a missing promote test module fails unittest", () => {
  const result = spawnSync("python3", ["-m", "unittest", "scripts.release.test_promote_missing", "-v"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  assert.notEqual(result.status, 0);
});

test("optics CLI copy has no path-prefix.js and policy.js does not import it", () => {
  const vendorDir = join(ROOT, "packages/vantio-cli/bin/mcp-awareness");
  const names = readdirSync(vendorDir).filter((name) => name.endsWith(".js")).sort();
  assert.equal(names.includes("path-prefix.js"), false);
  assert.deepEqual(names, [
    "bounds.js",
    "catalog.js",
    "hostCopy.js",
    "index.js",
    "injection.js",
    "observe.js",
    "parse.js",
    "policy.js",
    "runtime.js",
  ]);
  const policy = readFileSync(join(vendorDir, "policy.js"), "utf8");
  assert.equal(policy.includes("path-prefix"), false);
  assert.equal(policy.includes("pathPrefixMatch"), false);
  assert.equal(existsSync(join(vendorDir, "path-prefix.js")), false);
});

test("negative: the packed CLI vendor list does not name path-prefix.js", () => {
  const packTest = readFileSync(join(ROOT, "packages/vantio-cli/test/mcp-awareness-pack.test.js"), "utf8");
  assert.match(packTest, /"policy.js"/);
  assert.doesNotMatch(packTest, /path-prefix/);
});
