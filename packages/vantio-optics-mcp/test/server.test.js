import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpticsMcpServer } from "../src/server.js";

// Helpers
function getRegisteredTool(server, name) {
  return server._registeredTools[name];
}

async function callTool(server, name, args = {}) {
  const t = getRegisteredTool(server, name);
  assert.ok(t, `Tool '${name}' not registered`);
  const result = await t.handler(args);
  return JSON.parse(result.content[0].text);
}

test("optics_list_runs upgrade field names Phantom Engine, not Gate", async () => {
  const server = createOpticsMcpServer();
  const body = await callTool(server, "optics_list_runs");
  assert.ok(typeof body.upgrade === "string", "upgrade field must be a string");
  assert.match(body.upgrade, /Phantom Engine/, "upgrade must name Phantom Engine");
  assert.doesNotMatch(body.upgrade, /\bGate\b/i, "upgrade must not name Gate as product");
  assert.match(body.upgrade, /optics_upgrade_path/, "upgrade must reference optics_upgrade_path");
});

test("optics_explain does_not entry names Phantom Engine for observe-only limits, not Gate", async () => {
  const server = createOpticsMcpServer();
  const body = await callTool(server, "optics_explain");
  assert.ok(Array.isArray(body.does_not), "does_not must be an array");
  const spendLine = body.does_not.find((s) => /stop.*redact.*cap spend/i.test(s));
  assert.ok(spendLine, "does_not must include stop/redact/cap spend entry");
  assert.match(spendLine, /does not stop the call/, "spend does_not entry must say Optics does not stop the call");
  assert.match(spendLine, /Phantom Engine/, "spend does_not entry must name Phantom Engine");
  assert.doesNotMatch(spendLine, /\bVantio Gate\b/i, "spend does_not entry must not name Vantio Gate");
});

test("optics_upgrade_path tool description names Phantom Engine and Vantio Enterprise, not Gate as tier", () => {
  const server = createOpticsMcpServer();
  const tool = getRegisteredTool(server, "optics_upgrade_path");
  const desc = tool.description;
  assert.ok(typeof desc === "string", "description must be a string");
  assert.match(desc, /Phantom Engine/, "description must mention Phantom Engine");
  assert.match(desc, /Vantio Enterprise|Enterprise/, "description must mention Enterprise");
  assert.doesNotMatch(desc, /→\s*Gate\b/i, "description must not present Gate as an upgrade ladder step");
});

test("optics_upgrade_path response body ladder is Optics → Phantom Engine → Enterprise", async () => {
  const server = createOpticsMcpServer();
  const body = await callTool(server, "optics_upgrade_path");
  assert.ok(Array.isArray(body.next), "UPGRADE_PATH.next must be an array");
  assert.equal(body.next[0].brand, "Vantio Phantom Engine", "first step must be Vantio Phantom Engine");
  assert.match(body.next[1].brand, /Enterprise/, "second step must be Enterprise");
  assert.doesNotMatch(JSON.stringify(body.next), /\bGate\b/i, "ladder steps must not include Gate");
});

// VAN-394, owner decision option A: optics_discover_local carries the count of
// calls with no known host, and leaves them out of the host rows.
test("optics_discover_local reports calls_without_host and no row for a no-host call", async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-discover-"));
  mkdirSync(join(home, "runs"));
  writeFileSync(join(home, "runs", "van394srv.json"), JSON.stringify({
    vantio_run_log: "1",
    trace_id: "van394srv",
    calls: [
      { hostname: null, action: "OBSERVED", bytes: 5000 },
      { hostname: "llm.example.test", action: "OBSERVED", bytes: 300 },
    ],
    summary: { total_calls: 1, total_bytes: 300, calls_without_host: 1, hosts: ["llm.example.test"] },
  }));
  const before = process.env.VANTIO_HOME;
  process.env.VANTIO_HOME = home;
  try {
    const body = await callTool(createOpticsMcpServer(), "optics_discover_local");
    assert.equal(body.calls_without_host, 1);
    assert.deepEqual(body.hosts.map((h) => [h.hostname, h.calls]), [["llm.example.test", 1]]);
    assert.equal(body.host_count, 1);
  } finally {
    if (before === undefined) delete process.env.VANTIO_HOME;
    else process.env.VANTIO_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

// VAN-601: the report is a local export, not an audit document.
test("optics_prove description and optics_explain do not say auditor-ready", async () => {
  const server = createOpticsMcpServer();
  const desc = getRegisteredTool(server, "optics_prove").description;
  assert.doesNotMatch(desc, /auditor-ready/i);
  assert.match(desc, /observation report for a local Optics run/);
  assert.doesNotMatch(desc, /proof/i);
  const body = await callTool(server, "optics_explain");
  assert.ok(Array.isArray(body.does), "does must be an array");
  assert.ok(!body.does.some((s) => /auditor-ready/i.test(s)), "does must not say auditor-ready");
  assert.ok(body.does.some((s) => /without prompts or completions/.test(s)), "does still says no prompts or completions");
});

// VAN-516 / VAN-611: optics_discover_local leaves demo runs out unless asked,
// keeps unknown-origin runs and counts them, and makes no enforce claim.
test("optics_discover_local applies the origin rule", async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-origin-"));
  mkdirSync(join(home, "runs"));
  const put = (trace, host, extra) => writeFileSync(join(home, "runs", `${trace}.json`), JSON.stringify(Object.assign({
    vantio_run_log: "1", trace_id: trace, program: "agent.js",
    calls: [{ hostname: host, action: "OBSERVED", bytes: 1 }],
  }, extra)));
  put("0x611real", "api.openai.com", { origin: "real" });
  put("0x611demo", "optics-demo.invalid", { origin: "demo", program: "vantio-demo" });
  put("0x611old", "api.anthropic.com", {});
  const before = process.env.VANTIO_HOME;
  process.env.VANTIO_HOME = home;
  try {
    const body = await callTool(createOpticsMcpServer(), "optics_discover_local");
    assert.deepEqual(body.hosts.map((h) => h.hostname).sort(), ["api.anthropic.com", "api.openai.com"]);
    assert.equal(body.demo_runs_skipped, 1);
    assert.equal(body.unknown_origin_runs, 1);
    assert.doesNotMatch(body.note, /enforce/i);
    // Negative: include_demo brings the demo run back.
    const withDemo = await callTool(createOpticsMcpServer(), "optics_discover_local", { include_demo: true });
    assert.ok(withDemo.hosts.some((h) => h.hostname === "optics-demo.invalid"));
    assert.equal(withDemo.demo_runs_skipped, 0);
  } finally {
    if (before === undefined) delete process.env.VANTIO_HOME;
    else process.env.VANTIO_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});

// VAN-601 / VAN-611: no prices and no present-tense enforce claim in any tool output.
test("optics_upgrade_path and optics_explain carry no price and no enforce claim", async () => {
  const server = createOpticsMcpServer();
  const texts = [
    JSON.stringify(await callTool(server, "optics_upgrade_path")),
    JSON.stringify(await callTool(server, "optics_explain")),
    JSON.stringify(await callTool(server, "optics_list_runs")),
    getRegisteredTool(server, "optics_upgrade_path").description,
  ];
  for (const t of texts) {
    assert.doesNotMatch(t, /\$\s?\d|\/month|\/mo\b|per node/i, t.slice(0, 200));
    assert.doesNotMatch(t, /Observe,? Enforce|Enforcement (requires|is provided)|enforce status|Governance \+ proof/i, t.slice(0, 200));
    assert.ok(!t.toLowerCase().includes(["sight", "loop"].join(" ")), t.slice(0, 200));
  }
  assert.match(texts[0], /Phantom Engine is in development \(Roadmap\)/);
});
