// VAN-729: publish.yml stays disabled, runs the CI test jobs first, accepts
// only setup-node's placeholder token, and skips a version already published.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

test("both publish jobs stay disabled and need the guard and both test jobs", () => {
  for (const key of ["publish-npm", "publish-pypi"]) {
    const block = jobBlock(PUBLISH, key);
    assert.match(block, /^ {4}if: false$/m, `${key} keeps if: false`);
    assert.match(block, /^ {4}needs: \[publishing-disabled, lint-and-test-js, test-python\]$/m, key);
  }
  assert.match(jobBlock(PUBLISH, "publishing-disabled"), /exit 1/);
});

test("the token guard accepts no token or setup-node's placeholder, and refuses a real one", () => {
  assert.equal(guardExit(undefined), 0);
  assert.equal(guardExit(""), 0);
  assert.equal(guardExit("XXXXX-XXXXX-XXXXX-XXXXX"), 0);
  assert.equal(guardExit("not-a-placeholder-value"), 1);
  assert.match(PUBLISH, /test -z "\$\{NPM_TOKEN:-\}"/);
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

test("negative: a changed CI step, a missing need or a removed if: false is caught", () => {
  const changed = PUBLISH.replace("run: pnpm --filter @vantio/cli run test", "run: pnpm --filter @vantio/cli run test -- --test-skip-pattern=.");
  assert.notEqual(jobBlock(changed, "lint-and-test-js"), jobBlock(CI, "lint-and-test-js"));
  const noNeed = PUBLISH.replace("needs: [publishing-disabled, lint-and-test-js, test-python]", "needs: publishing-disabled");
  assert.doesNotMatch(jobBlock(noNeed, "publish-npm"), /needs: \[publishing-disabled, lint-and-test-js, test-python\]/);
  const enabled = PUBLISH.replace(/\n {4}if: false\n/, "\n");
  assert.doesNotMatch(jobBlock(enabled, "publish-npm"), /^ {4}if: false$/m);
  assert.equal(jobBlock("jobs:\n  a:\n    x: 1\n", "missing"), null);
});
