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

function checkPublishedPython(installation, telemetry, sourceVersion) {
  const errors = [];
  if (!installation.includes("| Public version | `3.1.2` (current PyPI release) |")) {
    errors.push("INSTALLATION public version is not 3.1.2");
  }
  if (!installation.includes(`| Source in this commit | \`${sourceVersion}\` |`)) {
    errors.push("INSTALLATION source version does not match pyproject");
  }
  if (!installation.includes("| Interpreter | Python `>=3.10` |")) {
    errors.push("INSTALLATION dropped Python >=3.10");
  }
  if (!installation.includes("The printed version on a fresh PyPI install is `3.1.2`.")) {
    errors.push("INSTALLATION printed PyPI version is not 3.1.2");
  }
  if (!installation.includes(`\`vantio.__version__\` is \`${sourceVersion}\``)) {
    errors.push("INSTALLATION git-tree version does not match pyproject");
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
  if (!line.includes("Optics records destination, process, size, and timing.")) {
    errors.push("opening does not say what Optics records");
  }
  if (!line.endsWith("Phantom Engine is in development.")) {
    errors.push("opening does not say Phantom Engine is in development");
  }
  if (/enforce|phantom-engine|supported calls/i.test(line)) {
    errors.push("opening keeps enforcement wording, a phantom-engine link, or supported calls");
  }
  return { ok: errors.length === 0, errors };
}

function pyprojectVersion() {
  const match = read("packages/vantio-agent-sdk-py/pyproject.toml").match(
    /^version = "([^"]+)"/m,
  );
  assert.ok(match, "pyproject version");
  return match[1];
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

test("root README line 7 says Phantom Engine is in development", () => {
  const line = read("README.md").split("\n")[6];
  const result = checkOpeningRecord(line);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: enforcement wording and a phantom-engine link fail the line 7 check", () => {
  const bad = "Optics records destination, process, size, and timing for supported calls. When you need enforcement on Linux systems you enroll, pair Optics with [Phantom Engine](https://vantio.ai/phantom-engine).";
  const result = checkOpeningRecord(bad);
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /enforcement wording|phantom-engine|supported calls/);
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

test("installation and telemetry name PyPI 3.1.2 and this commit's source version", () => {
  const result = checkPublishedPython(
    read("docs/products/optics/INSTALLATION.md"),
    read("docs/products/optics/TELEMETRY.md"),
    pyprojectVersion(),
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
  const result = checkPublishedPython(installation, telemetry, "3.1.3");
  assert.equal(result.ok, false);
  assert.match(result.errors.join("\n"), /stale 3\.1\.1|is not 3\.1\.2/);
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
