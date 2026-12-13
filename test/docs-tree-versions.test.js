// VAN-645: sentences that name the version in this tree must name the
// version in the package files. Sentences about a published version are not
// checked here; this tree cannot show what a registry serves.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => readFileSync(path.join(ROOT, rel), "utf8");

function treeVersions() {
  const toml = read("packages/vantio-agent-sdk-py/pyproject.toml");
  return {
    cli: JSON.parse(read("packages/vantio-cli/package.json")).version,
    python: /^version = "([^"]+)"$/m.exec(toml)[1],
  };
}

// [file, pattern with one capture group, which tree version it names]
const CLAIMS = [
  ["CONTRIBUTING.md", /\| `packages\/vantio-cli` \|[^\n]*This tree: `([^`]+)`/, "cli"],
  ["CONTRIBUTING.md", /\| `packages\/vantio-agent-sdk-py` \|[^\n]*This tree: `([^`]+)`/, "python"],
  ["packages/vantio-cli/README.md", /This directory's `package\.json` is (\d+\.\d+\.\d+)/, "cli"],
  ["packages/vantio-agent-sdk-py/README.md", /This directory's `pyproject\.toml` is (\d+\.\d+\.\d+)/, "python"],
  ["docs/products/optics/PYTHON-GUIDE.md", /This git tree is (\d+\.\d+\.\d+)/, "python"],
  ["docs/products/optics/PYTHON-GUIDE.md", /\| Version \| \*\*[^*]+\*\* \| \*\*(\d+\.\d+\.\d+)\*\*, not on PyPI \|/, "python"],
  ["docs/products/optics/PYTHON-GUIDE.md", /This tree's CLI is (\d+\.\d+\.\d+)/, "cli"],
];

export function staleClaims(claims, readFile, versions) {
  const out = [];
  for (const [file, re, key] of claims) {
    const m = re.exec(readFile(file));
    if (!m) out.push(`${file}: no match for ${re}`);
    else if (m[1] !== versions[key]) out.push(`${file}: says ${m[1]}, tree ${key} is ${versions[key]}`);
  }
  return out;
}

test("docs that name this tree's CLI and Python versions match the package files", () => {
  assert.deepEqual(staleClaims(CLAIMS, read, treeVersions()), []);
});

test("CLI READMEs name the npm release recorded in VERSION-METADATA.json", () => {
  const published = JSON.parse(read("docs/products/optics/VERSION-METADATA.json")).registry.npm["@vantio/cli"];
  for (const file of ["packages/vantio-cli/README.md", "extensions/vantio-optics/README.md"]) {
    const m = /(\d+\.\d+\.\d+) is the npm release checked on/.exec(read(file));
    assert.ok(m, file);
    assert.equal(m[1], published, file);
  }
});

test("a stale tree version or a missing sentence is reported", () => {
  const files = {
    a: "| `packages/vantio-cli` | npm. This tree: `0.3.26`. |",
    b: "nothing here",
  };
  const claims = [
    ["a", /\| `packages\/vantio-cli` \|[^\n]*This tree: `([^`]+)`/, "cli"],
    ["b", /This git tree is (\d+\.\d+\.\d+)/, "python"],
  ];
  const out = staleClaims(claims, (f) => files[f], { cli: "0.3.27", python: "3.1.3" });
  assert.equal(out.length, 2);
  assert.match(out[0], /says 0\.3\.26, tree cli is 0\.3\.27/);
  assert.match(out[1], /no match/);
});
