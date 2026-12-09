/**
 * Release metadata for the @vantio/optics-mcp 0.1.3 candidate (VAN-586).
 *
 * - package.json and both server.json version fields name the same version.
 * - Every `npm publish` command in .github/workflows/publish.yml passes
 *   `--provenance`, so a publish from that workflow attaches an attestation.
 * Reads files only; no network, no publish.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, dirname } from "node:path";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_DIR = join(HERE, "..");
const REPO = join(PKG_DIR, "..", "..");

/** Versions that disagree with the manifest version, as readable strings. */
export function versionMismatches(manifest, serverJson) {
  const out = [];
  if (serverJson.version !== manifest.version) out.push(`server.json version ${serverJson.version}`);
  for (const entry of serverJson.packages ?? []) {
    if (entry.identifier === manifest.name && entry.version !== manifest.version) {
      out.push(`server.json packages[${entry.identifier}] ${entry.version}`);
    }
  }
  if (!(serverJson.packages ?? []).some((e) => e.identifier === manifest.name)) {
    out.push(`server.json has no package entry for ${manifest.name}`);
  }
  return out;
}

/** `npm publish` command lines in a workflow that lack `--provenance`. */
export function publishWithoutProvenance(workflowText) {
  return workflowText
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => !line.startsWith("#") && /\bnpm publish\b/.test(line))
    .filter((line) => !/(^|\s)--provenance(\s|$)/.test(line));
}

const manifest = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
const serverJson = JSON.parse(readFileSync(join(PKG_DIR, "server.json"), "utf8"));
const publishYml = readFileSync(join(REPO, ".github", "workflows", "publish.yml"), "utf8");

test("the release candidate is 0.1.3 in package.json and server.json", () => {
  assert.equal(manifest.version, "0.1.3");
  assert.deepEqual(versionMismatches(manifest, serverJson), []);
});

test("a server.json version that differs from package.json is reported", () => {
  const stale = { version: "0.1.2", packages: [{ identifier: manifest.name, version: "0.1.2" }] };
  assert.equal(versionMismatches(manifest, stale).length, 2);
  assert.deepEqual(versionMismatches(manifest, { version: "0.1.3", packages: [] }), [
    `server.json has no package entry for ${manifest.name}`,
  ]);
});

test("publish.yml publishes the MCP package, and every npm publish passes --provenance", () => {
  assert.match(publishYml, /npm publish [^\n]*\.\/packages\/vantio-optics-mcp/);
  assert.deepEqual(publishWithoutProvenance(publishYml), []);
});

test("an npm publish line without --provenance is reported", () => {
  const text = [
    "  # npm publish in a comment is ignored",
    "  npm publish --access public ./packages/vantio-optics-mcp",
    "  npm publish --provenance --access public ./packages/vantio-cli",
    "  npm publish --provenance=false ./packages/vantio-agent-sdk",
  ].join("\n");
  assert.deepEqual(publishWithoutProvenance(text), [
    "npm publish --access public ./packages/vantio-optics-mcp",
    "npm publish --provenance=false ./packages/vantio-agent-sdk",
  ]);
});

/** Dependencies whose caret floor is below the advisory floor. */
export function floorsBelow(deps, floors = { zod: [4, 6, 6], "@modelcontextprotocol/sdk": [1, 32, 0] }) {
  const out = [];
  for (const [name, floor] of Object.entries(floors)) {
    const m = /^\^(\d+)\.(\d+)\.(\d+)$/.exec(deps?.[name] ?? "");
    if (!m) { out.push(`${name} ${deps?.[name]}`); continue; }
    const v = m.slice(1).map(Number);
    const i = v.findIndex((n, k) => n !== floor[k]);
    if (i !== -1 && v[i] < floor[i]) out.push(`${name} ${deps[name]}`);
  }
  return out;
}

test("zod and the MCP SDK floors exclude GHSA-mrhx-c7xc-m3w5 and the SDK advisories before 1.32.0", () => {
  assert.deepEqual(floorsBelow(manifest.dependencies), []);
});

test("the 0.1.2 ranges, and an unpinned range, are reported", () => {
  assert.deepEqual(floorsBelow({ zod: "^3.25.0", "@modelcontextprotocol/sdk": "^1.29.0" }), [
    "zod ^3.25.0",
    "@modelcontextprotocol/sdk ^1.29.0",
  ]);
  assert.deepEqual(floorsBelow({ zod: "*", "@modelcontextprotocol/sdk": "^1.32.0" }), ["zod *"]);
});
