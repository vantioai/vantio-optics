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
  assert.match(body.upgrade, /Optics observes only/, "upgrade must say Optics observes only");
  assert.match(body.upgrade, /Phantom Engine is Roadmap/, "upgrade must label Phantom Engine enforcement Roadmap");
});

test("optics_explain does_not entry labels Phantom Engine enforcement Roadmap, not Gate", async () => {
  const server = createOpticsMcpServer();
  const body = await callTool(server, "optics_explain");
  assert.ok(Array.isArray(body.does_not), "does_not must be an array");
  const enforceLine = body.does_not.find((s) => /block.*redact.*cap spend/i.test(s));
  assert.ok(enforceLine, "does_not must include block/redact/cap spend entry");
  assert.match(enforceLine, /Phantom Engine/, "enforcement does_not entry must name Phantom Engine");
  assert.match(enforceLine, /Optics observes only/, "enforcement does_not entry must say Optics observes only");
  assert.match(enforceLine, /Roadmap, not shipped/, "enforcement does_not entry must label Phantom Engine Roadmap");
  assert.doesNotMatch(enforceLine, /that is (Vantio )?Phantom Engine/, "must not say blocking is what Phantom Engine does today");
  assert.doesNotMatch(enforceLine, /\bVantio Gate\b/i, "enforcement does_not entry must not name Vantio Gate");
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
