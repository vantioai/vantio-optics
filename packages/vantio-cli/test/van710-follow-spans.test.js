// VAN-710: `vantio export --follow` sends one observation per recorded call,
// like the one-shot export, and the new_destination event in addition to it.
// Before the fix the first call to each new destination went out only as a
// new_destination event, so the collector got one span fewer per destination.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const features = require("../bin/optics-features.cjs");

// A collector stub: counts spans per /v1/traces request and log records.
async function collector() {
  const seen = { spans: [], logs: 0, traceRequests: 0 };
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const json = body ? JSON.parse(body) : {};
      if (req.url.endsWith("/v1/traces")) {
        seen.traceRequests += 1;
        for (const rs of json.resourceSpans || []) for (const ss of rs.scopeSpans || []) seen.spans.push(...(ss.spans || []));
      } else if (req.url.endsWith("/v1/logs")) {
        for (const rl of json.resourceLogs || []) for (const sl of rl.scopeLogs || []) seen.logs += (sl.logRecords || []).length;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { server, seen, url: `http://127.0.0.1:${server.address().port}` };
}

// The provider stub the program calls. It listens on every loopback address.
async function provider() {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => { hits += 1; res.writeHead(200, { "content-type": "application/json", "content-length": "2" }); res.end("{}"); });
  });
  await new Promise((r) => server.listen(0, r));
  return { server, port: server.address().port, hits: () => hits };
}

// 10 calls to 3 hosts this home has never seen: 4, 3 and 3.
const AGENT = `
import http from "node:http";
const port = Number(process.argv[2]);
const hosts = ["127.0.0.1", "127.0.0.1", "127.0.0.1", "127.0.0.1", "localhost", "localhost", "localhost", "127.0.0.2", "127.0.0.2", "127.0.0.2"];
for (const host of hosts) {
  await new Promise((r) => { const q = http.request({ host, port, method: "POST", path: "/v1/chat/completions" }, (res) => { res.resume(); res.on("end", r); }); q.on("error", r); q.end("{}"); });
}
`;

function env(home, extra = {}) {
  return Object.assign({ PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" }, extra);
}

async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 50));
  }
}

describe("VAN-710 export --follow: every call has its span", { skip: process.platform === "win32" && "loopback 127.0.0.2" }, () => {
  test("10 calls to 3 new hosts give 10 spans plus 3 new-destination events", { timeout: 90000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "van710-"));
    mkdirSync(join(home, ".vantio"), { recursive: true });
    writeFileSync(join(home, ".vantio", "live.jsonl"), "");
    const col = await collector();
    const prov = await provider();
    const out = join(home, "follow.jsonl");
    const follow = spawn(process.execPath, [CLI_PATH, "export", "--follow", `--otlp=${col.url}`, `--jsonl=${out}`], {
      env: env(home), stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    follow.stderr.on("data", (d) => { stderr += d; });
    try {
      await waitFor(() => stderr.includes("Following live events"), 15000);
      const agent = join(home, "agent.mjs");
      writeFileSync(agent, AGENT);
      const run = spawn(process.execPath, [CLI_PATH, "run", "node", agent, String(prov.port)], {
        env: env(home, { VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1,localhost,127.0.0.2" }), stdio: "ignore",
      });
      const code = await new Promise((r) => run.on("close", r));
      assert.equal(code, 0);
      assert.equal(prov.hits(), 10, "the provider stub got 10 calls");
      const lines = () => (existsSync(out) ? readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
      await waitFor(() => lines().length >= 13 && col.seen.spans.length >= 10, 20000);
      await new Promise((r) => setTimeout(r, 600)); // nothing more should arrive
      const events = lines();
      const observations = events.filter((e) => e.kind === "observation");
      const alerts = events.filter((e) => e.kind === "new_destination");
      assert.equal(observations.length, 10, "one observation per call");
      assert.equal(alerts.length, 3, "one new_destination event per new host");
      assert.deepEqual(new Set(alerts.map((e) => e.host)), new Set(["127.0.0.1", "localhost", "127.0.0.2"]));
      assert.equal(observations.filter((e) => e.flag === "new_destination").length, 3, "the first call to each host is flagged, as in one-shot export");
      assert.equal(col.seen.spans.length, 10, "the collector got one span per call");
      assert.equal(new Set(col.seen.spans.map((s) => s.spanId)).size, 10, "span ids are distinct");
      assert.equal(col.seen.logs, 13, "a log record per event");
      for (const span of col.seen.spans) {
        const verified = span.attributes.find((a) => a.key === "vantio.verified");
        assert.equal(verified && verified.value.boolValue, false);
      }
    } finally {
      follow.kill("SIGTERM");
      await new Promise((r) => follow.once("close", r));
      col.server.close();
      prov.server.close();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("VAN-710 live line to export events", () => {
  const line = (kind) => ({
    schema: "vantio.optics.live.v1",
    kind,
    flag: kind === "new_destination" ? "new_destination" : null,
    flag_label: kind === "new_destination" ? "New destination" : null,
    time: "2026-12-12T00:00:00.000Z",
    program: "agent",
    destination: "llm.example.test",
    trace_id: "0x710",
    method: "POST",
    bytes: 2,
    http_status: 200,
    origin: "real",
  });

  test("a new_destination line gives the call's observation and the flag event, with distinct span ids", () => {
    const [observation, alert, extra] = features.liveToExportEvents(line("new_destination"));
    assert.equal(extra, undefined);
    assert.equal(observation.kind, "observation");
    assert.equal(observation.flag, "new_destination");
    assert.equal(observation.bytes, 2);
    assert.equal(alert.kind, "new_destination");
    assert.notEqual(observation.otel_span_id, alert.otel_span_id);
    const payload = features.otlpPayloads([observation, alert], {});
    const spans = payload.traces.resourceSpans[0].scopeSpans[0].spans;
    assert.equal(spans.length, 1);
  });

  test("two calls to one destination in the same millisecond get distinct span ids", () => {
    const home = mkdtempSync(join(tmpdir(), "van710-same-ms-"));
    try {
      const path = join(home, "live.jsonl");
      writeFileSync(path, `${JSON.stringify(line("observation"))}\n${JSON.stringify(line("observation"))}\n`);
      const chunk = features.readLiveChunk(path, 0);
      assert.equal(chunk.events.length, 2);
      const ids = chunk.events.flatMap((e) => features.liveToExportEvents(e)).map((e) => e.otel_span_id);
      assert.equal(new Set(ids).size, 2, JSON.stringify(ids));
      // Negative case: the same line read again gives the same span id.
      const again = features.readLiveChunk(path, 0).events.flatMap((e) => features.liveToExportEvents(e)).map((e) => e.otel_span_id);
      assert.deepEqual(again, ids);
      // The line's place is not part of the event itself.
      assert.equal(Object.keys(chunk.events[0]).includes("lineKey"), false);
      assert.equal(JSON.stringify(chunk.events[0]).includes("lineKey"), false);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: an observation line is unchanged: one event, no flag", () => {
    const events = features.liveToExportEvents(line("observation"));
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, "observation");
    assert.equal(events[0].flag, null);
  });
});
