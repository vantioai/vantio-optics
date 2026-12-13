// VAN-731: the docs-vs-source checks ported from vantio-open-core's docs
// release check. The first test runs them on this tree. The others copy the
// tree, break one binding, and expect that check to fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkDocsSource,
  envVarProblems,
  hostCatalogProblems,
  loadSpecs,
  packagingProblems,
  publicExportProblems,
  removedNameViolations,
  statusTokenProblems,
  supportedPathProblems,
} from "../scripts/docs-source-lib.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SKIP = new Set(["node_modules", ".git", "dist", "__pycache__", ".pytest_cache"]);

function copyTree() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "docs-source-"));
  const parts = ["README.md", "docs", "scripts", "packages", "extensions"];
  for (const part of parts) {
    fs.cpSync(path.join(repoRoot, part), path.join(dir, part), {
      recursive: true,
      filter: (src) => !SKIP.has(path.basename(src)),
    });
  }
  return dir;
}

function edit(dir, rel, fn) {
  const file = path.join(dir, rel);
  fs.writeFileSync(file, fn(fs.readFileSync(file, "utf8")));
}

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `expected one ${JSON.stringify(from)}`);
  return text.replace(from, to);
}

function joined(problems) {
  return problems.join("\n");
}

const fixture = copyTree();
const specs = loadSpecs(fixture);

function withEdit(rel, fn, check) {
  const file = path.join(fixture, rel);
  const before = fs.readFileSync(file, "utf8");
  try {
    edit(fixture, rel, fn);
    return check();
  } finally {
    fs.writeFileSync(file, before);
  }
}

test("this tree's docs match its source on every check", () => {
  const result = checkDocsSource(repoRoot);
  const failed = result.checks.filter((check) => !check.ok).map((check) => `${check.id}: ${joined(check.problems)}`);
  assert.deepEqual(failed, []);
  assert.deepEqual(result.checks.map((check) => check.id), [
    "public-exports-documented",
    "env-vars-documented",
    "status-tokens-documented",
    "supported-paths-match-catalogs",
    "public-packages-exclude-internal-docs",
  ]);
});

test("ci.yml runs the docs-source check in the JavaScript job", () => {
  const yml = fs.readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
  const job = yml.slice(yml.indexOf("lint-and-test-js:"), yml.indexOf("test-python:"));
  assert.match(job, /- name: Docs match the package source \(VAN-731\)\n\s+run: node scripts\/check_docs_source\.mjs\n/);
});

test("the fixture copy passes before any edit", () => {
  assert.deepEqual(publicExportProblems(fixture, specs.exports), []);
  assert.deepEqual(envVarProblems(fixture, specs.env), []);
  assert.deepEqual(statusTokenProblems(fixture, specs.status), []);
  assert.deepEqual(supportedPathProblems(fixture, specs.paths), []);
  assert.deepEqual(hostCatalogProblems(fixture, specs.hosts), []);
  assert.deepEqual(packagingProblems(fixture, specs.packaging, () => ["package.json", "README.md"]), []);
});

// ---------------------------------------------------------------- exports

test("exports: a new Node export fails until the spec and README name it", () => {
  const problems = withEdit("packages/vantio-agent-sdk/src/index.ts", (t) => `${t}\nexport function newThing(): void {}\n`, () =>
    publicExportProblems(fixture, specs.exports));
  assert.match(joined(problems), /node-sdk exports drifted; missing \[\] unexpected \[newThing\]/);
});

test("exports: a Python name dropped from __all__ fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk-py/vantio/__init__.py", (t) => replaceOnce(t, '    "VantioContext",\n', ""), () =>
    publicExportProblems(fixture, specs.exports));
  assert.match(joined(problems), /python-sdk exports drifted; missing \[VantioContext\]/);
});

test("exports: a name missing from its package README fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk/README.md", (t) => t.replaceAll("getCurrentContext", "getContextNow"), () =>
    publicExportProblems(fixture, specs.exports));
  assert.match(joined(problems), /node-sdk export getCurrentContext is not in packages\/vantio-agent-sdk\/README\.md/);
});

test("exports: a removed name in current docs fails; under a migration heading it passes", () => {
  const rel = "docs/products/optics/QUICKSTART.md";
  const current = withEdit(rel, (t) => `${t}\nUse VantioSession here.\n`, () => publicExportProblems(fixture, specs.exports));
  assert.match(joined(current), /QUICKSTART\.md names removed VantioSession outside a historical section/);
  const history = withEdit(rel, (t) => `${t}\n## Upgrade from Python v2\n\nVantioSession is gone.\n`, () =>
    publicExportProblems(fixture, specs.exports));
  assert.deepEqual(history, []);
});

test("exports: a `#` line inside fenced code does not open a historical section", () => {
  const md = "## Current API\n\n```python\n# v2 removed\nVantioSession()\n```\n";
  assert.deepEqual(removedNameViolations(md, ["VantioSession"], specs.exports.historical_heading), ["VantioSession"]);
  const ok = "## Removed in v3\n\n```python\n# example\nVantioSession()\n```\n";
  assert.deepEqual(removedNameViolations(ok, ["VantioSession"], specs.exports.historical_heading), []);
});

// ---------------------------------------------------------------- env vars

test("env: a new VANTIO_* read in runtime code fails until the catalog lists it", () => {
  const problems = withEdit("packages/vantio-cli/bin/optics-cx.cjs", (t) => `${t}\nconst x = process.env.VANTIO_NEW_SETTING;\n`, () =>
    envVarProblems(fixture, specs.env));
  assert.match(joined(problems), /runtime env vars missing from catalog: VANTIO_NEW_SETTING/);
});

test("env: a name read through os.getenv in Python is found", () => {
  const problems = withEdit("packages/vantio-agent-sdk-py/vantio/_mask.py", (t) => `${t}\n_X = os.getenv("VANTIO_PY_ONLY")\n`, () =>
    envVarProblems(fixture, specs.env));
  assert.match(joined(problems), /runtime env vars missing from catalog: VANTIO_PY_ONLY/);
});

test("env: a catalog name the code no longer reads fails", () => {
  const spec = structuredClone(specs.env);
  spec.vars.push({ name: "VANTIO_NOT_READ", audience: "internal", reason: "test" });
  assert.match(joined(envVarProblems(fixture, spec)), /catalog names not read in runtime code: VANTIO_NOT_READ/);
});

test("env: a public name missing from its doc fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk/README.md", (t) => t.replaceAll("VANTIO_IDENTITY", "VANTIO_IDENT"), () =>
    envVarProblems(fixture, specs.env));
  assert.match(joined(problems), /VANTIO_IDENTITY is not documented in packages\/vantio-agent-sdk\/README\.md/);
});

test("env: an internal or removed name needs a reason, and audiences are closed", () => {
  const spec = structuredClone(specs.env);
  spec.vars.find((item) => item.name === "VANTIO_SOAK_LOCAL").reason = " ";
  spec.vars.find((item) => item.name === "VANTIO_MCP_MODE").reason = "";
  spec.vars.find((item) => item.name === "VANTIO_JSON").audience = "secret";
  const text = joined(envVarProblems(fixture, spec));
  assert.match(text, /VANTIO_SOAK_LOCAL internal var needs a reason/);
  assert.match(text, /VANTIO_MCP_MODE removed var needs a reason/);
  assert.match(text, /VANTIO_JSON has unknown audience secret/);
});

// ---------------------------------------------------------------- status tokens

test("status: a new display token fails until the doc and spec carry it", () => {
  const problems = withEdit("packages/vantio-cli/bin/optics-cx.cjs", (t) => replaceOnce(t, '  "SUCCESS",\n]);', '  "SUCCESS",\n  "ALLOWED",\n]);'), () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /display tokens drifted; missing \[\] unexpected \[ALLOWED\]/);
});

test("status: a token missing from the status doc fails", () => {
  const problems = withEdit("docs/products/optics/STATUS-AND-OUTCOMES.md", (t) => t.replaceAll("OPTICS_ERROR", "OPTICSERROR"), () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /display token OPTICS_ERROR is not in docs\/products\/optics\/STATUS-AND-OUTCOMES\.md/);
});

test("status: a new --json schema id fails until the doc names it", () => {
  const problems = withEdit("packages/vantio-cli/bin/optics-cx.cjs", (t) => replaceOnce(t, '"vantio.optics.cli.v1"', '"vantio.optics.cli.v2"'), () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /CLI_SCHEMA in packages\/vantio-cli\/bin\/optics-cx\.cjs is not vantio\.optics\.cli\.v1/);
});

test("status: source that writes a status outside the vocabulary fails", () => {
  const problems = withEdit("packages/vantio-optics-mcp/src/runs.js", (t) => `${t}\nconst row = { optics_status: "ALLOWED" };\n`, () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /packages\/vantio-optics-mcp\/src\/runs\.js writes status ALLOWED, not a display token/);
});

test("status: an action token missing from the Node SDK README fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk/README.md", (t) => t.replaceAll("ENFORCEMENT_GAP", "GAP"), () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /action token ENFORCEMENT_GAP is not in packages\/vantio-agent-sdk\/README\.md/);
});

test("status: an example action_taken outside VantioActionTaken fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk/src/index.ts", (t) => replaceOnce(t, ' *     action_taken: "OBSERVED",', ' *     action_taken: "SEVERED",'), () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /index\.ts uses action_taken SEVERED, not a VantioActionTaken value/);
});

test("status: a changed VantioActionTaken union fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk/src/index.ts", (t) => replaceOnce(t, '  | "ENFORCEMENT_GAP"\n', ""), () =>
    statusTokenProblems(fixture, specs.status));
  assert.match(joined(problems), /action tokens drifted; missing \[ENFORCEMENT_GAP\]/);
});

// ---------------------------------------------------------------- supported paths and hosts

test("paths: a doc phrase that is gone fails", () => {
  const problems = withEdit("docs/products/optics/NODE-GUIDE.md", (t) => replaceOnce(t, "bytes after `undici.upgrade` / CONNECT", "upgraded bytes"), () =>
    supportedPathProblems(fixture, specs.paths));
  assert.match(joined(problems), /node-undici-upgrade doc phrase missing in docs\/products\/optics\/NODE-GUIDE\.md/);
});

test("paths: a source needle that is gone fails", () => {
  const problems = withEdit("packages/vantio-cli/bin/python-wrap/sitecustomize.py", (t) => replaceOnce(t, "Python wrap needs vantio-agent-sdk on this interpreter.", "Install the SDK."), () =>
    supportedPathProblems(fixture, specs.paths));
  assert.match(joined(problems), /python-sdk-required source needle missing/);
  assert.match(joined(problems), /python-without-sdk source needle missing/);
});

test("paths: a needle that only starts a longer path clause fails", () => {
  const spec = structuredClone(specs.paths);
  spec.paths.find((item) => item.id === "node-http").source_needle = "http/https.request";
  assert.match(joined(supportedPathProblems(fixture, spec)), /node-http source needle is a prefix/);
});

test("hosts: a host added to one catalog only fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk-py/vantio/_http_observe.py", (t) => replaceOnce(t, '    "integrate.api.nvidia.com",\n', '    "integrate.api.nvidia.com",\n    "api.example-llm.test",\n'), () =>
    hostCatalogProblems(fixture, specs.hosts));
  assert.match(joined(problems), /python-observe host catalog drifted; missing \[\] unexpected \[api\.example-llm\.test\]/);
});

test("hosts: a host missing from the supported-paths doc fails", () => {
  const problems = withEdit("docs/products/optics/SUPPORTED-PATHS.md", (t) => replaceOnce(t, "`ollama.com`, ", ""), () =>
    hostCatalogProblems(fixture, specs.hosts));
  assert.match(joined(problems), /host ollama\.com is not listed in docs\/products\/optics\/SUPPORTED-PATHS\.md/);
});

// ---------------------------------------------------------------- packaging

test("packaging: an npm pack list with internal or customer docs fails", () => {
  const packed = (dir) => (dir.endsWith("vantio-cli") ? ["bin/vantio.js", "docs/internal/notes.md", "PRIVATE-MANUAL.md", "../outside.js"] : ["README.md"]);
  const text = joined(packagingProblems(fixture, specs.packaging, packed));
  assert.match(text, /cli: .*docs\/internal\/notes\.md matches docs\/internal\//);
  assert.match(text, /PRIVATE-MANUAL\.md matches PRIVATE-MANUAL/);
  assert.match(text, /\.\.\/outside\.js escapes the package/);
});

test("packaging: an npm pack that fails or lists nothing fails", () => {
  const broken = () => {
    throw new Error("pack broke");
  };
  assert.match(joined(packagingProblems(fixture, specs.packaging, broken)), /cli: npm pack failed: pack broke/);
  assert.match(joined(packagingProblems(fixture, specs.packaging, () => [])), /node-sdk: npm pack listed no files/);
});

test("packaging: a denied file in the Python package tree fails", () => {
  const extra = path.join(fixture, "packages/vantio-agent-sdk-py/LEAVE_ENGINEERING_GAP.md");
  fs.writeFileSync(extra, "internal\n");
  try {
    const text = joined(packagingProblems(fixture, specs.packaging, () => ["README.md"]));
    assert.match(text, /python-sdk: LEAVE_ENGINEERING_GAP\.md matches LEAVE_ENGINEERING_GAP\.md/);
  } finally {
    fs.rmSync(extra);
  }
});

test("packaging: a changed wheel package list fails", () => {
  const problems = withEdit("packages/vantio-agent-sdk-py/pyproject.toml", (t) => replaceOnce(t, 'packages = ["vantio"]', 'packages = ["vantio", "tests"]'), () =>
    packagingProblems(fixture, specs.packaging, () => ["README.md"]));
  assert.match(joined(problems), /python-sdk wheel packages \[vantio, tests\] != \[vantio\]/);
});

test("the check script exits 1 and names the check on a broken tree", async () => {
  const { spawnSync } = await import("node:child_process");
  const ok = spawnSync(process.execPath, [path.join(repoRoot, "scripts", "check_docs_source.mjs")], { encoding: "utf8" });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  const script = path.join(fixture, "scripts", "check_docs_source.mjs");
  const bad = withEdit("packages/vantio-agent-sdk/README.md", (t) => t.replaceAll("VANTIO_IDENTITY", "VANTIO_IDENT"), () =>
    spawnSync(process.execPath, [script], { encoding: "utf8" }));
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /FAIL env-vars-documented\n\s+VANTIO_IDENTITY is not documented/);
});

test.after(() => {
  fs.rmSync(fixture, { recursive: true, force: true });
});
