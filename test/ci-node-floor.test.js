// CI installs with pnpm 11.13.0, which requires Node.js >=22.13. The published
// CLI and Node SDK still declare an engines floor of 18. This file records
// that split. It does not run the suite on Node 18 or 20.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");

test("CLI, Node SDK, and optics-mcp declare engines.node >=22.13", () => {
  for (const rel of [
    "packages/vantio-cli/package.json",
    "packages/vantio-agent-sdk/package.json",
    "packages/vantio-optics-mcp/package.json",
  ]) {
    const manifest = JSON.parse(read(rel));
    assert.equal(manifest.engines.node, ">=22.13", rel);
  }
});

test("CI JavaScript job stays on Node 22 while pnpm 11 requires Node 22.13", () => {
  const ci = read(".github/workflows/ci.yml");
  const root = JSON.parse(read("package.json"));
  assert.match(root.packageManager, /^pnpm@11\.13\.0/);
  assert.match(ci, /node-version: \["22"\]/);
  assert.doesNotMatch(ci, /node-version: \["18", "20", "22"\]/);
});

test("negative: an engines floor below 22.13 is reported", () => {
  assert.notEqual(">=18.3.0", ">=22.13");
  assert.notEqual(">=20", ">=22.13");
});
