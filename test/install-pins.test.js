// Public install commands name exact registry versions, the manual keeps the
// published Python release apart from this tree's source version, and package
// metadata and the llms files do not name a retired product or an upgrade path.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(repoRoot, rel), "utf8");

const PUBLIC_PAGES = [
  "README.md",
  "docs/products/optics/QUICKSTART.md",
  "docs/products/optics/INSTALLATION.md",
  "docs/products/optics/USER-MANUAL.md",
  "docs/products/optics/AI-GUIDE.md",
  "docs/products/optics/README.md",
  "docs/products/optics/PYTHON-GUIDE.md",
  "docs/products/optics/TROUBLESHOOTING.md",
  "packages/vantio-cli/README.md",
  "packages/vantio-agent-sdk/README.md",
  "packages/vantio-agent-sdk-py/README.md",
];

/** Install commands in fenced blocks or inline code that have no exact version. */
export function unpinnedInstalls(text) {
  const bad = [];
  const re = /(npm install -g @vantio\/cli|npm install @vantio\/agent-sdk|npx(?: -y)? @vantio\/(?:cli|optics-mcp)|pip install '?vantio-agent-sdk)(?![@=\w-])/g;
  for (const m of text.matchAll(re)) bad.push(m[0]);
  return bad;
}

/** A fenced command block that shows the withholding flag as a usage example. */
export function enforceExamples(text) {
  const out = [];
  for (const block of text.matchAll(/```[a-z]*\n([\s\S]*?)```/g)) {
    if (/--mcp-enforce|VANTIO_MCP_MODE=enforce/.test(block[1])) out.push(block[1].trim());
  }
  return out;
}

const STALE_TREE = /This git tree (?:is|contains) CLI \*{0,2}0\.3\.27\*{0,2} and Python \*{0,2}3\.1\.2|Expect Python `3\.0\.14` on a PyPI install/;

test("public install commands are pinned to an exact version", () => {
  for (const page of PUBLIC_PAGES) {
    assert.deepEqual(unpinnedInstalls(read(page)), [], `${page} has an unpinned install`);
  }
});

test("negative: an unpinned npm and pip install are caught", () => {
  assert.deepEqual(unpinnedInstalls("npm install -g @vantio/cli\npip install vantio-agent-sdk\n"), [
    "npm install -g @vantio/cli",
    "pip install vantio-agent-sdk",
  ]);
  assert.deepEqual(unpinnedInstalls("npm install -g @vantio/cli@0.3.27\npip install 'vantio-agent-sdk==3.1.2'\n"), []);
});

test("no page shows --mcp-enforce as a command example", () => {
  for (const page of PUBLIC_PAGES) {
    assert.deepEqual(enforceExamples(read(page)), [], `${page} shows --mcp-enforce`);
  }
});

test("negative: a fenced --mcp-enforce example is caught", () => {
  assert.equal(enforceExamples("```bash\nvantio run --mcp-enforce node a.js\n```\n").length, 1);
});

test("pages do not say this tree is Python 3.1.2 or that PyPI serves 3.0.14", () => {
  for (const page of PUBLIC_PAGES) {
    assert.doesNotMatch(read(page), STALE_TREE, page);
  }
  const py = JSON.parse(JSON.stringify(read("packages/vantio-agent-sdk-py/pyproject.toml")));
  const treePy = /^version = "([^"]+)"$/m.exec(py)?.[1];
  assert.ok(treePy, "pyproject.toml has a version line");
  assert.notEqual(treePy, "3.1.2", "this test assumes the source tree is not the published 3.1.2");
});

test("negative: the old tree sentence and the 3.0.14 troubleshooting line are caught", () => {
  assert.match("This git tree is CLI 0.3.27 and Python 3.1.2.", STALE_TREE);
  assert.match("Expect Python `3.0.14` on a PyPI install.", STALE_TREE);
});

test("llms files and package descriptions name no retired product or upgrade path", () => {
  const files = [
    "docs/products/optics/llms.txt",
    "docs/products/optics/llms-full.txt",
    "packages/vantio-cli/package.json",
    "packages/vantio-agent-sdk/package.json",
    "packages/vantio-optics-mcp/package.json",
    "packages/vantio-agent-sdk-py/pyproject.toml",
  ];
  for (const f of files) {
    const text = read(f);
    assert.doesNotMatch(text, /\bGate\b|\$499|Upgrade path to/, f);
  }
});
