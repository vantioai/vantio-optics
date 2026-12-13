// VAN-592 follow-up: run records written before masking are masked when the
// MCP server reads them. src/optics-mask.cjs is a byte copy of
// @vantio/cli bin/optics-mask.cjs; the shared case list is checked here too.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOpticsMcpServer } from "../src/server.js";
import { discoverLocal, listRunLogs, loadRun } from "../src/runs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const LOCAL = join(__dirname, "..", "src", "optics-mask.cjs");
const CLI_COPY = join(__dirname, "..", "..", "vantio-cli", "bin", "optics-mask.cjs");
const CASES = join(__dirname, "..", "..", "vantio-cli", "test", "fixtures", "mask-cases.json");

const FAKE_KEY = ["sk", "-", "FAKEfake0123456789abcdef"].join("");
const FAKE_EMAIL = "jane.doe@example.com";
const FAKE_ID = "Zq3XbP9LmN2kR7tY1wVu5sHd";
const RAW = [FAKE_KEY, FAKE_EMAIL, FAKE_ID];
const NORMAL = "/v1/chat/completions";
// Paths that cannot be handled safely are omitted, not passed on.
const OVERSIZED = `/big/${"q".repeat(600)}`;
const BINARY = "/bin/\u0000\u0001";

async function callTool(server, name, args = {}) {
  const tool = server._registeredTools[name];
  assert.ok(tool, `Tool '${name}' not registered`);
  const result = await tool.handler(args);
  return result.content[0].text;
}

test("src/optics-mask.cjs is the same file as the CLI copy and passes the shared cases", () => {
  assert.equal(readFileSync(LOCAL, "utf8"), readFileSync(CLI_COPY, "utf8"));
  const { maskPath } = require(LOCAL);
  const doc = JSON.parse(readFileSync(CASES, "utf8"));
  for (const c of doc.paths) {
    const input = Array.isArray(c.input) ? c.input.join("") : c.input;
    assert.equal(maskPath(input), c.expected, c.name);
  }
});

// VAN-642: the copy masks an MCP observation path the same way as the CLI.
const MCP_CASES = join(__dirname, "..", "..", "vantio-cli", "test", "fixtures", "mcp-observation-paths.json");

test("the copy masks an MCP observation path and leaves out an unsafe one (shared VAN-642 cases)", () => {
  const { maskMcpRecord } = require(LOCAL);
  const doc = JSON.parse(readFileSync(MCP_CASES, "utf8"));
  for (const c of doc.paths) {
    const out = maskMcpRecord({ schema: "vantio.mcp_observation.v1", path: c.input.join("") });
    if (c.expected === null) assert.equal("path" in out, false, c.name);
    else assert.equal(out.path, c.expected, c.name);
    if (c.raw.length) assert.equal(JSON.stringify(out).includes(c.raw.join("")), false, c.name);
  }
});

test("an old unmasked run record is masked in every MCP tool response; a normal path is unchanged", async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-mask-"));
  mkdirSync(join(home, "runs"));
  const now = new Date().toISOString();
  const call = (path) => ({ hostname: "api.openai.com", method: "POST", path, bytes: 10, status: 200, ok: true, action: "OBSERVED", ts: now });
  writeFileSync(join(home, "runs", "0xaa01.json"), JSON.stringify({
    vantio_run_log: "1", trace_id: "0xaa01", started_at: now, generated_at: now,
    calls: [call(`/v1/keys/${FAKE_KEY}`), call(`/users/${FAKE_EMAIL}/files/${FAKE_ID}`), call(NORMAL), call(OVERSIZED), call(BINARY)],
    summary: { total_calls: 5, hosts: ["api.openai.com"] },
  }));
  const before = process.env.VANTIO_HOME;
  process.env.VANTIO_HOME = home;
  try {
    // The record as the server's reader returns it.
    const loaded = loadRun("0xaa01", join(home, "runs"));
    assert.deepEqual(loaded.log.calls.map((c) => c.path), ["/v1/keys/{secret}", "/users/{email}/files/{id}", NORMAL, null, null]);
    for (const raw of RAW) {
      assert.ok(!JSON.stringify(listRunLogs(join(home, "runs"))).includes(raw), `${raw} in listRunLogs`);
      assert.ok(!JSON.stringify(discoverLocal(undefined, join(home, "runs"))).includes(raw), `${raw} in discoverLocal`);
    }
    const server = createOpticsMcpServer();
    for (const [name, args] of [["optics_get_run", { trace_id: "0xaa01" }], ["optics_prove", { trace_id: "0xaa01" }], ["optics_list_runs", {}], ["optics_discover_local", {}]]) {
      const body = await callTool(server, name, args);
      for (const raw of RAW) assert.ok(!body.includes(raw), `${raw} in ${name}`);
      assert.ok(!body.includes("q".repeat(100)), `the oversized path in ${name}`);
      assert.ok(!body.includes("\\u0000") && !body.includes("\u0000"), `the binary path in ${name}`);
    }
    const proof = await callTool(server, "optics_prove", { trace_id: "0xaa01" });
    assert.ok(proof.includes("/v1/keys/{secret}"), proof.slice(0, 800));
    assert.ok(proof.includes(NORMAL), "the normal path stays readable in optics_prove");
  } finally {
    if (before === undefined) delete process.env.VANTIO_HOME;
    else process.env.VANTIO_HOME = before;
    rmSync(home, { recursive: true, force: true });
  }
});
