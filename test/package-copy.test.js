// First-publish copy: shipped package README and changelog text stays plain
// English, with no internal ticket IDs, no retired Gate product name, and no
// reviewer HTML comments. Packed artifacts also keep Phantom Engine wording,
// install pins, CLI comments, and shipped source comments in that same shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const SHIPPED_COPY = [
  "packages/vantio-cli/README.md",
  "packages/vantio-agent-sdk/README.md",
  "packages/vantio-optics-mcp/README.md",
  "packages/vantio-agent-sdk-py/README.md",
  "packages/vantio-agent-sdk-py/CHANGELOG.md",
];

const TICKET = /\bVAN-\d+\b/;
const GATE = /\bGate\b/;
const REVIEW_COMMENT = /<!--[\s\S]*?-->/;
const ROADMAP_PE = /in development \(Roadmap\)|in development, Roadmap/;
const PROVEN = /\bproven\b/i;
const OLD_PIN = /@vantio\/cli@0\.3\.27|@vantio\/agent-sdk@0\.2\.4|@vantio\/optics-mcp@0\.1\.2|vantio-agent-sdk==3\.1\.2/;
const GATE_VERB = /\b(?:does not Gate|second Gate|Gate already|Gate the|Gate event)\b/;
const EARLY_ACCESS = "Phantom Engine is Early Access.";
const LAB_LINE =
  "Phantom Engine is Early Access. In a lab test on Ubuntu 24.04, Phantom Engine blocked a file from being opened.";

const PACKED_README = {
  "vantio-cli": "README.md",
  "vantio-agent-sdk": "README.md",
  "vantio-optics-mcp": "README.md",
};

const PYTHON_METADATA = [
  "README.md",
  "CHANGELOG.md",
  "pyproject.toml",
  "vantio/sdk.py",
];

/** Problems in one shipped copy file. */
export function packageCopyProblems(text, label) {
  const problems = [];
  if (TICKET.test(text)) problems.push(`${label}: internal ticket id`);
  if (GATE.test(text)) problems.push(`${label}: retired Gate product name`);
  if (REVIEW_COMMENT.test(text)) problems.push(`${label}: HTML comment`);
  return problems;
}

/** Packed README / Python metadata wording and install pins. */
export function packedCopyProblems(text, label) {
  const problems = packageCopyProblems(text, label);
  if (ROADMAP_PE.test(text)) problems.push(`${label}: Phantom Engine still called in development (Roadmap)`);
  if (PROVEN.test(text)) problems.push(`${label}: uses proven`);
  if (OLD_PIN.test(text)) problems.push(`${label}: install line pinned to an old version`);
  return problems;
}

/** Ticket IDs and Gate-as-verb in shipped CLI / MCP source comments. */
export function packedSourceProblems(text, label) {
  const problems = [];
  if (TICKET.test(text)) problems.push(`${label}: internal ticket id`);
  if (GATE_VERB.test(text) || /\bGate\b/.test(text)) problems.push(`${label}: Gate used as a verb or name`);
  if (ROADMAP_PE.test(text)) problems.push(`${label}: Phantom Engine still called in development (Roadmap)`);
  if (PROVEN.test(text)) problems.push(`${label}: uses proven`);
  return problems;
}

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

function packNpm(pkg, dest) {
  const out = execFileSync("npm", ["pack", "--silent", "--pack-destination", dest], {
    cwd: path.join(root, "packages", pkg),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
  }).trim().split("\n").pop();
  const tgz = path.join(dest, out);
  const extract = fs.mkdtempSync(path.join(dest, `${pkg}-`));
  execFileSync("tar", ["-xzf", tgz, "-C", extract]);
  return path.join(extract, "package");
}

function pythonShippingRoot() {
  return path.join(root, "packages", "vantio-agent-sdk-py");
}

test("shipped package copy has no ticket IDs, Gate name, or HTML comments", () => {
  const problems = [];
  for (const rel of SHIPPED_COPY) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    problems.push(...packageCopyProblems(text, rel));
  }
  assert.deepEqual(problems, []);
});

test("packed READMEs and Python metadata use Early Access, current pins, and no proven", (t) => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "package-copy-pack-"));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  const problems = [];
  for (const pkg of Object.keys(PACKED_README)) {
    const packed = packNpm(pkg, dest);
    const readme = fs.readFileSync(path.join(packed, PACKED_README[pkg]), "utf8");
    problems.push(...packedCopyProblems(readme, `${pkg}/README.md`));
    if (pkg !== "vantio-cli" && !readme.includes(EARLY_ACCESS) && /Phantom Engine/.test(readme)) {
      problems.push(`${pkg}/README.md: Phantom Engine copy does not say Early Access`);
    }
  }
  const py = pythonShippingRoot();
  for (const rel of PYTHON_METADATA) {
    const text = fs.readFileSync(path.join(py, rel), "utf8");
    problems.push(...packedCopyProblems(text, `vantio-agent-sdk-py/${rel}`));
  }
  const pyReadme = fs.readFileSync(path.join(py, "README.md"), "utf8");
  if (!pyReadme.includes(EARLY_ACCESS)) {
    problems.push("vantio-agent-sdk-py/README.md: missing Early Access line");
  }
  assert.deepEqual(problems, []);
});

test("packed CLI and MCP source comments have no ticket IDs or Gate verb", (t) => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "package-copy-src-"));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  const problems = [];
  for (const pkg of ["vantio-cli", "vantio-optics-mcp"]) {
    const packed = packNpm(pkg, dest);
    for (const file of walkFiles(packed)) {
      if (!/\.(?:js|cjs|mjs|py)$/.test(file)) continue;
      const rel = path.relative(packed, file);
      const text = fs.readFileSync(file, "utf8");
      problems.push(...packedSourceProblems(text, `${pkg}/${rel}`));
    }
  }
  assert.deepEqual(problems, []);
});

test("negative: a ticket ID, Gate name, or HTML comment is reported", () => {
  assert.deepEqual(
    packageCopyProblems("See VAN-583 for the wording.", "fixture.md"),
    ["fixture.md: internal ticket id"],
  );
  assert.deepEqual(
    packageCopyProblems("Upgrade path to Gate.", "fixture.md"),
    ["fixture.md: retired Gate product name"],
  );
  assert.deepEqual(
    packageCopyProblems("<!-- needs review -->\nOptics records calls.", "fixture.md"),
    ["fixture.md: HTML comment"],
  );
});

test("negative: Roadmap wording, old pins, proven, Gate verb, and ticket IDs in packed copy are reported", () => {
  assert.deepEqual(
    packedCopyProblems("Phantom Engine is in development (Roadmap).", "README.md"),
    ["README.md: Phantom Engine still called in development (Roadmap)"],
  );
  assert.deepEqual(
    packedCopyProblems("npm install -g @vantio/cli@0.3.27", "README.md"),
    ["README.md: install line pinned to an old version"],
  );
  assert.deepEqual(
    packedCopyProblems("This control was proven in the lab.", "README.md"),
    ["README.md: uses proven"],
  );
  assert.deepEqual(
    packedSourceProblems("// VAN-641: keep the token\n", "bin/optics-cx.cjs"),
    ["bin/optics-cx.cjs: internal ticket id"],
  );
  assert.deepEqual(
    packedSourceProblems("// undiciWrapDepth skips a second Gate.\n", "bin/interceptor.cjs"),
    ["bin/interceptor.cjs: Gate used as a verb or name"],
  );
});

test("negative: observe-only package copy with Early Access and current pins passes", () => {
  assert.deepEqual(
    packedCopyProblems(
      `${EARLY_ACCESS}\nnpm install -g @vantio/cli@0.4.0\npip install 'vantio-agent-sdk==3.2.0'\n`,
      "ok.md",
    ),
    [],
  );
  assert.deepEqual(
    packedSourceProblems("// skips a second wrap of the same call.\n", "ok.cjs"),
    [],
  );
  assert.equal(LAB_LINE.includes("proven"), false);
});
