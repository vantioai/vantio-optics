// VAN-641 + VAN-645 + VAN-191: the public docs follow the copy rules, cite
// the versions this tree builds, and describe VANTIO_HOME the way the code
// reads it.
// - VAN-641 rules (stops-call, rejected names, --mcp-enforce and MCP block
//   modes, telemetry sentences that leave out `hosts`) run over the public
//   docs. CHANGELOG.md is left out: it records the --mcp-enforce removal.
// - KNOWN-LIMITATIONS.md states what a run does not see.
// - A sentence that says what "this tree" is cites the package files'
//   versions, and VERSION-METADATA.json `source_tree` matches them.
// - No doc says the CLI readers ignore VANTIO_HOME.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkPackedClaims, report, VAN641_RULES } from "../scripts/check_packed_claims.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const MANUAL = "docs/products/optics";

const PROSE = [
  "README.md",
  "CONTRIBUTING.md",
  "docs",
  "packages/vantio-cli/README.md",
  "packages/vantio-agent-sdk/README.md",
  "packages/vantio-optics-mcp/README.md",
  "packages/vantio-agent-sdk-py/README.md",
];

// Pages that describe the current tree. llms-full.txt is a copy of the pages.
function versionPages() {
  const pages = fs.readdirSync(path.join(root, MANUAL))
    .filter((f) => /\.(?:md|txt)$/.test(f) && f !== "llms-full.txt")
    .map((f) => `${MANUAL}/${f}`);
  return [
    "README.md", "CONTRIBUTING.md", "AGENTS.md", "docs/publishing.md",
    "packages/vantio-cli/README.md", "packages/vantio-agent-sdk-py/README.md", ...pages,
  ];
}

function treeVersions() {
  return {
    cli: JSON.parse(read("packages/vantio-cli/package.json")).version,
    py: /^version\s*=\s*"([^"]+)"/m.exec(read("packages/vantio-agent-sdk-py/pyproject.toml"))[1],
  };
}

const TREE_CLAUSE =
  /\b(?:this (?:git |source )?tree(?:'s [\w ]+?)?|this directory's `(?:package\.json|pyproject\.toml)`|source in this commit|`pyproject\.toml` says|tree's current version)\b(?:[^.|]|\.\d)*/gi;
// "A later publish from this tree is a new version, not a copy of 0.3.24":
// names an old version on purpose.
const NOT_A_TREE_CITE = /not a copy of/;

/** Each version a "this tree" clause names, with the family it belongs to. */
function treeCites(text) {
  const cites = [];
  text.split("\n").forEach((line, index) => {
    for (const match of line.matchAll(TREE_CLAUSE)) {
      if (NOT_A_TREE_CITE.test(match[0])) continue;
      for (const v of match[0].matchAll(/\b(3\.1\.\d+|0\.[34]\.\d+)\b/g)) {
        cites.push({ line: index + 1, version: v[1], family: v[1].startsWith("3.") ? "py" : "cli" });
      }
    }
  });
  return cites;
}

test("VAN-641: the public docs pass the VAN-641 claims rules", () => {
  const { code, text } = report(checkPackedClaims(PROSE.map((p) => path.join(root, p)), { only: VAN641_RULES }));
  assert.equal(code, 0, text);
});

test("VAN-641: KNOWN-LIMITATIONS says what a run does not see", () => {
  const page = read(`${MANUAL}/KNOWN-LIMITATIONS.md`);
  for (const sentence of [
    "Optics does not stop the call.",
    "`/proc` socket sampling runs every 20 ms. A connection that opens and closes between two samples is not in the record.",
    "One process writes the run record: the first process that loads the hook.",
    "There is no file-open sensor.",
    "There is no DNS observation.",
    "There is no browser observation.",
  ]) {
    assert.ok(page.includes(sentence), `missing: ${sentence}`);
  }
});

test("VAN-645 / VAN-191: every \"this tree\" version cite matches the package files", () => {
  const tree = treeVersions();
  const wrong = [];
  let seen = 0;
  for (const rel of versionPages()) {
    for (const cite of treeCites(read(rel))) {
      seen += 1;
      if (cite.version !== tree[cite.family]) wrong.push(`${rel}:${cite.line}: ${cite.version} (tree ${tree[cite.family]})`);
    }
  }
  assert.ok(seen >= 10, `expected the version pages to cite this tree, saw ${seen}`);
  assert.deepEqual(wrong, []);
});

test("VAN-645: VERSION-METADATA source_tree matches the package files", () => {
  const meta = JSON.parse(read(`${MANUAL}/VERSION-METADATA.json`));
  const tree = treeVersions();
  assert.equal(meta.source_tree["@vantio/cli"], tree.cli);
  assert.equal(meta.source_tree["vantio-agent-sdk"], tree.py);
});

test("negative: a stale \"this tree\" cite is caught, and \"not a copy of\" is not", () => {
  const cites = treeCites([
    "This git tree is 3.1.2.",
    "This tree's CLI is 0.3.26.",
    "A later publish from this tree is a new version, not a copy of 0.3.24 or 3.1.1.",
  ].join("\n"));
  assert.deepEqual(cites.map((c) => `${c.line}:${c.family}:${c.version}`), ["1:py:3.1.2", "2:cli:0.3.26"]);
});

test("VAN-645: no doc says the CLI readers ignore VANTIO_HOME", () => {
  const stale = [
    /VANTIO_HOME` is ignored/,
    /do not honor `VANTIO_HOME`/,
    /The CLI reader does not\b/,
    /CLI readers ignore `VANTIO_HOME`/,
    /read `~\/\.vantio(?:\/runs)?` only/,
    /still read only `~\/\.vantio`/,
  ];
  const hits = [];
  for (const rel of versionPages().concat(`${MANUAL}/llms-full.txt`)) {
    read(rel).split("\n").forEach((line, i) => {
      for (const re of stale) if (re.test(line)) hits.push(`${rel}:${i + 1}: ${re}`);
    });
  }
  assert.deepEqual(hits, []);
});

test("negative: the VAN-641 docs rules fail a page that breaks them", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-claims-641-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "PAGE.md"), [
    "Run `vantio run --mcp-enforce node agent.js` to withhold frames.",
    "The telemetry payload contains anonymousId and callCount.",
    "Optics stops the call when a host is not allowed.",
    "Shadow AI discovery for your fleet.",
  ].join("\n"));
  const { code, text } = report(checkPackedClaims([dir], { only: VAN641_RULES }));
  assert.equal(code, 1, text);
  for (const name of ["mcp-enforce", "telemetry-hosts", "stops-call", "shadow-ai"]) assert.match(text, new RegExp(`: ${name}$`, "m"));
});
