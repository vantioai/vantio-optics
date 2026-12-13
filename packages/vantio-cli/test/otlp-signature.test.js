// VAN-598 (VAN-166 observe-only option): an observation is exported and marked
// unverified. It is never dropped, and nothing in it can make it verified.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { generateKeyPairSync, sign } from "node:crypto";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import dgram from "node:dgram";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const features = require("../bin/optics-features.cjs");
const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "vantio.js");

function observation(extra = {}) {
  return {
    schema: "vantio.optics.export.v1",
    kind: "observation",
    time: "2026-12-07T00:00:00.000Z",
    program: "agent.js",
    destination: "billing.internal.example",
    method: "POST",
    bytes: 10,
    optics_status: "OBSERVED",
    ...extra,
  };
}

function withEphemeralSignature(event) {
  const { privateKey } = generateKeyPairSync("ed25519");
  const body = Buffer.from(JSON.stringify({ ...event, signature: undefined }));
  return { ...event, signature: sign(null, body, privateKey).toString("base64") };
}

const attr = (list, key) => (list || []).find((a) => a.key === key);

function spansOf(events) {
  const payloads = features.otlpPayloads(events, { hostname: "box", platform: "linux" });
  return payloads.traces.resourceSpans[0].scopeSpans[0].spans;
}

function assertUnverified(span, reason) {
  assert.deepEqual(attr(span.attributes, "vantio.verified").value, { boolValue: false });
  assert.deepEqual(attr(span.attributes, "vantio.verification").value, { stringValue: reason });
}

test("an unsigned OTLP observation is exported and marked unverified", () => {
  const spans = spansOf([observation()]);
  assert.equal(spans.length, 1);
  assertUnverified(spans[0], "unsigned");
});

test("an empty signature is exported as unsigned", () => {
  const spans = spansOf([observation({ signature: "" })]);
  assert.equal(spans.length, 1);
  assertUnverified(spans[0], "unsigned");
});

test("a forged unsigned observation that claims to be verified is not marked verified", () => {
  const forged = observation({ verified: true, verification: "ok", "vantio.verified": true });
  const spans = spansOf([forged]);
  assert.equal(spans.length, 1);
  assertUnverified(spans[0], "unsigned");
  const pub = features.publicExportEvent(forged);
  assert.equal(pub.verified, false);
  assert.equal(pub.verification, "unsigned");
});

test("a forged signature field is not marked verified", () => {
  const forged = observation({ signature: "Zm9yZ2Vk", verified: true });
  const spans = spansOf([forged]);
  assert.equal(spans.length, 1);
  assertUnverified(spans[0], "unverifiable");
  assert.equal(features.publicExportEvent(forged).verified, false);
});

test("a well-formed signature is not marked verified, because the CLI has no key to check it", () => {
  const spans = spansOf([withEphemeralSignature(observation())]);
  assert.equal(spans.length, 1);
  assertUnverified(spans[0], "unverifiable");
});

test("no OTLP attribute, JSON line, or syslog line says verified true", () => {
  const events = [observation(), observation({ signature: "x", verified: true }), observation({ kind: "new_destination", verified: true })];
  const payloads = JSON.stringify(features.otlpPayloads(events, { hostname: "box", platform: "linux" }));
  assert.doesNotMatch(payloads, /"vantio\.verified","value":\{"boolValue":true\}/);
  for (const line of features.formatJsonLines(events).trim().split("\n")) {
    assert.equal(JSON.parse(line).verified, false);
  }
  const syslog = features.formatSyslogLines(events, { hostname: "box" });
  assert.doesNotMatch(syslog, /"verified":true/);
  assert.equal(syslog.match(/"verified":false/g).length, events.length);
});

// End to end: run files on disk, `vantio export` to a local collector.
function homeWithCalls(calls) {
  const home = mkdtempSync(join(tmpdir(), "van598-"));
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true });
  writeFileSync(join(runs, "van598run.json"), JSON.stringify({
    vantio_run_log: "1",
    trace_id: "van598run",
    program: "agent.js",
    origin: "real",
    generated_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    summary: { total_calls: calls.length, total_bytes: calls.reduce((n, c) => n + c.bytes, 0), hosts: calls.map((c) => c.hostname) },
    calls,
  }));
  return home;
}

async function exportTo(home, extraArgs = []) {
  const got = {};
  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      got[req.url] = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    const child = spawn(process.execPath, [
      CLI_PATH, "export",
      `--otlp=http://127.0.0.1:${port}`,
      `--webhook=http://127.0.0.1:${port}/hook`,
      ...extraArgs,
    ], { env: { PATH: process.env.PATH, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const code = await new Promise((resolve) => {
      const killer = setTimeout(() => child.kill("SIGKILL"), 15000);
      child.on("close", (c) => { clearTimeout(killer); resolve(c); });
    });
    assert.equal(code, 0, stderr);
  } finally {
    server.close();
  }
  return got;
}

const CALL = { hostname: "llm.example.test", provider: "unknown", bytes: 300, action: "OBSERVED", mediation: "node_curl", method: "POST" };

test("vantio export --otlp: a normal run's call spans reach the collector, marked unverified", { timeout: 60000 }, async () => {
  const home = homeWithCalls([CALL, { ...CALL, hostname: "api.example.test" }]);
  const jsonl = join(home, "out.jsonl");
  const udp = dgram.createSocket("udp4");
  const syslogLines = [];
  udp.on("message", (buf) => syslogLines.push(buf.toString("utf8")));
  await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
  let got;
  try {
    got = await exportTo(home, [`--jsonl=${jsonl}`, `--syslog=udp://127.0.0.1:${udp.address().port}`]);
    const deadline = Date.now() + 1000;
    while (!syslogLines.length && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
  } finally {
    udp.close();
  }
  // Call spans only (kind client). VAN-594 adds one root span per run.
  const spans = got["/v1/traces"].resourceSpans[0].scopeSpans[0].spans.filter((span) => span.kind === 3);
  assert.equal(spans.length, 2);
  for (const span of spans) assertUnverified(span, "unsigned");
  const points = got["/v1/metrics"].resourceMetrics[0].scopeMetrics[0].metrics[0].gauge.dataPoints;
  assert.equal(points.length, 2);
  const records = got["/v1/logs"].resourceLogs[0].scopeLogs[0].logRecords;
  for (const record of records) assert.deepEqual(attr(record.attributes, "vantio.verified").value, { boolValue: false });
  for (const event of got["/hook"].events) assert.equal(event.verified, false);
  for (const line of readFileSync(jsonl, "utf8").trim().split("\n")) assert.equal(JSON.parse(line).verified, false);
  assert.ok(syslogLines.length > 0);
  assert.doesNotMatch(syslogLines.join(""), /"verified":true/);
  assert.match(syslogLines.join(""), /"verified":false/);
});

test("vantio export --otlp: a run file with a forged signature and verified flag is exported unverified", { timeout: 60000 }, async () => {
  const home = homeWithCalls([{ ...CALL, signature: "Zm9yZ2Vk", verified: true }]);
  const got = await exportTo(home);
  // Call spans only (kind client). VAN-594 adds one root span per run.
  const spans = got["/v1/traces"].resourceSpans[0].scopeSpans[0].spans.filter((span) => span.kind === 3);
  assert.equal(spans.length, 1);
  assertUnverified(spans[0], "unverifiable");
  const raw = JSON.stringify(got);
  assert.doesNotMatch(raw, /Zm9yZ2Vk/);
  assert.doesNotMatch(raw, /"key":"vantio\.verified","value":\{"boolValue":true\}/);
  assert.doesNotMatch(raw, /"verified":true/);
  for (const event of got["/hook"].events) {
    assert.equal(event.verified, false);
    assert.equal(event.verification, "unverifiable");
  }
});
