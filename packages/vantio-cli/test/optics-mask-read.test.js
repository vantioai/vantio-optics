// VAN-592 follow-up: a record written before masking (or by an older CLI or
// SDK) is masked again when it is read. prove, search, tail, diff, discover,
// coverage and every export sink must never show or send the raw value,
// unless VANTIO_UNMASK=1 is set.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import dgram from "node:dgram";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "..", "bin", "vantio.js");

// Fake values, assembled so this file holds no key prefix next to its body.
const FAKE_KEY = ["sk", "-", "FAKEfake0123456789abcdef"].join("");
const FAKE_EMAIL = "jane.doe@example.com";
const FAKE_ID = "Zq3XbP9LmN2kR7tY1wVu5sHd";
const FAKE_SERVER = "server-0123456789abcdef0123456789abcdef";
const RAW = [FAKE_KEY, FAKE_EMAIL, FAKE_ID, FAKE_SERVER];
const NORMAL = "/v1/chat/completions";
// Paths an older writer could have left that cannot be handled safely.
const OVERSIZED = `/big/${"q".repeat(600)}`;
const BINARY = "/bin/\u0000\u0001\u00ff";
const NOT_A_PATH = "no leading slash";

function oldHome() {
  const home = mkdtempSync(join(tmpdir(), "vantio-mask-read-"));
  const vantio = join(home, ".vantio");
  mkdirSync(join(vantio, "runs"), { recursive: true });
  const now = new Date().toISOString();
  const run = (trace, calls) => ({
    vantio_run_log: "1",
    schema_version: 2,
    plane: "optics",
    trace_id: trace,
    program: "agent.js",
    started_at: now,
    generated_at: now,
    duration_ms: 10,
    calls,
    summary: { total_calls: calls.length, hosts: [...new Set(calls.map((c) => c.hostname))] },
  });
  const call = (path) => ({
    hostname: "api.openai.com", provider: "openai", method: "POST", path, scheme: "https",
    bytes: 100, status: 200, ok: true, action: "OBSERVED", ts: now, mediation: "node_fetch",
  });
  // Written as an older CLI wrote it: paths are not masked.
  writeFileSync(join(vantio, "runs", "0xaa01.json"), JSON.stringify(run("0xaa01", [
    call(`/v1/keys/${FAKE_KEY}`),
    call(`/users/${FAKE_EMAIL}/files/${FAKE_ID}`),
  ])));
  writeFileSync(join(vantio, "runs", "0xbb02.json"), JSON.stringify(run("0xbb02", [call(NORMAL)])));
  writeFileSync(join(vantio, "runs", "0xcc03.json"), JSON.stringify(run("0xcc03", [
    call(OVERSIZED), call(BINARY), call(NOT_A_PATH), { ...call(NORMAL), path: 12345 },
  ])));
  writeFileSync(join(vantio, "live.jsonl"), `${JSON.stringify({
    schema: "vantio.optics.live.v1", kind: "observation", clock: "14:02:07", time: now,
    program: "agent.js", destination: "api.openai.com", trace_id: "0xaa01", method: "POST",
    path: `/v1/keys/${FAKE_KEY}`, bytes: 100,
  })}\n`);
  writeFileSync(join(vantio, "mcp-observations.jsonl"), `${JSON.stringify({
    schema: "vantio.mcp_observation.v1", at: now, transport: "stdio", direction: "client_to_server",
    server_id: FAKE_SERVER, findings: [], decision: { action: "OBSERVE", reason: "observed" },
    retention: { payload: false, values: false },
  })}\n`);
  return home;
}

function runCli(args, home, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1", ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

function assertNoRaw(text, where) {
  for (const raw of RAW) assert.ok(!text.includes(raw), `${raw} shown by ${where}`);
  assert.ok(!text.includes("q".repeat(100)), `the oversized path shown by ${where}`);
  assert.ok(!text.includes("no leading slash"), `the unparseable path shown by ${where}`);
  assert.ok(!text.includes("\\u0000") && !text.includes("\u0000"), `the binary path shown by ${where}`);
}

describe("old unmasked records are masked on read", { timeout: 120000 }, () => {
  let home;
  before(() => { home = oldHome(); });
  after(() => rmSync(home, { recursive: true, force: true }));

  test("prove shows the masked path; a normal path is unchanged", async () => {
    for (const format of ["md", "html"]) {
      const out = join(home, `proof.${format}`);
      const r = await runCli(["prove", "--run=0xaa01", `--format=${format}`, `--out=${out}`], home);
      assert.equal(r.code, 0, r.stderr);
      assertNoRaw(readFileSync(out, "utf8") + r.stdout + r.stderr, `prove --format=${format}`);
    }
    const json = await runCli(["prove", "--run=0xaa01", "--json"], home);
    assert.equal(json.code, 0, json.stderr);
    assertNoRaw(json.stdout + json.stderr, "prove --json");
    const paths = JSON.parse(json.stdout).calls.map((c) => c.path).sort();
    assert.deepEqual(paths, ["/users/{email}/files/{id}", "/v1/keys/{secret}"]);
    const unsafe = await runCli(["prove", "--run=0xcc03", "--json"], home);
    assert.equal(unsafe.code, 0, unsafe.stderr);
    assertNoRaw(unsafe.stdout + unsafe.stderr, "prove --json (unsafe paths)");
    assert.deepEqual(JSON.parse(unsafe.stdout).calls.map((c) => c.path ?? null), [null, null, null, null]);
    const normal = await runCli(["prove", "--run=0xbb02", "--json"], home);
    assert.equal(normal.code, 0, normal.stderr);
    assert.deepEqual(JSON.parse(normal.stdout).calls.map((c) => c.path), [NORMAL]);
  });

  for (const args of [["search", "openai"], ["search", "keys"], ["tail", "--all"], ["diff", "0xaa01", "0xbb02"],
    ["discover", "--local"], ["coverage"], ["coverage", "--json"], ["prove", "--list"]]) {
    test(`${args.join(" ")} never shows a raw value`, async () => {
      const r = await runCli(args, home);
      assertNoRaw(r.stdout + r.stderr, args.join(" "));
    });
  }

  test("search shows the masked path and keeps the normal one", async () => {
    const r = await runCli(["search", "v1"], home);
    assert.equal(r.code, 0, r.stderr);
    assertNoRaw(r.stdout + r.stderr, "search v1");
    assert.ok(r.stdout.includes("{secret}"), r.stdout.slice(0, 600));
    assert.ok(r.stdout.includes(NORMAL), r.stdout.slice(0, 600));
  });

  test("every export sink (otlp, webhook, jsonl, syslog) gets masked values", async () => {
    const hits = [];
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        hits.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(200);
        res.end("ok");
      });
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const udp = dgram.createSocket("udp4");
    const datagrams = [];
    udp.on("message", (b) => datagrams.push(b.toString("utf8")));
    await new Promise((r) => udp.bind(0, "127.0.0.1", r));
    const fresh = oldHome();
    const jsonl = join(fresh, "out.jsonl");
    try {
      const port = server.address().port;
      // Old records carry no origin, so export leaves them out unless asked.
      const r = await runCli([
        "export",
        "--include-unknown",
        `--otlp=http://127.0.0.1:${port}`,
        `--webhook=http://127.0.0.1:${port}/hook`,
        `--jsonl=${jsonl}`,
        `--syslog=udp://127.0.0.1:${udp.address().port}`,
      ], fresh, { VANTIO_EXPORT_WEBHOOK_TOKEN: "test-token-not-secret" });
      assert.equal(r.code, 0, r.stderr);
      const deadline = Date.now() + 2000;
      while (datagrams.length === 0 && Date.now() < deadline) await new Promise((res) => setTimeout(res, 20));
      assert.deepEqual([...new Set(hits.map((h) => h.url))].sort(), ["/hook", "/v1/logs", "/v1/metrics", "/v1/traces"]);
      assert.ok(existsSync(jsonl));
      assert.ok(datagrams.length > 0, "syslog got nothing");
      const lines = readFileSync(jsonl, "utf8");
      for (const [where, text] of [["otlp+webhook", hits.map((h) => h.body).join("\n")], ["jsonl", lines], ["syslog", datagrams.join("\n")], ["stdout", r.stdout + r.stderr]]) {
        assertNoRaw(text, where);
      }
      // The masked forms and the normal path do reach the sinks.
      assert.ok(lines.includes("{secret}"), lines.slice(0, 600));
      assert.ok(lines.includes("/users/{email}/files/{id}"), lines.slice(0, 600));
      assert.ok(lines.includes(NORMAL), lines.slice(0, 600));
      assert.ok(hits.some((h) => h.body.includes("{secret}")), "otlp/webhook carry the masked path");
    } finally {
      server.close();
      udp.close();
      rmSync(fresh, { recursive: true, force: true });
    }
  });

  test("VANTIO_UNMASK=1 shows the raw stored path and warns once", async () => {
    const r = await runCli(["prove", "--run=0xaa01", "--json"], home, { VANTIO_UNMASK: "1" });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(FAKE_KEY));
    assert.equal(r.stderr.split("VANTIO_UNMASK=1: recorded paths, hosts, errors and MCP names are not masked").length - 1, 1, r.stderr);
  });
});
