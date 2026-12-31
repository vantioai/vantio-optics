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
const ROADMAP = /\(Roadmap\)/;
const ROADMAP_WORD = /\bRoadmap\b/;
const ROADMAP_NEAR = /(?:phantom engine|enterprise)[\s\S]{0,160}roadmap|roadmap[\s\S]{0,160}(?:phantom engine|enterprise)/i;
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
  if (ROADMAP.test(text)) problems.push(`${label}: packed copy still says (Roadmap)`);
  if (ROADMAP_WORD.test(text)) problems.push(`${label}: packed copy still says Roadmap`);
  if (ROADMAP_NEAR.test(text)) problems.push(`${label}: Roadmap wording near Phantom Engine or Enterprise`);
  if (PROVEN.test(text)) problems.push(`${label}: uses proven`);
  if (OLD_PIN.test(text)) problems.push(`${label}: install line pinned to an old version`);
  return problems;
}

const PACKED_TEXT = /\.(?:js|cjs|mjs|py|json|md|toml|d\.ts)$/;

/** Ticket IDs and Gate-as-verb in shipped source, including json, md, and toml. */
export function packedSourceProblems(text, label) {
  const problems = [];
  if (TICKET.test(text)) problems.push(`${label}: internal ticket id`);
  if (GATE_VERB.test(text) || /\bGate\b/.test(text)) problems.push(`${label}: Gate used as a verb or name`);
  if (ROADMAP.test(text)) problems.push(`${label}: packed copy still says (Roadmap)`);
  if (ROADMAP_WORD.test(text)) problems.push(`${label}: packed copy still says Roadmap`);
  if (ROADMAP_NEAR.test(text)) problems.push(`${label}: Roadmap wording near Phantom Engine or Enterprise`);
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

function packPython(dest) {
  execFileSync("python3", ["-m", "build", "--outdir", dest, pythonShippingRoot()], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const names = fs.readdirSync(dest);
  const sdist = names.find((name) => name.endsWith(".tar.gz"));
  const wheel = names.find((name) => name.endsWith(".whl"));
  if (!sdist || !wheel) throw new Error(`python build missing sdist or wheel: ${names.join(", ")}`);
  const sdistDir = fs.mkdtempSync(path.join(dest, "sdist-"));
  execFileSync("tar", ["-xzf", path.join(dest, sdist), "-C", sdistDir]);
  const wheelDir = fs.mkdtempSync(path.join(dest, "wheel-"));
  execFileSync("python3", ["-m", "zipfile", "-e", path.join(dest, wheel), wheelDir]);
  return { sdist: sdistDir, wheel: wheelDir };
}

function scanPackedTree(dir, label, problems) {
  for (const file of walkFiles(dir)) {
    if (!PACKED_TEXT.test(file) && !/(?:^|\/)(?:PKG-INFO|METADATA)$/.test(file)) continue;
    const rel = path.relative(dir, file);
    const text = fs.readFileSync(file, "utf8");
    problems.push(...packedSourceProblems(text, `${label}/${rel}`));
    if (OLD_PIN.test(text)) problems.push(`${label}/${rel}: install line pinned to an old version`);
  }
}

const ROADMAP_SOURCE = [
  ...SHIPPED_COPY,
  "CHANGELOG.md",
  "docs/release-notes/0.5.0.md",
  "docs/products/optics/README.md",
  "docs/products/optics/USER-MANUAL.md",
  "docs/products/optics/SUPPORTED-PATHS.md",
  "docs/products/optics/CHANGELOG-GUIDE.md",
  "docs/products/optics/llms.txt",
  "docs/products/optics/llms-full.txt",
  "docs/framework-integrations.md",
  "docs/observe-only.md",
  "docs/optics-mcp.md",
  "examples/adapters/langchain-js/README.md",
  "examples/adapters/llamaindex-py/README.md",
  "extensions/vantio-optics/extension.js",
];

test("shipped package copy has no ticket IDs, Gate name, or HTML comments", () => {
  const problems = [];
  for (const rel of SHIPPED_COPY) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    problems.push(...packageCopyProblems(text, rel));
  }
  assert.deepEqual(problems, []);
});

test("source copy has no Roadmap wording near Phantom Engine or Enterprise", () => {
  const problems = [];
  for (const rel of ROADMAP_SOURCE) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    if (ROADMAP_NEAR.test(text)) problems.push(`${rel}: Roadmap wording near Phantom Engine or Enterprise`);
    if (SHIPPED_COPY.includes(rel) && ROADMAP_WORD.test(text)) {
      problems.push(`${rel}: packed copy still says Roadmap`);
    }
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

test("packed npm tarballs, sdist, and wheel have no ticket IDs, Gate verb, or Roadmap wording", (t) => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "package-copy-src-"));
  t.after(() => fs.rmSync(dest, { recursive: true, force: true }));
  const problems = [];
  for (const pkg of ["vantio-cli", "vantio-agent-sdk", "vantio-optics-mcp"]) {
    scanPackedTree(packNpm(pkg, dest), pkg, problems);
  }
  const py = packPython(dest);
  scanPackedTree(py.sdist, "sdist", problems);
  scanPackedTree(py.wheel, "wheel", problems);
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
    [
      "README.md: packed copy still says (Roadmap)",
      "README.md: packed copy still says Roadmap",
      "README.md: Roadmap wording near Phantom Engine or Enterprise",
    ],
  );
  assert.deepEqual(
    packedCopyProblems("[vantio.ai/phantom-engine](https://vantio.ai/phantom-engine) (Roadmap)", "README.md"),
    [
      "README.md: packed copy still says (Roadmap)",
      "README.md: packed copy still says Roadmap",
    ],
  );
  assert.deepEqual(
    packedCopyProblems("Phantom Engine and Enterprise are labelled Roadmap.", "CHANGELOG.md"),
    [
      "CHANGELOG.md: packed copy still says Roadmap",
      "CHANGELOG.md: Roadmap wording near Phantom Engine or Enterprise",
    ],
  );
  assert.deepEqual(
    packedCopyProblems("Enterprise is roadmap.", "README.md"),
    ["README.md: Roadmap wording near Phantom Engine or Enterprise"],
  );
  assert.deepEqual(
    packedSourceProblems('export const HOST_ATTACH = "Roadmap";\n', "hostCopy.js"),
    ["hostCopy.js: packed copy still says Roadmap"],
  );
  assert.deepEqual(
    packedCopyProblems("| `VANTIO_UNMASK` | Roadmap, source only. |", "README.md"),
    ["README.md: packed copy still says Roadmap"],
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
    packedSourceProblems('{ "description": "Minor 1 (VAN-709)." }\n', "schemas/run-record.v3.json"),
    ["schemas/run-record.v3.json: internal ticket id"],
  );
  assert.deepEqual(
    packedSourceProblems('version = "3.2.0"  # VAN-729\n', "pyproject.toml"),
    ["pyproject.toml: internal ticket id"],
  );
  assert.deepEqual(
    packedSourceProblems("// undiciWrapDepth skips a second Gate.\n", "bin/interceptor.cjs"),
    ["bin/interceptor.cjs: Gate used as a verb or name"],
  );
});

test("negative: observe-only package copy with Early Access and current pins passes", () => {
  assert.deepEqual(
    packedCopyProblems(
      `${EARLY_ACCESS}\nnpm install -g @vantio/cli@0.5.0\npip install 'vantio-agent-sdk==3.2.0'\n`,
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
