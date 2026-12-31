// VAN-306: each published npm package declares an engines.node floor at or
// above the floor of every production dependency it installs. The closure is
// read from pnpm-lock.yaml: the importer's `dependencies` and
// `optionalDependencies`, then each snapshot's, transitively. Dev
// dependencies are not installed by users and are left out.
// @hono/node-server 2.x (through @modelcontextprotocol/sdk) declares Node 20,
// so @vantio/optics-mcp declares >=20. @vantio/cli and @vantio/agent-sdk have
// no production dependencies. Reads files only; no network.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const LOCK = readFileSync(join(ROOT, "pnpm-lock.yaml"), "utf8");
const PACKAGES = ["packages/vantio-cli", "packages/vantio-agent-sdk", "packages/vantio-optics-mcp"];

/** Lowest Node version an engines range allows, as [major, minor, patch]. Only `>=` ranges, optionally joined with `||`. */
export function rangeFloor(range) {
  const parts = String(range ?? "").split("||").map((p) => p.trim());
  let best = null;
  for (const part of parts) {
    const m = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(part);
    if (!m) throw new Error(`not a plain >= range: ${range}`);
    const floor = [m[1], m[2] ?? "0", m[3] ?? "0"].map((n) => Number.parseInt(n, 10));
    if (!best || lower(floor, best)) best = floor;
  }
  return best;
}

/** True when floor `a` is lower than floor `b`. */
export function lower(a, b) {
  for (let i = 0; i < 3; i += 1) if (a[i] !== b[i]) return a[i] < b[i];
  return false;
}

/** The indented block under a `  key:` line in a top-level section of the lock. */
function sectionBlocks(text, section) {
  const head = new RegExp(`(?:^|\\n)${section}:\\n`).exec(text);
  if (!head) return new Map();
  const rest = text.slice(head.index + head[0].length);
  const end = rest.search(/\n[a-zA-Z]/);
  const body = end < 0 ? rest : rest.slice(0, end + 1);
  const out = new Map();
  for (const m of body.matchAll(/^ {2}('?)([^\n]+?)\1:( \{\})?\n((?: {4}[^\n]*\n)*)/gm)) out.set(m[2], m[4]);
  return out;
}

/** `name: version` pairs under the dependency maps of one block (importer or snapshot). */
function depsOf(block, indent, keys = ["dependencies", "optionalDependencies"]) {
  const out = [];
  const pad = " ".repeat(indent);
  for (const key of keys) {
    const m = new RegExp(`^${pad}${key}:\\n((?:${pad}  [^\\n]*\\n)*)`, "m").exec(block);
    if (!m) continue;
    const lines = m[1].split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const entry = new RegExp(`^${pad}  '?([^\\s':][^':]*)'?:(?: (.+))?$`).exec(lines[i]);
      if (!entry) continue;
      if (entry[2]) out.push([entry[1], entry[2].replace(/^'|'$/g, "")]);
      else {
        // importer form: name:\n  specifier: ...\n  version: ...
        const v = lines.slice(i + 1, i + 3).map((l) => /^\s+version: (.+)$/.exec(l)?.[1]).find(Boolean);
        if (v) out.push([entry[1], v.replace(/^'|'$/g, "")]);
      }
    }
  }
  return out;
}

/** Production dependency closure of one importer: [{ key, engines }]. */
export function prodClosure(text, importer) {
  const importers = sectionBlocks(text, "importers");
  const packages = sectionBlocks(text, "packages");
  const snapshots = sectionBlocks(text, "snapshots");
  if (!importers.has(importer)) throw new Error(`no importer ${importer}`);
  const seen = new Map();
  const queue = depsOf(importers.get(importer), 4).map(([n, v]) => `${n}@${v}`);
  while (queue.length) {
    const key = queue.shift();
    if (seen.has(key)) continue;
    const bare = key.replace(/\(.*$/, "");
    const pkg = packages.get(bare);
    if (pkg === undefined) throw new Error(`no packages entry for ${bare}`);
    seen.set(key, /^ {4}engines: \{node: '([^']+)'\}$/m.exec(pkg)?.[1]);
    const snap = snapshots.get(key);
    if (snap) for (const [n, v] of depsOf(snap, 4)) queue.push(`${n}@${v}`);
  }
  return [...seen].map(([key, engines]) => ({ key, engines }));
}

/** Dependencies whose engines floor is above the package's own floor. */
export function tooLow(own, closure) {
  const floor = rangeFloor(own);
  return closure.filter((d) => d.engines !== undefined && lower(floor, rangeFloor(d.engines))).map((d) => `${d.key} needs ${d.engines}`);
}

for (const dir of PACKAGES) {
  const manifest = JSON.parse(readFileSync(join(ROOT, dir, "package.json"), "utf8"));
  test(`${manifest.name} engines.node ${manifest.engines?.node} covers every production dependency`, () => {
    const closure = prodClosure(LOCK, dir);
    assert.deepEqual(tooLow(manifest.engines?.node, closure), []);
    for (const dep of closure) if (dep.engines !== undefined) assert.doesNotThrow(() => rangeFloor(dep.engines), dep.key);
  });
}

test("the closures are what the release notes say", () => {
  assert.deepEqual(prodClosure(LOCK, "packages/vantio-cli"), []);
  assert.deepEqual(prodClosure(LOCK, "packages/vantio-agent-sdk"), []);
  const mcp = prodClosure(LOCK, "packages/vantio-optics-mcp");
  assert.ok(mcp.some((d) => /^@hono\/node-server@2\./.test(d.key) && d.engines === ">=20"), "node-server 2.x with >=20 is in the closure");
  assert.ok(mcp.some((d) => d.key.startsWith("@modelcontextprotocol/sdk@")));
  assert.ok(mcp.length > 50, `closure has ${mcp.length} packages`);
  const mcpManifest = JSON.parse(readFileSync(join(ROOT, "packages/vantio-optics-mcp/package.json"), "utf8"));
  assert.equal(mcpManifest.engines.node, ">=22.13");
});

test("negative: a floor below a dependency's, an unknown range and a missing entry are caught", () => {
  const mcp = prodClosure(LOCK, "packages/vantio-optics-mcp");
  assert.deepEqual(tooLow(">=18.3.0", mcp).filter((s) => s.startsWith("@hono/node-server@2.")).length, 1);
  assert.deepEqual(tooLow(">=20", mcp), []);
  assert.deepEqual(tooLow(">=22", mcp), []);
  assert.deepEqual(rangeFloor(">= 0.8"), [0, 8, 0]);
  assert.deepEqual(rangeFloor("^18 || >=20".replace("^18", ">=18")), [18, 0, 0]);
  assert.throws(() => rangeFloor("^18.0.0"), /not a plain >= range/);
  assert.throws(() => rangeFloor(undefined), /not a plain >= range/);
  const lock = [
    "importers:",
    "",
    "  packages/x:",
    "    dependencies:",
    "      a:",
    "        specifier: ^1.0.0",
    "        version: 1.0.0",
    "",
    "packages:",
    "",
    "  a@1.0.0:",
    "    resolution: {}",
    "    engines: {node: '>=16'}",
    "",
    "  b@2.0.0:",
    "    resolution: {}",
    "    engines: {node: '>=20'}",
    "",
    "snapshots:",
    "",
    "  a@1.0.0:",
    "    dependencies:",
    "      b: 2.0.0",
    "",
    "  b@2.0.0: {}",
    "",
  ].join("\n");
  assert.deepEqual(prodClosure(lock, "packages/x"), [{ key: "a@1.0.0", engines: ">=16" }, { key: "b@2.0.0", engines: ">=20" }]);
  assert.deepEqual(tooLow(">=18", prodClosure(lock, "packages/x")), ["b@2.0.0 needs >=20"]);
  assert.throws(() => prodClosure(lock.replace("  b@2.0.0:\n    resolution: {}\n    engines: {node: '>=20'}\n", ""), "packages/x"), /no packages entry for b@2.0.0/);
  assert.throws(() => prodClosure(lock, "packages/missing"), /no importer/);
});
