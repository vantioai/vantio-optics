// VAN-642: vantio.mcp_observation.v1 gains optional `trace_id`, `pid` and, for
// the HTTP transport, `path`. A URL path that can carry a secret is never
// stored verbatim: it passes the VAN-592 mask (optics-mask.cjs in Node,
// vantio/_mask.py in Python). Nothing is renamed; a line without the new
// fields reads as before.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_DIR = join(__dirname, "..");
const CLI_PATH = join(CLI_DIR, "bin", "vantio.js");
const WRAP = join(CLI_DIR, "bin", "python-wrap");
const SDK_PY = join(CLI_DIR, "..", "vantio-agent-sdk-py");
const FIXTURE = join(__dirname, "fixtures", "mcp-observation-paths.json");
const PY_FIXTURE = join(SDK_PY, "tests", "mcp_observation_paths.json");
const require = createRequire(import.meta.url);
const { maskMcpRecord } = require(join(CLI_DIR, "bin", "optics-mask.cjs"));
const features = require(join(CLI_DIR, "bin", "optics-features.cjs"));
const DOC = JSON.parse(readFileSync(FIXTURE, "utf8"));
const joined = (parts) => parts.join("");

// Fake values, assembled so this file holds no key prefix next to its body.
const FAKE_KEY = ["sk", "-", "FAKEfake0123456789abcdef"].join("");
const FAKE_ID = "Zq3XbP9LmN2kR7tY1wVu5sHd";
const TRACE = "0xfeedfacecafe0642";
const BASE = {
  schema: "vantio.mcp_observation.v1",
  at: "2026-12-12T00:00:00.000Z",
  transport: "http",
  direction: "client_to_server",
  server_id: "127.0.0.1",
  findings: [],
  decision: { action: "OBSERVE", reason: "observed" },
  retention: { payload: false, values: false },
};

function runCli(args, env = {}, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, VANTIO_TELEMETRY_DISABLED: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "vantio-van642-"));
  return Promise.resolve(fn(home)).finally(() => rmSync(home, { recursive: true, force: true }));
}

function readLog(home) {
  const path = join(home, ".vantio", "mcp-observations.jsonl");
  if (!existsSync(path)) return { text: "", lines: [] };
  const text = readFileSync(path, "utf8");
  return { text, lines: text.trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
}

// ---- the mask, case by case ----

test("the Python copy of the path case list is byte-identical", () => {
  assert.ok(readFileSync(FIXTURE).equals(readFileSync(PY_FIXTURE)));
});

test("the case list has secret-shaped, negative and unsafe cases", () => {
  assert.ok(DOC.paths.filter((c) => c.raw.length > 0 && c.expected).length >= 5);
  assert.ok(DOC.paths.filter((c) => c.name.startsWith("negative:")).length >= 3);
  assert.ok(DOC.paths.filter((c) => c.expected === null).length >= 2);
});

for (const c of DOC.paths) {
  test(`path: ${c.name}`, () => {
    const out = maskMcpRecord({ ...BASE, path: joined(c.input) });
    if (c.expected === null) assert.equal(Object.prototype.hasOwnProperty.call(out, "path"), false);
    else assert.equal(out.path, c.expected);
    // The raw secret-shaped segment must not survive anywhere in the record.
    if (c.raw.length) assert.equal(JSON.stringify(out).includes(joined(c.raw)), false, c.name);
  });
}

test("negative: a record without a path does not gain one, and other fields are kept", () => {
  const out = maskMcpRecord({ ...BASE, transport: "stdio", pid: 4242, trace_id: TRACE });
  assert.equal(Object.prototype.hasOwnProperty.call(out, "path"), false);
  assert.equal(out.pid, 4242);
  assert.equal(out.trace_id, TRACE);
});

// ---- the Node writer ----

const HTTP_AGENT = `
const http = require("node:http");
const server = http.createServer((req, res) => {
  req.resume();
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: [] } }));
  });
});
server.listen(0, "127.0.0.1", async () => {
  const base = "http://127.0.0.1:" + server.address().port;
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  const seen = [];
  for (const p of JSON.parse(process.env.MCP_PATHS)) {
    const res = await fetch(base + p, { method: "POST", headers: { "content-type": "application/json" }, body });
    seen.push(req_url_ok(await res.text()));
  }
  process.stdout.write(JSON.stringify(seen));
  server.close();
});
function req_url_ok(text) { return text.includes("tools"); }
`;

test("an HTTP MCP request: the line has trace_id, pid and a masked path; the raw segment and query are not written", () =>
  withHome(async (home) => {
    const agent = join(home, "agent.js");
    writeFileSync(agent, HTTP_AGENT);
    const secretPath = `/mcp/${FAKE_KEY}/sse?api_key=${FAKE_KEY}#${FAKE_ID}`;
    const plainPath = "/v1/mcp";
    const r = await runCli(["run", "node", agent], {
      HOME: home,
      VANTIO_TRACE_ID: TRACE,
      MCP_PATHS: JSON.stringify([secretPath, plainPath]),
    });
    assert.equal(r.code, 0, r.stderr);
    // Observe only: each request was answered unchanged.
    assert.deepEqual(JSON.parse(r.stdout), [true, true]);
    const log = readLog(home);
    assert.ok(log.lines.length >= 4, log.text);
    assert.equal(log.text.includes(FAKE_KEY), false, "the raw key is not in the log");
    assert.equal(log.text.includes(FAKE_ID), false, "the fragment is not in the log");
    assert.equal(log.text.includes("api_key"), false, "the query is not in the log");
    const paths = [...new Set(log.lines.map((l) => l.path))].sort();
    assert.deepEqual(paths, ["/mcp/{secret}/sse", "/v1/mcp"]);
    for (const line of log.lines) {
      assert.equal(line.schema, "vantio.mcp_observation.v1");
      assert.equal(line.trace_id, TRACE);
      assert.ok(Number.isInteger(line.pid) && line.pid > 0, JSON.stringify(line));
    }
  }));

test("negative: a VANTIO_TRACE_ID that is not a plain token is left out; pid is still written", () =>
  withHome(async (home) => {
    const agent = join(home, "agent.js");
    writeFileSync(agent, HTTP_AGENT);
    const r = await runCli(["run", "node", agent], {
      HOME: home,
      VANTIO_TRACE_ID: "bad trace/id",
      MCP_PATHS: JSON.stringify(["/mcp"]),
    });
    assert.equal(r.code, 0, r.stderr);
    const log = readLog(home);
    assert.ok(log.lines.length >= 1, log.text);
    for (const line of log.lines) {
      assert.equal(Object.prototype.hasOwnProperty.call(line, "trace_id"), false);
      assert.ok(Number.isInteger(line.pid));
      assert.equal(line.path, "/mcp");
    }
  }));

// ---- the Python writer ----

function python() {
  for (const bin of ["python3", "python"]) {
    const r = spawnSync(bin, ["-c", "import sys; print(sys.version_info >= (3, 9))"], { encoding: "utf8" });
    if (r.status === 0 && r.stdout.trim() === "True") return bin;
  }
  return null;
}

function pyLog(home, records, env = {}, withSdk = true) {
  const bin = python();
  if (!bin) return null;
  const code = [
    "import json, sys",
    `sys.path.insert(0, ${JSON.stringify(WRAP)})`,
    withSdk ? `sys.path.insert(0, ${JSON.stringify(SDK_PY)})` : "sys.modules['vantio'] = None",
    "import mcp_awareness",
    `mcp_awareness._log(json.loads(${JSON.stringify(JSON.stringify(records))}))`,
  ].join("\n");
  const r = spawnSync(bin, ["-I", "-c", code], {
    env: { PATH: process.env.PATH, VANTIO_HOME: join(home, ".vantio"), ...env },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return readLog(home);
}

test("the Python writer adds trace_id and pid and masks a path", (t) =>
  withHome((home) => {
    const log = pyLog(home, [{ ...BASE, transport: "stdio", path: `/mcp/${FAKE_KEY}?k=${FAKE_ID}` }], { VANTIO_TRACE_ID: TRACE });
    if (!log) return t.skip("python3 not installed");
    assert.equal(log.lines.length, 1, log.text);
    assert.equal(log.lines[0].trace_id, TRACE);
    assert.ok(Number.isInteger(log.lines[0].pid) && log.lines[0].pid > 0);
    assert.equal(log.lines[0].path, "/mcp/{secret}");
    assert.equal(log.text.includes(FAKE_KEY), false);
    assert.equal(log.text.includes(FAKE_ID), false);
  }));

test("negative: without the mask module the Python writer leaves the path out, never raw", (t) =>
  withHome((home) => {
    const log = pyLog(home, [{ ...BASE, transport: "stdio", path: `/mcp/${FAKE_KEY}` }], {}, false);
    if (!log) return t.skip("python3 not installed");
    assert.equal(log.lines.length, 1, log.text);
    assert.equal(Object.prototype.hasOwnProperty.call(log.lines[0], "path"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(log.lines[0], "trace_id"), false);
    assert.equal(log.text.includes(FAKE_KEY), false);
  }));

// ---- the reader ----

test("the reader masks a raw path from an older writer and keeps trace_id and pid", () =>
  withHome(async (home) => {
    const root = join(home, ".vantio");
    mkdirSync(root, { recursive: true });
    const lines = [
      { ...BASE, method: "tools/call", tool_name: "echo", pid: 4242, trace_id: TRACE, path: `/mcp/${FAKE_KEY}/sse?x=${FAKE_ID}` },
      // A line from before VAN-642 has none of the new fields.
      { ...BASE, transport: "stdio", method: "tools/call", tool_name: "echo" },
      { ...BASE, method: "tools/call", tool_name: "echo", pid: -1, trace_id: "x\ny", path: "no leading slash" },
    ];
    writeFileSync(join(root, "mcp-observations.jsonl"), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
    const got = features.listMcpRecords([root]);
    assert.equal(got.records.length, 3);
    assert.equal(got.records[0].path, "/mcp/{secret}/sse");
    assert.equal(got.records[0].pid, 4242);
    assert.equal(got.records[0].trace_id, TRACE);
    assert.equal(Object.prototype.hasOwnProperty.call(got.records[1], "path"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(got.records[2], "path"), false);
    assert.equal(JSON.stringify(got.records).includes(FAKE_KEY), false);

    const coverage = await runCli(["coverage", "--json"], { HOME: home });
    assert.equal(coverage.code, 0, coverage.stderr);
    assert.equal(coverage.stdout.includes(FAKE_KEY), false);
    assert.equal(coverage.stdout.includes(FAKE_ID), false);
    const report = JSON.parse(coverage.stdout);
    const mcp = (report.connections || []).filter((c) => c.kind === "mcp_tool");
    assert.equal(mcp.length, 3, coverage.stdout);
    const withPid = mcp.find((c) => c.pid === 4242);
    assert.ok(withPid, coverage.stdout);
    assert.equal(withPid.trace_id, TRACE);
    assert.equal(withPid.path, "/mcp/{secret}/sse");
    const rest = mcp.filter((c) => c !== withPid);
    for (const c of rest) {
      assert.equal(c.pid, null);
      assert.equal(c.trace_id, null);
      assert.equal(c.path, null);
    }
  }));
