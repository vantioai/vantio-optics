// VAN-383, option A: no prices in the MCP tools or the editor extension.
// They point to https://vantio.ai/pricing and "Contact Vantio" instead, and
// Phantom Engine is labelled Roadmap, not described as enforcing today.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpticsMcpServer } from "../src/server.js";
import { proveMarkdown, UPGRADE_PATH } from "../src/runs.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const EXTENSION = join(HERE, "..", "..", "..", "extensions", "vantio-optics", "extension.js");
const PRICING_URL = "https://vantio.ai/pricing";

// A price is "$" then a digit (spaces allowed between). "Talk to sales" is retired too.
function forbiddenHits(text) {
  const hits = [];
  const price = /\$\s*\d[\d,.]*/g.exec(text);
  if (price) hits.push(`price ${price[0]}`);
  if (/talk\s+to\s+sales/i.test(text)) hits.push("talk to sales");
  return hits;
}

function assertClean(text, where) {
  assert.deepEqual(forbiddenHits(text), [], `${where} must not show a price or "talk to sales"`);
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

test("the price check flags prices and 'talk to sales' (mutation case)", () => {
  assert.deepEqual(forbiddenHits("Phantom Engine ($799/node/mo)"), ["price $799"]);
  assert.deepEqual(forbiddenHits("$ 75 / month"), ["price $ 75"]);
  assert.deepEqual(forbiddenHits("Enterprise (Talk to sales)"), ["talk to sales"]);
  assert.deepEqual(forbiddenHits(`See current pricing at ${PRICING_URL}`), []);
  assert.deepEqual(forbiddenHits("template ${value}"), []);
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
  assert.match(engine.unlocks, /does not block or enforce today/);
  assert.match(enterprise.sku, /^Contact Vantio\./);
  assert.deepEqual(body, JSON.parse(JSON.stringify(UPGRADE_PATH)));
});

test("no tool says Phantom Engine enforces today", async () => {
  const out = await everyToolOutput();
  for (const [name, { description, text }] of Object.entries(out)) {
    for (const s of [description, text]) {
      assert.doesNotMatch(s, /Observe, Enforce, and Control/, name);
      assert.doesNotMatch(s, /requires Vantio Phantom Engine|that is (Vantio )?Phantom Engine/, name);
    }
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
  assert.doesNotMatch(text, /Observe, Enforce, and Control/);
});
