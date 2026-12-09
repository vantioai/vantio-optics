// VAN-593: the MCP server reads run records that match schema v3 and legacy
// records with no schema_version or a version below 3. It skips a record that
// does not match, or is from a newer schema, with one stderr line, and counts
// it in skipped_records. It never throws on one.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { listRunLogs, loadRun, discoverLocal } from "../src/runs.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

function v3(trace, extra = {}) {
  return Object.assign({
    vantio_run_log: "1",
    schema_version: 3,
    plane: "optics",
    data_note: "Metadata only.",
    trace_id: trace,
    program: "agent.js",
    system_hostname: "host",
    started_at: "2026-12-08T00:00:00.000Z",
    generated_at: "2026-12-08T00:00:01.000Z",
    duration_ms: 1000,
    cli_version: "0.3.27",
    calls: [{ hostname: "api.openai.com", provider: "openai", action: "OBSERVED", mediation: null, ts: "2026-12-08T00:00:00.500Z", bytes: 10 }],
    summary: { total_calls: 1, total_bytes: 10, calls_without_host: 0, hosts: ["api.openai.com"] },
    residual: { note: "Metadata only." },
  }, extra);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "van593-mcp-"));
  const dir = join(root, "runs");
  mkdirSync(dir, { recursive: true });
  const put = (name, rec) => writeFileSync(join(dir, `${name}.json`), JSON.stringify(rec));
  put("0xvalid3", v3("0xvalid3"));
  const legacy = v3("0xlegacy0");
  delete legacy.schema_version;
  delete legacy.residual;
  put("0xlegacy0", legacy);
  const bad = v3("0xinvalid3");
  delete bad.calls;
  put("0xinvalid3", bad);
  put("0xnewer4", v3("0xnewer4", { schema_version: 4 }));
  put("not-a-run", { hello: "world" });
  return { root, dir };
}

test("listRunLogs, loadRun and discoverLocal read valid and legacy records and skip the rest", () => {
  const { root, dir } = fixture();
  const writes = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  let listed;
  let missing;
  let hosts;
  try {
    listed = listRunLogs(dir);
    missing = loadRun("0xinvalid3", dir);
    hosts = discoverLocal(1000 * 24 * 60 * 60 * 1000, dir);
  } finally {
    process.stderr.write = orig;
  }
  try {
    assert.deepEqual(listed.map((e) => e.trace_id).sort(), ["0xlegacy0", "0xvalid3"]);
    assert.equal(listed.skipped_records, 2);
    assert.equal(missing.error, "not_found");
    assert.equal(hosts.length, 1);
    assert.equal(hosts[0].calls, 2);
    const first = writes.slice(0, 2).sort();
    assert.match(first[0], /^vantio-optics-mcp: skipped .*0xinvalid3\.json: does not match run-record schema v3: \$\.calls: missing\n$/);
    assert.match(first[1], /^vantio-optics-mcp: skipped .*0xnewer4\.json: schema_version 4 is newer than this reader \(3\); update @vantio\/optics-mcp\n$/);
    // One line per skipped record per listing: three listings, two records.
    assert.equal(writes.length, 6);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("optics_list_runs over stdio reports skipped_records and keeps stdout to the protocol", async () => {
  const { root } = fixture();
  try {
    const child = spawn(process.execPath, [join(__dirname, "..", "bin", "vantio-optics-mcp.js")], {
      env: { PATH: process.env.PATH, HOME: root, VANTIO_HOME: root },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
    send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "optics_list_runs", arguments: {} } });
    const deadline = Date.now() + 10000;
    while (!out.split("\n").some((l) => l.includes("\"id\":2")) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    child.kill();
    const lines = out.split("\n").filter(Boolean);
    for (const line of lines) JSON.parse(line);
    const reply = JSON.parse(lines.find((l) => l.includes("\"id\":2")));
    const body = JSON.parse(reply.result.content[0].text);
    assert.equal(body.count, 2);
    assert.equal(body.skipped_records, 2);
    assert.equal(err.split("\n").filter((l) => / skipped /.test(l)).length, 2, err);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
