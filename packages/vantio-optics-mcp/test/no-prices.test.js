// VAN-383, option A: no prices in the MCP tools or the editor extension,
// and no present-tense Phantom Engine claim.
// They point to https://vantio.ai/pricing and "Contact Vantio" instead, and
// Phantom Engine is labelled Roadmap, not described as enforcing today.
// Scanned product files also reject "Sight Loop" and, in open-core, the
// gate-mcp policy and server sources. vantio-optics has no gate-mcp package.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpticsMcpServer } from "../src/server.js";
import { proveMarkdown, UPGRADE_PATH } from "../src/runs.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..", "..");
const EXTENSION = join(REPO_ROOT, "extensions", "vantio-optics", "extension.js");
const PRICING_URL = "https://vantio.ai/pricing";
const PRICING_SENTENCE = `See current pricing at ${PRICING_URL}`;

// A price is "$" then a digit (spaces allowed between). "Talk to sales" is retired
// in any case. "Sight Loop" is retired in any case. The stored key sight_loop is not that phrase.
function forbiddenHits(text) {
  const hits = [];
  const price = /\$\s*\d[\d,.]*/.exec(text);
  if (price) hits.push(`price ${price[0]}`);
  if (/talk\s+to\s+sales/i.test(text)) hits.push("talk to sales");
  if (/sight(?:\s+|-)+loop/i.test(text)) hits.push("Sight Loop");
  return hits;
}

function assertClean(text, where) {
  assert.deepEqual(
    forbiddenHits(text),
    [],
    `${where} must not show a price, "talk to sales", or "Sight Loop"`,
  );
}

function jsFilesUnder(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) jsFilesUnder(path, out);
    else if (entry.isFile() && entry.name.endsWith(".js")) out.push(path);
  }
  return out;
}

// Product files this guard scans. gate-mcp is open-core only; skip it when absent.
function scannedProductFiles() {
  const mcp = join(REPO_ROOT, "packages", "vantio-optics-mcp");
  const files = [
    ...jsFilesUnder(join(mcp, "src")),
    EXTENSION,
    join(mcp, "package.json"),
    join(mcp, "README.md"),
    join(mcp, "server.json"),
    join(mcp, "bin", "vantio-optics-mcp.js"),
  ];
  const pyproject = join(REPO_ROOT, "packages", "vantio-agent-sdk-py", "pyproject.toml");
  if (existsSync(pyproject)) files.push(pyproject);
  for (const extra of [
    join(REPO_ROOT, "extensions", "vantio-optics", "package.json"),
    join(REPO_ROOT, "extensions", "vantio-optics", "README.md"),
    join(REPO_ROOT, "packages", "vantio-agent-sdk", "package.json"),
    join(REPO_ROOT, "integrations", "hooks", "README.md"),
  ]) {
    if (existsSync(extra)) files.push(extra);
  }
  const gate = join(REPO_ROOT, "packages", "vantio-gate-mcp");
  if (existsSync(gate)) {
    files.push(join(gate, "src", "policy.js"), join(gate, "src", "server.js"));
  }
  return files;
}

// Zach's rule: nothing may say Phantom Engine blocks, enforces, redacts or
// controls anything today. Any line that mentions Phantom Engine, other than
// the bare brand name, must label it Roadmap.
const BRAND_ONLY = /^\s*(brand: )?"?Vantio Phantom Engine"?,?\s*$/;
function claimHits(text) {
  const hits = [];
  for (const line of String(text).split("\n")) {
    if (/Observe,?\s+Enforce,?\s+(and\s+)?Control/i.test(line)) hits.push(`observe-enforce-control: ${line.trim()}`);
    if (/(requires|that is)\s+(Vantio\s+)?Phantom Engine/i.test(line)) hits.push(`requires/that is: ${line.trim()}`);
    if (/Phantom Engine\b[^.\n]{0,60}\b(blocks|enforces|redacts|controls|protects)\b/i.test(line)) hits.push(`present tense: ${line.trim()}`);
    if (/Phantom Engine/.test(line) && !BRAND_ONLY.test(line) && !/Roadmap/.test(line)) hits.push(`no Roadmap label: ${line.trim()}`);
  }
  return hits;
}

function strings(value, out = []) {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((v) => strings(v, out));
  else if (value && typeof value === "object") Object.values(value).forEach((v) => strings(v, out));
  return out;
}

function assertNoClaims(text, where) {
  assert.deepEqual(claimHits(text), [], `${where} must not say Phantom Engine works today`);
}

// One fixture run, so optics_get_run and optics_prove return a real report.
const home = mkdtempSync(join(tmpdir(), "vantio-van383-"));
mkdirSync(join(home, "runs"), { recursive: true });
const RUN = {
  vantio_run_log: "1",
  trace_id: "0xvan383",
  pid: 1,
  machine: "test",
  started_at: "2026-12-03T00:00:00.000Z",
  generated_at: "2026-12-03T00:00:01.000Z",
  duration_ms: 1000,
  cli_version: "0.3.0",
  calls: [{ hostname: "api.openai.com", action: "OBSERVED", bytes: 10, ts: "2026-12-03T00:00:00.500Z" }],
  summary: { total_calls: 1, total_bytes: 10, hosts: ["api.openai.com"] },
};
writeFileSync(join(home, "runs", "0xvan383.json"), JSON.stringify(RUN));
const savedHome = process.env.VANTIO_HOME;
process.env.VANTIO_HOME = home;
after(() => {
  if (savedHome === undefined) delete process.env.VANTIO_HOME;
  else process.env.VANTIO_HOME = savedHome;
  rmSync(home, { recursive: true, force: true });
});

async function everyToolOutput() {
  const server = createOpticsMcpServer();
  const tools = server._registeredTools;
  const out = {};
  for (const name of Object.keys(tools)) {
    const result = await tools[name].handler({ trace_id: "latest" });
    out[name] = { description: tools[name].description, text: result.content.map((c) => c.text).join("\n") };
  }
  return out;
}

// Loads extension.js with a stub `vscode` module and returns the text each command shows.
function extensionOutput() {
  const require = createRequire(import.meta.url);
  const Module = require("node:module");
  const handlers = new Map();
  const shown = [];
  const vscode = {
    window: {
      createOutputChannel: (title) => ({
        clear() {},
        appendLine(line) { shown.push({ title, line }); },
        show() {},
        dispose() {},
      }),
    },
    commands: { registerCommand: (id, fn) => { handlers.set(id, fn); return { dispose() {} }; } },
  };
  const original = Module._load;
  Module._load = function load(request, ...rest) {
    return request === "vscode" ? vscode : original.call(this, request, ...rest);
  };
  try {
    delete require.cache[require.resolve(EXTENSION)];
    const ext = require(EXTENSION);
    ext.activate({ subscriptions: [] });
  } finally {
    Module._load = original;
  }
  return { handlers, shown };
}

test("the price check flags a dollar digit, 'talk to sales', and Sight Loop (mutation case)", () => {
  assert.deepEqual(forbiddenHits("Phantom Engine ($799/node/mo)"), ["price $799"]);
  assert.deepEqual(forbiddenHits("$799"), ["price $799"]);
  assert.deepEqual(forbiddenHits("$ 75 / month"), ["price $ 75"]);
  assert.deepEqual(forbiddenHits("Enterprise (Talk to sales)"), ["talk to sales"]);
  assert.deepEqual(forbiddenHits("TALK TO SALES"), ["talk to sales"]);
  assert.deepEqual(forbiddenHits("Sight Loop"), ["Sight Loop"]);
  assert.deepEqual(forbiddenHits("see the sight loop"), ["Sight Loop"]);
  assert.deepEqual(forbiddenHits("sight-loop"), ["Sight Loop"]);
  assert.deepEqual(forbiddenHits(PRICING_SENTENCE), []);
  assert.deepEqual(forbiddenHits("Contact Vantio"), []);
  assert.deepEqual(forbiddenHits("template ${value}"), []);
  assert.deepEqual(forbiddenHits("workflow sight_loop"), []);
});

test("scanned product files have no dollar price, talk to sales, or Sight Loop", () => {
  const files = scannedProductFiles();
  assert.ok(files.some((file) => file.endsWith(join("src", "runs.js"))), "runs.js is scanned");
  assert.ok(files.some((file) => file.endsWith(join("src", "server.js"))), "optics server.js is scanned");
  assert.ok(files.includes(EXTENSION), "extension.js is scanned");
  const gate = join(REPO_ROOT, "packages", "vantio-gate-mcp");
  if (existsSync(gate)) {
    assert.ok(files.includes(join(gate, "src", "policy.js")), "gate policy.js is scanned");
    assert.ok(files.includes(join(gate, "src", "server.js")), "gate server.js is scanned");
  }
  assert.ok(files.some((file) => file.endsWith("package.json")), "package.json is scanned");
  assert.ok(files.some((file) => file.endsWith("server.json")), "server.json is scanned");
  assert.ok(files.some((file) => file.endsWith("vantio-optics-mcp.js")), "mcp bin is scanned");
  assert.ok(files.includes(join(REPO_ROOT, "extensions", "vantio-optics", "package.json")), "extension package.json is scanned");
  assert.ok(files.includes(join(REPO_ROOT, "extensions", "vantio-optics", "README.md")), "extension README is scanned");
  assert.ok(files.includes(join(REPO_ROOT, "packages", "vantio-agent-sdk", "package.json")), "node sdk package.json is scanned");
  if (existsSync(join(REPO_ROOT, "integrations", "hooks", "README.md"))) {
    assert.ok(files.includes(join(REPO_ROOT, "integrations", "hooks", "README.md")), "hooks README is scanned");
  }
  for (const file of files) assertClean(readFileSync(file, "utf8"), file);
  const runs = files.find((file) => file.endsWith(join("src", "runs.js")));
  assert.doesNotMatch(readFileSync(runs, "utf8"), /patent pending/i);
});

test(
  "gate-mcp copy says the pricing sentence and Contact Vantio, with no purchase bundle",
  { skip: existsSync(join(REPO_ROOT, "packages", "vantio-gate-mcp")) ? false : "vantio-optics has no packages/vantio-gate-mcp" },
  () => {
  const gate = join(REPO_ROOT, "packages", "vantio-gate-mcp");
  for (const name of ["policy.js", "server.js"]) {
    const file = join(gate, "src", name);
    const text = readFileSync(file, "utf8");
    assertClean(text, file);
    assert.match(text, /See current pricing at https:\/\/vantio\.ai\/pricing/);
    assert.match(text, /Contact Vantio/);
    assert.doesNotMatch(text, /Observe\s*,\s*Enforce\s*,\s*(and\s+)?Control/i);
    assert.doesNotMatch(text, /Observe\s*\+\s*Enforce\s*\+\s*Control/);
    assert.doesNotMatch(text, /in one purchase/i);
  }
  const readme = readFileSync(join(gate, "README.md"), "utf8");
  assertClean(readme, "gate-mcp README.md");
  assert.doesNotMatch(readme, /in one purchase/i);
  assert.doesNotMatch(readme, /Observe\s*,\s*Enforce\s*,\s*(and\s+)?Control/i);
});

test("no MCP tool description or output shows a price or 'talk to sales'", async () => {
  const out = await everyToolOutput();
  assert.ok(Object.keys(out).length >= 6, "all six tools are registered");
  for (const [name, { description, text }] of Object.entries(out)) {
    assertClean(description, `${name} description`);
    assertClean(text, `${name} output`);
  }
});

test("optics_prove report has no price and points to the pricing page", async () => {
  const md = proveMarkdown(RUN);
  assertClean(md, "optics_prove report");
  assert.ok(md.includes(PRICING_URL), "report links the pricing page");
  assert.match(md, /Contact Vantio/);
  assert.doesNotMatch(md, /Observe, Enforce, and Control/);
  assert.match(md, /Phantom Engine\*\* is Roadmap/);
});

test("optics_upgrade_path keeps its shape, with sku pointing to the pricing page", async () => {
  const out = await everyToolOutput();
  const body = JSON.parse(out.optics_upgrade_path.text);
  assert.deepEqual(Object.keys(body).sort(), ["brand", "fence", "next", "plane", "pricing", "workflow"]);
  assert.equal(body.pricing, PRICING_URL);
  assert.equal(body.next.length, 2);
  for (const step of body.next) {
    for (const key of ["brand", "sku", "workflow", "unlocks", "url"]) {
      assert.equal(typeof step[key], "string", `${step.brand}.${key} is still a string`);
    }
    assert.ok(step.sku.includes(PRICING_URL), `${step.brand} sku points to the pricing page`);
  }
  const [engine, enterprise] = body.next;
  assert.equal(engine.status, "Roadmap");
  assert.match(engine.unlocks, /^Roadmap:/);
  assert.match(engine.unlocks, /Not shipped: it does not block, enforce, redact, or control anything today/);
  assert.match(enterprise.sku, /^Contact Vantio\./);
  assert.deepEqual(body, JSON.parse(JSON.stringify(UPGRADE_PATH)));
});

test("the claim check flags the old Phantom Engine wording (mutation case)", () => {
  for (const old of [
    "Block, redact, or cap spend (that is Vantio Phantom Engine)",
    "Provide host protection / Rogue Reconciliation (that is Phantom Engine)",
    "Return the Vantio ladder from Optics (this MCP) → Phantom Engine (Observe, Enforce, and Control) → Vantio Enterprise",
    "Enforcement requires Vantio Phantom Engine — see optics_upgrade_path.",
    "Upgrade to **Vantio Phantom Engine** for Observe, Enforce, and Control on enrolled Linux hosts.",
    "  → Vantio Phantom Engine — protect machines you own",
    "Vantio Phantom Engine blocks risky calls",
    "Observe, Enforce, and Control on enrolled Linux hosts in one purchase",
  ]) {
    assert.notDeepEqual(claimHits(old), [], `must flag: ${old}`);
  }
  assert.deepEqual(claimHits("Enforcement with Vantio Phantom Engine is Roadmap, not shipped"), []);
  assert.deepEqual(claimHits('      brand: "Vantio Phantom Engine",'), []);
});

test("no tool says Phantom Engine blocks, enforces, redacts or controls today", async () => {
  const out = await everyToolOutput();
  for (const [name, { description, text }] of Object.entries(out)) {
    assertNoClaims(description, `${name} description`);
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; } // optics_prove returns markdown
    for (const s of strings(parsed)) assertNoClaims(s, `${name} output`);
  }
  assertNoClaims(proveMarkdown(RUN), "optics_prove report");
});

test("Optics says it observes only and does not block, redact or cap spend", async () => {
  const out = await everyToolOutput();
  const explain = JSON.parse(out.optics_explain.text);
  const line = explain.does_not.find((s) => /block.*redact.*cap spend/i.test(s));
  assert.match(line, /^Block, redact, or cap spend\. Optics observes only;/);
  assert.match(line, /Vantio Phantom Engine Roadmap, not shipped/);
  assert.match(JSON.parse(out.optics_list_runs.text).upgrade, /^Optics observes only\. It does not block, redact, or cap spend\./);
  assert.match(proveMarkdown(RUN), /Optics observes only\. It does not block, redact, or cap spend\./);
  assert.match(UPGRADE_PATH.fence, /cannot block, redact, cap spend/);
  assert.match(UPGRADE_PATH.next[0].unlocks, /does not block, enforce, redact, or control anything today/);
});

test("the MCP and extension source lines carry no present-tense Phantom Engine claim", () => {
  for (const file of [join(HERE, "..", "src", "runs.js"), join(HERE, "..", "src", "server.js"), EXTENSION]) {
    assertNoClaims(readFileSync(file, "utf8"), file);
  }
});

test("the editor extension source and upgrade-path text show no price", async () => {
  assertClean(readFileSync(EXTENSION, "utf8"), "extension.js");
  const { handlers, shown } = extensionOutput();
  assert.ok(handlers.has("vantio.upgradePath"), "upgradePath command is registered");
  await handlers.get("vantio.upgradePath")();
  const text = shown.map((s) => s.line).join("\n");
  assertClean(text, "extension upgrade path");
  assert.ok(text.includes(PRICING_URL), "extension links the pricing page");
  assert.match(text, /Contact Vantio/);
  assert.match(text, /Phantom Engine \(Roadmap\)/);
  assert.match(text, /Optics observes only\. It does not block, redact, or cap spend\./);
  assertNoClaims(text, "extension upgrade path");
});
