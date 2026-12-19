// The root README Phantom Engine section stays observe-only, and the
// installation manual names the published Python SDK rather than the old pin.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const ALLOWED_LINKS = [
  "https://github.com/vantioai/vantio-optics",
  "https://www.npmjs.com/package/@vantio/cli",
];

const CLAIM_WORD = /\b(?:block|enforce|protect|contain)\b/i;

const PUBLIC_COPY_FILES = [
  "docs/release-notes/0.4.0.md",
  "CHANGELOG.md",
  "packages/vantio-agent-sdk-py/README.md",
  "packages/vantio-optics-mcp/src/server.js",
];

const FORBIDDEN_PUBLIC_PATTERNS = [
  /\benforce\b/i,
  /hold back/i,
  /held back/i,
  /WOULD_BLOCK/i,
  /blocked_hosts/i,
  /block settings/i,
  /\bProtect\b/,
  /\bblock\b/i,
];

function checkForbiddenPublicCopy(rel) {
  const text = read(rel);
  const errors = [];
  for (const pattern of FORBIDDEN_PUBLIC_PATTERNS) {
    if (pattern.test(text)) errors.push(`${rel} matches ${pattern}`);
  }
  return { ok: errors.length === 0, errors };
}
const STALE_PUBLISHED =
  /Public version \| `3\.1\.1`|Pin `==3\.1\.1`|current release is 3\.1\.1|Published Python 3\.1\.1/;

function read(rel) {
  return fs.readFileSync(path.join(repoRoot, rel), "utf8");
}

function phantomEngineBlock(readme) {
  const marker = "## Phantom Engine\n";
  const start = readme.indexOf(marker);
  if (start < 0) return null;
  const rest = readme.slice(start);
  const next = rest.indexOf("\n## ", marker.length);
  return next < 0 ? rest : rest.slice(0, next);
}

function checkPhantomBlock(block) {
  const errors = [];
  if (block == null || block.length === 0) {
    return { ok: false, errors: ["missing Phantom Engine section"] };
  }
  if (!block.includes("Optics records.")) {
    errors.push("section does not say Optics records");
  }
  if (CLAIM_WORD.test(block)) {
    errors.push("section uses block, enforce, protect, or contain");
  }
  if (/enforcement|runtime protection/i.test(block)) {
    errors.push("section names enforcement or runtime protection");
  }
  const links = [...block.matchAll(/https?:\/\/[^\s)]+/g)].map((match) => match[0]);
  const same =
    links.length === ALLOWED_LINKS.length &&
    links.every((link, index) => link === ALLOWED_LINKS[index]);
  if (!same) {
    errors.push("links must be only the vantio-optics repository and @vantio/cli on npm");
  }
  return { ok: errors.length === 0, errors };
}

const TREE_PY = /^version\s*=\s*"([^"]+)"/m.exec(read("packages/vantio-agent-sdk-py/pyproject.toml"))[1];

function checkPublishedPython(installation, telemetry, treePy = TREE_PY) {
  const errors = [];
  if (!installation.includes("| Public version | `3.1.2` (current PyPI release) |")) {
    errors.push("INSTALLATION public version is not 3.1.2");
  }
  if (!installation.includes("published `3.1.2`. These pages do not claim this git tree matches that release.")) {
    errors.push("INSTALLATION does not say the pages describe published 3.1.2 without a tree match");
  }
  if (!installation.includes("| Interpreter | Python `>=3.10` |")) {
    errors.push("INSTALLATION dropped Python >=3.10");
  }
  if (!installation.includes("The printed version on a fresh PyPI install is `3.1.2`.")) {
    errors.push("INSTALLATION printed PyPI version is not 3.1.2");
  }
  if (installation.includes(`\`${treePy}\``) || telemetry.includes(treePy)) {
    errors.push(`docs print unpublished ${treePy}`);
  }
  if (/matches this tree/i.test(installation) || /matches this tree/i.test(telemetry)) {
    errors.push("docs claim this tree matches a published wheel");
  }
  if (!telemetry.includes("| `vantio-agent-sdk==3.1.2` (PyPI latest) |")) {
    errors.push("TELEMETRY row is not 3.1.2");
  }
  if (!telemetry.includes("The current release is 3.1.2, described above.")) {
    errors.push("TELEMETRY current release is not 3.1.2");
  }
  if (STALE_PUBLISHED.test(installation) || STALE_PUBLISHED.test(telemetry)) {
    errors.push("stale 3.1.1 published pin or current release wording");
  }
  return { ok: errors.length === 0, errors };
}

function checkDirectoryVersionSentence(readme, version) {
  const match = readme.match(/This directory's `package\.json` is (\d+\.\d+\.\d+)\./);
  if (!match) return { ok: false, errors: ["missing directory version sentence"] };
  if (match[1] !== version) {
    return {
      ok: false,
      errors: [`sentence says ${match[1]}, package.json is ${version}`],
    };
  }
  return { ok: true, errors: [] };
}

function checkTagline(line) {
  const errors = [];
  if (line !== "**Local records of AI calls.**") {
    errors.push("tagline is not the observe-only sentence");
  }
  if (/security|enforce|enforcement|protect|protection/i.test(line)) {
    errors.push("tagline makes a security, enforcement, or protection claim");
  }
  return { ok: errors.length === 0, errors };
}

function checkOpeningRecord(line) {
  const errors = [];
  if (!line.includes("Optics records destination, process, size, and timing for in-scope calls.")) {
    errors.push("opening does not say what Optics records");
  }
  if (!line.includes("catalog hostname")) {
    errors.push("opening omits catalog hostnames");
  }
  if (!line.includes("VANTIO_EXTRA_LLM_HOSTS")) {
    errors.push("opening omits VANTIO_EXTRA_LLM_HOSTS");
  }
  if (!line.includes("11434") || !line.includes("localhost") || !line.includes("[::1]")) {
    errors.push("opening omits Ollama on port 11434 at the loopbacks");
  }
  if (!line.endsWith("Phantom Engine is in development.")) {
    errors.push("opening does not say Phantom Engine is in development");
  }
  if (/enforce|phantom-engine/i.test(line)) {
    errors.push("opening keeps enforcement wording or a phantom-engine link");
  }
  if (/catalog does not list|only calls in the catalog/i.test(line)) {
    errors.push("opening says only catalog calls are recorded");
  }
  return { ok: errors.length === 0, errors };
}

function checkScopeLine(line) {
  const errors = [];
  if (!line.includes("in-scope calls")) {
    errors.push("line does not say Optics records in-scope calls");
  }
  if (!/Linux/.test(line) || !line.includes("macOS") || !line.includes("WSL")) {
    errors.push("line does not name Linux, macOS, and Windows through WSL");
  }
  if (/malicious|swarm|security|enforce|protect/i.test(line)) {
    errors.push("line makes a threat, security, or protection claim");
  }
  return { ok: errors.length === 0, errors };
}

function checkRegistryLine(line) {
  const errors = [];
  if (!line.includes("3.1.2")) {
    errors.push("line does not name published 3.1.2");
  }
  if (!/do not claim this git tree matches/i.test(line)) {
    errors.push("line does not refuse a tree-to-registry match");
  }
  if (/match the registry|matches the registry|packages match/i.test(line)) {
    errors.push("line claims this tree matches the registry");
  }
  return { ok: errors.length === 0, errors };
}

function linksBlock(readme) {
  const marker = "## Links\n";
  const start = readme.indexOf(marker);
  if (start < 0) return null;
  const rest = readme.slice(start);
  const next = rest.indexOf("\n## ", marker.length);
  return next < 0 ? rest : rest.slice(0, next);
}

function checkLinks(block) {
  const errors = [];
  if (block == null) return { ok: false, errors: ["missing Links section"] };
  if (/https:\/\/vantio\.ai\b/.test(block)) {
    errors.push("Links section points at vantio.ai");
  }
  if (!block.includes("docs/products/optics/README.md")) {
    errors.push("Links section does not point at the manual in this repository");
  }
  return { ok: errors.length === 0, errors };
}

function checkRootDescription(description) {
  const errors = [];
  if (description !== "Vantio Optics — local records of in-scope AI calls.") {
    errors.push("root description is not the observe-only sentence");
  }
  if (/security|linux systems|malicious|swarm|enforce|protect/i.test(description)) {
    errors.push("root description makes a security, platform, or threat claim");
  }
  return { ok: errors.length === 0, errors };
}

test("root README line 3 tagline is observe-only", () => {
  const line = read("README.md").split("\n")[2];
  const result = checkTagline(line);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a security tagline fails the line 3 check", () => {
  const result = checkTagline("**Linux security for AI.**");
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /security/);
});

test("root README line 5 records in-scope calls and names the CLI platforms", () => {
  const line = read("README.md").split("\n")[4];
  const result = checkScopeLine(line);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a swarm and malicious-intent sentence fails the line 5 check", () => {
  const bad = "See what AI is doing on your Linux systems. That includes your own AI acting on its own or in swarms, and outside AI with malicious intent coming in.";
  const result = checkScopeLine(bad);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /malicious|swarm|in-scope/);
});

test("root README line 7 names the in-scope set and says Phantom Engine is in development", () => {
  const line = read("README.md").split("\n")[6];
  const result = checkOpeningRecord(line);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: enforcement wording and a phantom-engine link fail the line 7 check", () => {
  const bad = "Optics records destination, process, size, and timing for supported calls. When you need enforcement on Linux systems you enroll, pair Optics with [Phantom Engine](https://vantio.ai/phantom-engine).";
  const result = checkOpeningRecord(bad);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /enforcement wording|phantom-engine|catalog hostname/);
});

test("negative: a catalog-only limit fails the line 7 check", () => {
  const bad = "Optics records destination, process, size, and timing for in-scope calls. Only calls in the catalog are recorded. Phantom Engine is in development.";
  const result = checkOpeningRecord(bad);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /only catalog calls|VANTIO_EXTRA_LLM_HOSTS|11434/);
});

test("root README line 28 describes published 3.1.2 and does not claim a tree match", () => {
  const line = read("README.md").split("\n")[27];
  const result = checkRegistryLine(line);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a tree-matches-the-registry sentence fails the line 28 check", () => {
  const result = checkRegistryLine("This tree's packages match the registry versions above.");
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /match the registry|3\.1\.2|tree-to-registry/);
});

test("root README Links section stays inside this repository", () => {
  const result = checkLinks(linksBlock(read("README.md")));
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a vantio.ai link fails the Links check", () => {
  const result = checkLinks("## Links\n\n- [vantio.ai](https://vantio.ai)\n");
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /vantio\.ai/);
});

test("root package.json description is observe-only", () => {
  const result = checkRootDescription(JSON.parse(read("package.json")).description);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a Linux-security description fails the root description check", () => {
  const result = checkRootDescription("Vantio Optics: See what Artificial Intelligence is doing on your Linux systems. Linux security for AI.");
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /security|observe-only sentence/);
});

test("root README Phantom Engine block records and links only this repo and the CLI", () => {
  const result = checkPhantomBlock(phantomEngineBlock(read("README.md")));
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: an enforcement claim and a vantio.ai link fail the observe-only check", () => {
  const bad = [
    "## Phantom Engine",
    "",
    "Optics records. [Phantom Engine](https://vantio.ai/phantom-engine) is enforcement and runtime protection. That absence is not a block.",
    "",
  ].join("\n");
  const result = checkPhantomBlock(bad);
  assert.equal(result.ok, false);
  const joined = result.errors.join("\n");
  assert.match(joined, /block, enforce, protect, or contain/);
  assert.match(joined, /enforcement or runtime protection/);
  assert.match(joined, /links must be only/);
});

test("installation and telemetry describe published PyPI 3.1.2 and do not claim a tree match", () => {
  const result = checkPublishedPython(
    read("docs/products/optics/INSTALLATION.md"),
    read("docs/products/optics/TELEMETRY.md"),
  );
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a 3.1.1 current-release pin fails the published-version check", () => {
  const installation = [
    "| Public version | `3.1.1` (PyPI latest on 2026-10-21) |",
    "| Source in this commit | `3.1.2`, not the PyPI package |",
    "| Interpreter | Python `>=3.10` |",
    "The printed version on a fresh PyPI install is `3.1.1`.",
    "Pin `==3.1.1` for the current published package.",
  ].join("\n");
  const telemetry = [
    "The current release is 3.1.1, described above.",
    "## Published Python 3.1.1 and this tree",
  ].join("\n");
  const result = checkPublishedPython(installation, telemetry);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /stale 3\.1\.1|is not 3\.1\.2/);
});

test("negative: installation that prints the unpublished tree version fails", () => {
  const installation = read("docs/products/optics/INSTALLATION.md") + `\nSource version \`${TREE_PY}\`.\n`;
  const result = checkPublishedPython(installation, read("docs/products/optics/TELEMETRY.md"));
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), new RegExp(`docs print unpublished ${TREE_PY.replace(/\./g, "\\.")}`));
});

test("CLI README directory version matches packages/vantio-cli/package.json", () => {
  const version = JSON.parse(read("packages/vantio-cli/package.json")).version;
  const result = checkDirectoryVersionSentence(
    read("packages/vantio-cli/README.md"),
    version,
  );
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a 0.3.26 directory sentence fails when package.json is 0.3.27", () => {
  const result = checkDirectoryVersionSentence(
    "This directory's `package.json` is 0.3.26.",
    "0.3.27",
  );
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /0\.3\.26/);
});

test("public copy files avoid enforcement and protection wording", () => {
  for (const rel of PUBLIC_COPY_FILES) {
    const result = checkForbiddenPublicCopy(rel);
    assert.equal(result.ok, true, result.errors.join("\n"));
  }
});

test("negative: forbidden wording in a public copy file is caught", () => {
  const result = checkForbiddenPublicCopy("packages/vantio-optics-mcp/src/server.js");
  assert.equal(result.ok, true, result.errors.join("\n"));
  const bad = read("packages/vantio-optics-mcp/src/server.js") + "\nOptics would WOULD_BLOCK the call.\n";
  const errors = [];
  for (const pattern of FORBIDDEN_PUBLIC_PATTERNS) {
    if (pattern.test(bad)) errors.push(String(pattern));
  }
  assert.ok(errors.length > 0);
});
