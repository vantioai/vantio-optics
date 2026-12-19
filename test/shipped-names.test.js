// VAN-582: retired product names stay out of shipped package files.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ALLOW, PENDING, SHIPPED, checkShippedNames, report } from "../scripts/check_shipped_names.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CLEAN = "packages/vantio-agent-sdk-py/vantio/sdk.py";
const CLI_SRC = "packages/vantio-cli/bin/vantio.js";
const PENDING_FILE = "packages/vantio-optics-mcp/src/server.js";
const ALLOWED_FILE = Object.keys(ALLOW)[0];
const SIGHT = ["Sight", "Loop"].join(" ");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "shipped-names-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const entry of SHIPPED) {
    fs.cpSync(path.join(repoRoot, entry), path.join(root, entry), {
      recursive: true,
      filter: (src) => !/node_modules|__pycache__/.test(src),
    });
  }
  return root;
}

function append(root, relative, text) {
  fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
  fs.appendFileSync(path.join(root, relative), text);
  return fs.readFileSync(path.join(root, relative), "utf8").split(/\r?\n/).length - 1;
}

test("this checkout has no hit outside the pending limits", () => {
  const { code, text } = report(checkShippedNames(repoRoot));
  assert.equal(code, 0, text);
  assert.match(text, /hits=0 cannot_run=0/);
});

test("the Python SDK docstrings no longer name the retired loop", () => {
  for (const rel of ["__init__.py", "sdk.py", "_http_observe.py"]) {
    const head = fs.readFileSync(path.join(repoRoot, "packages/vantio-agent-sdk-py/vantio", rel), "utf8").slice(0, 400);
    assert.doesNotMatch(head, /sight[\s_-]*loop/i, rel);
  }
});

test("mutation: restoring the old Python SDK docstring fails", (t) => {
  const root = fixture(t);
  const rel = "packages/vantio-agent-sdk-py/vantio/__init__.py";
  const file = path.join(root, rel);
  const lines = fs.readFileSync(file, "utf8").split("\n");
  lines[1] = `Vantio Optics Python SDK — ${SIGHT} observe via shield().`;
  fs.writeFileSync(file, lines.join("\n"));
  const { code, text } = report(checkShippedNames(root));
  assert.equal(code, 1, text);
  assert.match(text, new RegExp(`FAIL ${rel}:2: sight-loop`));
});

for (const word of [SIGHT, "sight-loop", "SIGHT_LOOP", "sightloop"]) {
  test(`the loop name fails in a clean file: ${word}`, (t) => {
    const root = fixture(t);
    const line = append(root, CLEAN, `\n# ${word} observe\n`);
    const { code, text } = report(checkShippedNames(root));
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`FAIL ${CLEAN}:${line}: sight-loop`));
  });
}

for (const word of ["Shadow AI Discover", "shadow-ai-discover", "Shadow  AI discover"]) {
  test(`the discover name fails: ${word}`, (t) => {
    const root = fixture(t);
    const line = append(root, CLI_SRC, `\n// Fleet-wide ${word}.\n`);
    const { code, text } = report(checkShippedNames(root));
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`FAIL ${CLI_SRC}:${line}: shadow-ai-discover`));
  });
}

for (const phrase of [
  "Observe, Enforce, and Control in one purchase",
  "Phantom Engine covers both Enforce and Control.",
  "| Block by hostname | Phantom Engine (Enforce) |",
  "Upgrade to the Enforce tier.",
  'plane: "Observe + Enforce + Control",',
  'plane: "Enforce",',
]) {
  test(`Enforce as a product name fails: ${phrase}`, (t) => {
    const root = fixture(t);
    const line = append(root, CLEAN, `\n# ${phrase}\n`);
    const { code, text } = report(checkShippedNames(root));
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`FAIL ${CLEAN}:${line}: enforce-product`));
  });
}

test("negative: the enforce mode, the flag and plain observe wording pass", (t) => {
  const root = fixture(t);
  append(
    root,
    CLI_SRC,
    [
      "",
      '// Enforce must not throw into the workload. mode === "enforce".',
      "// --mcp-enforce is a flag. Optics observes only; it does not block or enforce.",
      "// Optics: see what your AI agents send. Local, metadata only.",
      "// Phantom Engine is Roadmap (NOT_PROVEN). Shadow AI is a category; discover is a command.",
      "",
    ].join("\n"),
  );
  const { code, text } = report(checkShippedNames(root));
  assert.equal(code, 0, text);
});

test("a new file under a shipped directory is checked", (t) => {
  const root = fixture(t);
  const rel = "packages/vantio-optics-mcp/src/extra.js";
  append(root, rel, "// Read-only observe.\n");
  let result = report(checkShippedNames(root));
  assert.equal(result.code, 0, result.text);
  append(root, rel, `export const workflow = "${SIGHT}";\n`);
  result = report(checkShippedNames(root));
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, new RegExp(`FAIL ${rel}:2: sight-loop`));
});

test("the stored workflow value passes only in its own file", (t) => {
  const root = fixture(t);
  const kept = ALLOW[ALLOWED_FILE][0];
  append(root, ALLOWED_FILE, `\n# ${kept}\n`);
  let result = report(checkShippedNames(root));
  assert.equal(result.code, 0, result.text);
  const line = append(root, CLEAN, `\n# ${kept}\n`);
  result = report(checkShippedNames(root));
  assert.equal(result.code, 1, result.text);
  assert.match(result.text, new RegExp(`FAIL ${CLEAN}:${line}: sight-loop`));
});

test("other text on an allowed line still counts", (t) => {
  const root = fixture(t);
  const kept = ALLOW[ALLOWED_FILE][0];
  const line = append(root, ALLOWED_FILE, `\n# ${kept} for the ${SIGHT}\n`);
  const { code, text } = report(checkShippedNames(root));
  assert.equal(code, 1, text);
  assert.match(text, new RegExp(`FAIL ${ALLOWED_FILE}:${line}: sight-loop`));
});

// PENDING is empty in this checkout, so the limit is passed in (VAN-611).
test("a pending file fails once it has more hits than its limit", (t) => {
  const root = fixture(t);
  append(root, PENDING_FILE, `\n// ${SIGHT}\n// ${SIGHT}\n`);
  const { code, text } = report(checkShippedNames(root, { pending: { [PENDING_FILE]: 1 } }));
  assert.equal(code, 1, text);
  assert.match(text, new RegExp(`FAIL ${PENDING_FILE}:\\d+: sight-loop`));
});

test("a pending file with no more hits than its limit passes", (t) => {
  const root = fixture(t);
  append(root, PENDING_FILE, `\n// ${SIGHT}\n`);
  assert.equal(report(checkShippedNames(root, { pending: { [PENDING_FILE]: 1 } })).code, 0);
  assert.equal(report(checkShippedNames(root)).code, 1, "negative: with no limit the same hit fails");
});

test("with no pending limits every remaining hit fails", (t) => {
  const root = fixture(t);
  const { code, text } = report(checkShippedNames(root, { pending: {} }));
  assert.notEqual(code, 2, text);
  const files = new Set([...text.matchAll(/^FAIL ([^:]+):/gm)].map((m) => m[1]));
  for (const f of files) assert.ok(f in PENDING, `${f} has a hit and is not pending`);
});

test("a missing shipped path cannot run", (t) => {
  const root = fixture(t);
  fs.rmSync(path.join(root, "packages/vantio-optics-mcp/server.json"));
  const { code, text } = report(checkShippedNames(root));
  assert.equal(code, 2, text);
  assert.match(text, /cannot run: packages\/vantio-optics-mcp\/server\.json: missing/);
});

test("binary files under a shipped directory are skipped", (t) => {
  const root = fixture(t);
  const rel = "packages/vantio-cli/bin/blob.bin";
  fs.writeFileSync(path.join(root, rel), Buffer.concat([Buffer.from([0, 1, 2]), Buffer.from(SIGHT)]));
  const { code, text } = report(checkShippedNames(root));
  assert.equal(code, 0, text);
});

test("VAN-729: the Python CHANGELOG that the sdist ships is checked", (t) => {
  const rel = "packages/vantio-agent-sdk-py/CHANGELOG.md";
  assert.ok(SHIPPED.includes(rel), "SHIPPED lists the Python CHANGELOG");
  const root = fixture(t);
  const line = append(root, rel, "> internal name for the Enforce function set inside Phantom Engine\n");
  const { code, text } = report(checkShippedNames(root));
  assert.equal(code, 1, text);
  assert.match(text, new RegExp(`FAIL ${rel}:${line}: enforce-product`));
});
