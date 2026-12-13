// VAN-594: OTLP export with W3C trace and span ids, one span per call, a root
// span per run, traceparent reuse, and GenAI / MCP attribute names. The
// collector here is a local OTLP/HTTP fixture that decodes the JSON payloads.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const ctx = require("../bin/optics-trace-context.cjs");
const semconv = require("../bin/optics-otel-semconv.cjs");
const features = require("../bin/optics-features.cjs");
const grpc = require("../bin/optics-otlp-grpc.cjs");

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "..", "bin", "vantio.js");
const INTERCEPTOR = join(__dirname, "..", "bin", "interceptor.cjs");

const PROMPT = "PROMPT-CANARY-594";
const COMPLETION = "COMPLETION-CANARY-594";
const SECRET = "SECRET-CANARY-594";
const APP_TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const APP_PARENT = "00f067aa0ba902b7";
const HDR_TRACE = "0af7651916cd43dd8448eb211c80319c";
const HDR_PARENT = "b7ad6b7169203331";

const HEX32 = /^[0-9a-f]{32}$/;
const HEX16 = /^[0-9a-f]{16}$/;

function attr(list, key) {
  const found = (list || []).find((a) => a.key === key);
  if (!found) return undefined;
  const v = found.value;
  if (v.stringValue != null) return v.stringValue;
  if (v.intValue != null) return Number(v.intValue);
  if (v.boolValue != null) return v.boolValue;
  return v;
}

function spawnCollect(args, env, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: process.env.PATH, VANTIO_TELEMETRY_DISABLED: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function listen(handler) {
  const server = http.createServer(handler);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function close(server) {
  if (typeof server.closeAllConnections === "function") server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

// OTLP/HTTP collector fixture. Decodes each JSON body and keeps the raw text.
async function collector() {
  const got = { raw: {}, json: {}, contentType: {} };
  const server = await listen((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      got.raw[req.url] = text;
      got.contentType[req.url] = req.headers["content-type"];
      got.json[req.url] = JSON.parse(text);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  return { server, got, base: `http://127.0.0.1:${server.address().port}` };
}

async function exportTo(home) {
  const sink = await collector();
  try {
    const out = await spawnCollect([CLI, "export", `--otlp=${sink.base}`], { HOME: home });
    assert.equal(out.code, 0, out.stderr);
  } finally {
    await close(sink.server);
  }
  const scopeSpans = sink.got.json["/v1/traces"].resourceSpans[0].scopeSpans[0];
  return {
    got: sink.got,
    scopeSpans,
    spans: scopeSpans.spans,
    logs: sink.got.json["/v1/logs"].resourceLogs[0].scopeLogs[0].logRecords,
    raw: Object.values(sink.got.raw).join("\n"),
  };
}

function assertValidIds(spans) {
  const seen = new Set();
  for (const span of spans) {
    assert.match(span.traceId, HEX32, JSON.stringify(span));
    assert.match(span.spanId, HEX16, JSON.stringify(span));
    assert.ok(!/^0+$/.test(span.traceId) && !/^0+$/.test(span.spanId), JSON.stringify(span));
    if (span.parentSpanId != null) {
      assert.match(span.parentSpanId, HEX16);
      assert.ok(!/^0+$/.test(span.parentSpanId));
    }
    assert.ok(!seen.has(span.spanId), `span id ${span.spanId} is used twice`);
    seen.add(span.spanId);
  }
}

const AGENT = `
const port = Number(process.env.LLM_PORT);
const base = "http://127.0.0.1:" + port;
const body = JSON.stringify({ model: "m", messages: [{ role: "user", content: process.env.PROMPT_TEXT }] });
const headers = { "content-type": "application/json", authorization: "Bearer " + process.env.SECRET_TEXT };
(async () => {
  for (const [path, extra] of [
    ["/v1/chat/completions", {}],
    ["/v1/embeddings", { traceparent: process.env.HDR_TP }],
    ["/v1/messages", { traceparent: "00-00000000000000000000000000000000-" + "b7ad6b7169203331" + "-01" }],
  ]) {
    const res = await fetch(base + path + "?key=" + process.env.SECRET_TEXT, { method: "POST", headers: { ...headers, ...extra }, body });
    await res.text();
  }
})();
`;

async function recordRun(home, env) {
  const llm = await listen((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: COMPLETION } }] }));
    });
  });
  try {
    const out = await spawnCollect(["--require", INTERCEPTOR, "-e", AGENT], {
      HOME: home,
      VANTIO_TRACE_ID: "van594run",
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      LLM_PORT: String(llm.address().port),
      PROMPT_TEXT: PROMPT,
      SECRET_TEXT: SECRET,
      HDR_TP: `00-${HDR_TRACE}-${HDR_PARENT}-01`,
      ...env,
    });
    assert.equal(out.code, 0, out.stderr);
  } finally {
    await close(llm);
  }
  return JSON.parse(readFileSync(join(home, ".vantio", "runs", "van594run.json"), "utf8"));
}

describe("traceparent parsing", () => {
  test("a valid traceparent gives its trace and parent ids", () => {
    assert.deepEqual(ctx.parseTraceparent(`00-${APP_TRACE}-${APP_PARENT}-01`), { trace_id: APP_TRACE, span_id: APP_PARENT });
    assert.deepEqual(ctx.parseTraceparent(`00-${APP_TRACE}-${APP_PARENT}-00`), { trace_id: APP_TRACE, span_id: APP_PARENT });
    // A later version may add fields after the flags.
    assert.deepEqual(ctx.parseTraceparent(`01-${APP_TRACE}-${APP_PARENT}-01-extra`), { trace_id: APP_TRACE, span_id: APP_PARENT });
  });

  test("an invalid traceparent is ignored", () => {
    for (const bad of [
      undefined,
      null,
      42,
      "",
      "garbage",
      `00-${"0".repeat(32)}-${APP_PARENT}-01`,
      `00-${APP_TRACE}-${"0".repeat(16)}-01`,
      `ff-${APP_TRACE}-${APP_PARENT}-01`,
      `00-${APP_TRACE.toUpperCase()}-${APP_PARENT}-01`,
      `00-${APP_TRACE.slice(1)}-${APP_PARENT}-01`,
      `00-${APP_TRACE}-${APP_PARENT}-01-extra`,
      `00-${APP_TRACE}-${APP_PARENT}`,
      `0-${APP_TRACE}-${APP_PARENT}-01`,
    ]) {
      assert.equal(ctx.parseTraceparent(bad), null, String(bad));
    }
  });

  test("only the traceparent entry is read from headers, in any shape", () => {
    const tp = `00-${APP_TRACE}-${APP_PARENT}-01`;
    const want = { trace_id: APP_TRACE, span_id: APP_PARENT };
    assert.deepEqual(ctx.traceparentFromHeaders(new Headers({ traceparent: tp })), want);
    assert.deepEqual(ctx.traceparentFromHeaders({ TraceParent: tp, authorization: "x" }), want);
    assert.deepEqual(ctx.traceparentFromHeaders(["Authorization", "x", "traceparent", tp]), want);
    assert.deepEqual(ctx.traceparentFromHeaders([["traceparent", tp]]), want);
    assert.equal(ctx.traceparentFromHeaders({ authorization: tp }), null);
    assert.equal(ctx.traceparentFromHeaders(["traceparent-x", tp]), null);
    assert.equal(ctx.traceparentFromHeaders(null), null);
  });

  test("random ids are lowercase hex of the right width and never all zeros", () => {
    for (let i = 0; i < 50; i += 1) {
      assert.ok(ctx.isTraceId(ctx.randomTraceId()));
      assert.ok(ctx.isSpanId(ctx.randomSpanId()));
    }
    assert.equal(ctx.isTraceId("0".repeat(32)), false);
    assert.equal(ctx.isSpanId("0".repeat(16)), false);
  });
});

describe("semantic convention mapping", () => {
  test("paths are masked, and operation and model come from the path only", () => {
    assert.equal(semconv.maskUrlPath("/v1/threads/thread_abc123DEF456ghi789jkl/runs"), "/v1/threads/{id}/runs");
    assert.equal(semconv.maskUrlPath("/v1/files/12345/content"), "/v1/files/{id}/content");
    assert.equal(semconv.maskUrlPath("/v1/projects/my-project/locations/us-central1/publishers/google/models/gemini-2.0-flash:generateContent"),
      "/v1/projects/{id}/locations/us-central1/publishers/google/models/gemini-2.0-flash:generateContent");
    assert.equal(semconv.maskUrlPath("/v1/chat/completions"), "/v1/chat/completions");
    assert.equal(semconv.maskUrlPath("/v1/embeddings/text-embedding-3-small"), "/v1/embeddings/text-embedding-3-small");
    assert.equal(semconv.operationName("/v1/chat/completions"), "chat");
    assert.equal(semconv.operationName("/v1/messages"), "chat");
    assert.equal(semconv.operationName("/v1/completions"), "text_completion");
    assert.equal(semconv.operationName("/v1/embeddings"), "embeddings");
    assert.equal(semconv.operationName("/v1beta/models/gemini-2.0-flash:generateContent"), "generate_content");
    assert.equal(semconv.operationName("/v1/models"), null);
    assert.equal(semconv.requestModel("/v1beta/models/gemini-2.0-flash:generateContent"), "gemini-2.0-flash");
    assert.equal(semconv.requestModel("/model/anthropic.claude-3-haiku-20240307-v1%3A0/converse"), "anthropic.claude-3-haiku-20240307-v1:0");
    assert.equal(semconv.requestModel("/model/arn%3Aaws%3Abedrock%3Aus-east-1%3A123456789012%3Ax/converse"), null);
    assert.equal(semconv.requestModel("/v1/chat/completions"), null);
    assert.equal(semconv.providerName("google"), "gcp.gemini");
    assert.equal(semconv.providerName("azure_openai"), "azure.ai.openai");
    assert.equal(semconv.providerName("other"), null);
  });
});

describe("OTLP export against a local collector", { timeout: 120000 }, () => {
  test("a recorded run is one trace with a root span; calls are children; TRACEPARENT and the header are reused", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-"));
    try {
      const log = await recordRun(home, { TRACEPARENT: `00-${APP_TRACE}-${APP_PARENT}-01` });
      assert.equal(log.otel.trace_id, APP_TRACE);
      assert.equal(log.otel.parent_span_id, APP_PARENT);
      assert.equal(log.calls.length, 3);
      // Only the ids of the header are kept, never the header itself.
      assert.deepEqual(log.calls[1].otel_parent, { trace_id: HDR_TRACE, span_id: HDR_PARENT });
      assert.equal(log.calls[0].otel_parent, undefined);
      assert.equal(log.calls[2].otel_parent, undefined, "an all-zero header trace id is ignored");

      const { spans, logs, raw, got } = await exportTo(home);
      assert.equal(got.contentType["/v1/traces"], "application/json");
      assertValidIds(spans);
      const roots = spans.filter((s) => s.kind === 1);
      const calls = spans.filter((s) => s.kind === 3);
      assert.equal(roots.length, 1);
      assert.equal(calls.length, 3, "one span per recorded call");
      const [root] = roots;
      assert.equal(root.traceId, APP_TRACE, "the run joins the app's trace");
      assert.equal(root.parentSpanId, APP_PARENT);
      assert.equal(root.spanId, log.otel.span_id);

      const byPath = (p) => calls.find((s) => attr(s.attributes, "url.path") === p);
      const chat = byPath("/v1/chat/completions");
      const embed = byPath("/v1/embeddings");
      const msgs = byPath("/v1/messages");
      assert.equal(chat.traceId, APP_TRACE);
      assert.equal(chat.parentSpanId, root.spanId);
      assert.equal(chat.spanId, log.calls[0].span_id);
      assert.equal(msgs.traceId, APP_TRACE, "an invalid header falls back to the run trace");
      assert.equal(msgs.parentSpanId, root.spanId);
      assert.equal(embed.traceId, HDR_TRACE, "a valid traceparent header on the call is reused");
      assert.equal(embed.parentSpanId, HDR_PARENT);
      for (const span of calls) {
        assert.equal(attr(span.attributes, "server.address"), "127.0.0.1");
        assert.equal(attr(span.attributes, "server.port"), Number(log.calls[0].port));
        assert.equal(attr(span.attributes, "http.request.method"), "POST");
        assert.equal(attr(span.attributes, "http.response.status_code"), 200);
        assert.equal(attr(span.attributes, "vantio.trace_id"), "van594run");
      }
      // Log records point at the call spans.
      const spanIds = new Set(calls.map((s) => s.spanId));
      assert.ok(logs.filter((r) => r.body.stringValue === "Observed").every((r) => spanIds.has(r.spanId)));

      // Metadata only: no prompt, completion, body, query, or header value.
      for (const needle of [PROMPT, COMPLETION, SECRET, "Bearer", "messages\":", "?key="]) {
        assert.ok(!raw.includes(needle), `${needle} reached the export`);
      }
      const runText = readFileSync(join(home, ".vantio", "runs", "van594run.json"), "utf8");
      for (const needle of [PROMPT, COMPLETION, SECRET, "Bearer", `00-${HDR_TRACE}`]) {
        assert.ok(!runText.includes(needle), `${needle} reached the run record`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an invalid TRACEPARENT is ignored: the run gets a new random trace and no parent", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-bad-"));
    const bad = `00-${"0".repeat(32)}-${APP_PARENT}-01`;
    try {
      const log = await recordRun(home, { TRACEPARENT: bad });
      assert.match(log.otel.trace_id, HEX32);
      assert.notEqual(log.otel.trace_id, "0".repeat(32));
      assert.equal(log.otel.parent_span_id, null);
      const { spans } = await exportTo(home);
      assertValidIds(spans);
      const root = spans.find((s) => s.kind === 1);
      assert.equal(root.traceId, log.otel.trace_id);
      assert.equal(root.parentSpanId, undefined);
      assert.ok(!spans.some((s) => s.parentSpanId === APP_PARENT), "nothing is parented on the invalid traceparent");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("GenAI and MCP attributes, the schema URL, and the convention version", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-attrs-"));
    const runs = join(home, ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    const runTrace = "11111111111111111111111111111111";
    const runSpan = "2222222222222222";
    try {
      writeFileSync(join(runs, "attrs.json"), JSON.stringify({
        vantio_run_log: "1",
        origin: "real",
        trace_id: "van594attrs",
        otel: { trace_id: runTrace, span_id: runSpan, parent_span_id: null },
        program: "agent.js",
        pid: 4242,
        started_at: "2026-12-08T10:00:00.000Z",
        generated_at: "2026-12-08T10:00:05.000Z",
        calls: [
          { hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/chat/completions", scheme: "https", port: 443, status: 200, bytes: 10, ts: "2026-12-08T10:00:01.000Z", span_id: "3333333333333333", prompt: PROMPT, body: COMPLETION },
          { hostname: "generativelanguage.googleapis.com", provider: "google", method: "POST", path: "/v1beta/models/gemini-2.0-flash:streamGenerateContent", scheme: "https", status: 429, bytes: 0, ts: "2026-12-08T10:00:02.000Z", span_id: "4444444444444444" },
          { hostname: "api.openai.com", provider: "openai", method: "GET", path: "/v1/threads/thread_abc123DEF456ghi789jkl/runs", scheme: "https", port: 443, status: 200, ts: "2026-12-08T10:00:03.000Z", span_id: "5555555555555555" },
          { hostname: "llm.example.test", provider: "other", method: "CURL", path: null, scheme: "http", port: 8080, status: null, ts: "2026-12-08T10:00:04.000Z", span_id: "0000000000000000" },
        ],
      }));
      writeFileSync(join(home, ".vantio", "mcp-observations.jsonl"), `${JSON.stringify({
        schema: "vantio.mcp_observation.v1",
        at: "2026-12-08T10:00:03.500Z",
        transport: "stdio",
        direction: "client_to_server",
        server_id: "files",
        method: "tools/call",
        method_class: "known",
        tool_name: "read_file",
        findings: [],
        decision: { action: "ALLOW", reason: "allow" },
        retention: { payload: false, values: false },
      })}\n`);
      const { spans, scopeSpans, raw } = await exportTo(home);
      assertValidIds(spans);
      assert.equal(scopeSpans.scope.name, "vantio.optics");
      assert.match(scopeSpans.scope.version, /^\d+\.\d+\.\d+/);
      assert.equal(scopeSpans.schemaUrl, `https://opentelemetry.io/schemas/${semconv.SEMCONV_VERSION}`);
      assert.equal(attr(scopeSpans.scope.attributes, "vantio.semconv.gen_ai.status"), "development");
      assert.equal(attr(scopeSpans.scope.attributes, "vantio.semconv.mcp.status"), "development");

      const chat = spans.find((s) => s.spanId === "3333333333333333");
      assert.equal(chat.name, "chat");
      assert.equal(chat.traceId, runTrace);
      assert.equal(chat.parentSpanId, runSpan);
      assert.equal(attr(chat.attributes, "gen_ai.provider.name"), "openai");
      assert.equal(attr(chat.attributes, "gen_ai.operation.name"), "chat");
      assert.equal(attr(chat.attributes, "gen_ai.request.model"), undefined, "the model is not in the path");
      assert.equal(attr(chat.attributes, "server.address"), "api.openai.com");
      assert.equal(attr(chat.attributes, "server.port"), 443);
      assert.equal(attr(chat.attributes, "vantio.provider"), "openai");

      const gem = spans.find((s) => s.spanId === "4444444444444444");
      assert.equal(gem.name, "generate_content gemini-2.0-flash");
      assert.equal(attr(gem.attributes, "gen_ai.provider.name"), "gcp.gemini");
      assert.equal(attr(gem.attributes, "gen_ai.request.model"), "gemini-2.0-flash");
      assert.equal(attr(gem.attributes, "server.port"), 443, "default port of the scheme");
      assert.equal(attr(gem.attributes, "error.type"), "429");
      assert.equal(gem.status.code, 2);

      const masked = spans.find((s) => s.spanId === "5555555555555555");
      assert.equal(attr(masked.attributes, "url.path"), "/v1/threads/{id}/runs");
      assert.equal(attr(masked.attributes, "gen_ai.operation.name"), undefined);
      assert.ok(!raw.includes("thread_abc123DEF456ghi789jkl"));

      // A call that is not to a known provider gets no gen_ai.* attributes. An
      // all-zero span id in a record is not used.
      const other = spans.find((s) => attr(s.attributes, "server.address") === "llm.example.test");
      assert.notEqual(other.spanId, "0000000000000000");
      assert.equal(attr(other.attributes, "gen_ai.provider.name"), undefined);
      assert.equal(attr(other.attributes, "http.request.method"), "_OTHER");
      assert.equal(attr(other.attributes, "http.request.method_original"), "CURL");
      assert.equal(attr(other.attributes, "server.port"), 8080);

      const mcp = spans.find((s) => attr(s.attributes, "mcp.method.name") === "tools/call");
      assert.equal(mcp.name, "tools/call read_file");
      assert.equal(mcp.kind, 3);
      assert.equal(attr(mcp.attributes, "gen_ai.tool.name"), "read_file");
      assert.equal(attr(mcp.attributes, "gen_ai.operation.name"), "execute_tool");
      assert.equal(attr(mcp.attributes, "server.address"), undefined);
      assert.equal(attr(mcp.attributes, "http.request.method"), undefined);

      const root = spans.find((s) => s.kind === 1);
      assert.equal(root.spanId, runSpan);
      assert.equal(root.parentSpanId, undefined);
      assert.equal(root.startTimeUnixNano, "1796724000000000000");
      assert.equal(root.endTimeUnixNano, "1796724005000000000");
      assert.equal(spans.filter((s) => s.kind === 1).length, 1);
      assert.ok(!raw.includes(PROMPT) && !raw.includes(COMPLETION));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a record from before this change keeps its derived trace id and still gets a root and child spans", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-legacy-"));
    const runs = join(home, ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    try {
      writeFileSync(join(runs, "old.json"), JSON.stringify({
        vantio_run_log: "1",
        // Export keeps only real-origin records (VAN-600). This record has no otel ids.
        origin: "real",
        trace_id: "0xlegacy594",
        program: "agent.js",
        started_at: "2026-12-08T10:00:00.000Z",
        generated_at: "2026-12-08T10:00:05.000Z",
        calls: [
          { hostname: "api.anthropic.com", provider: "anthropic", method: "POST", path: "/v1/messages", status: 200, ts: "2026-12-08T10:00:01.000Z" },
          { hostname: "api.anthropic.com", provider: "anthropic", method: "POST", path: "/v1/messages", status: 200, ts: "2026-12-08T10:00:02.000Z" },
        ],
      }));
      const { spans } = await exportTo(home);
      assertValidIds(spans);
      const digest = createHash("sha256").update("0xlegacy594").digest("hex").slice(0, 32);
      assert.ok(spans.every((s) => s.traceId === digest), "the trace id is the same digest as before");
      const root = spans.find((s) => s.kind === 1);
      const calls = spans.filter((s) => s.kind === 3);
      assert.equal(calls.length, 2);
      assert.ok(calls.every((s) => s.parentSpanId === root.spanId));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("gRPC encoding carries the parent span id, the schema URL, and bool attributes", () => {
  const payloads = features.otlpPayloads([{
    kind: "observation",
    source_kind: "connection",
    time: "2026-12-08T10:00:01.000Z",
    program: "agent.js",
    destination: "api.openai.com",
    method: "POST",
    path: "/v1/chat/completions",
    provider: "openai",
    trace_id: "x",
    otel_trace_id: APP_TRACE,
    otel_span_id: "3333333333333333",
    otel_parent_span_id: APP_PARENT,
    otel_run: null,
    no_host: true,
  }], { hostname: "box" });
  const encoded = grpc.encodeOtlpGrpc(payloads).traces;
  assert.ok(encoded.includes(Buffer.from(APP_PARENT, "hex")), "parent span id bytes are present");
  assert.ok(encoded.includes(Buffer.from(semconv.SCHEMA_URL)), "schema URL is present");
  assert.ok(encoded.includes(Buffer.from("vantio.no_host")), "bool attribute is encoded");
  assert.ok(encoded.includes(Buffer.from("gen_ai.provider.name")));
});

// Follow-ups from the full product test of the trust-release candidate with
// this PR: root spans were not marked, Python ignored TRACEPARENT and wrote
// no W3C ids, and calls seen only from /proc had no span id of their own.
const FEATURES_PATH = join(__dirname, "..", "bin", "optics-features.cjs");
const PY_SDK_DIR = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const HAS_PYTHON = existsSync(join(PY_SDK_DIR, "vantio", "__init__.py"))
  && spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;

const PY_AGENT = `import os, sys, urllib.request
base = sys.argv[1]
for path in ("/v1/chat/completions", "/v1/embeddings"):
    req = urllib.request.Request(base + path + "?key=" + os.environ["SECRET_TEXT"], data=os.environ["PROMPT_TEXT"].encode(), method="POST", headers={"authorization": "Bearer " + os.environ["SECRET_TEXT"]})
    urllib.request.urlopen(req, timeout=5).read()
`;

function onlyRunFile(home) {
  const dir = join(home, ".vantio", "runs");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1, files.join(","));
  return JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
}

async function recordPythonRun(home, env) {
  const llm = await listen((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: COMPLETION } }] }));
    });
  });
  try {
    const agent = join(home, "agent.py");
    writeFileSync(agent, PY_AGENT);
    const out = await spawnCollect([CLI, "run", "python3", agent, `http://127.0.0.1:${llm.address().port}`], {
      HOME: home,
      PYTHONPATH: PY_SDK_DIR,
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      PROMPT_TEXT: PROMPT,
      SECRET_TEXT: SECRET,
      ...env,
    }, 60000);
    assert.equal(out.code, 0, out.stderr);
  } finally {
    await close(llm);
  }
  return onlyRunFile(home);
}

// What `vantio run` writes for a program it saw only from /proc. The writer
// runs in a child so it reads this test's HOME and TRACEPARENT.
async function recordProcRun(home, env, existing) {
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true });
  if (existing) writeFileSync(join(runs, "van594proc.json"), JSON.stringify(existing));
  const script = `
const { recordWrappedRun } = require(${JSON.stringify(FEATURES_PATH)});
recordWrappedRun({
  traceId: "van594proc", program: "agent", pid: 900, ppid: 1, startedAt: "2026-12-08T10:00:00.000Z",
  processes: [{ pid: 901, ppid: 900, program: "curl" }],
  connections: [{ destination: "api.openai.com", port: 443, pid: 901, ppid: 900, program: "curl" },
                { destination: "api.anthropic.com", port: 443, pid: 901, ppid: 900, program: "curl" }],
  exitCode: 0,
});
`;
  const out = await spawnCollect(["-e", script], { HOME: home, ...env });
  assert.equal(out.code, 0, out.stderr);
  return JSON.parse(readFileSync(join(runs, "van594proc.json"), "utf8"));
}

describe("VAN-594 follow-ups against the local collector", { timeout: 180000 }, () => {
  test("the root span carries vantio.verified=false and vantio.verification, as call spans and logs do", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-rootv-"));
    const runs = join(home, ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    try {
      writeFileSync(join(runs, "rootv.json"), JSON.stringify({
        vantio_run_log: "1",
        origin: "real",
        trace_id: "van594rootv",
        otel: { trace_id: "11111111111111111111111111111111", span_id: "2222222222222222", parent_span_id: null },
        program: "agent.js",
        started_at: "2026-12-08T10:00:00.000Z",
        generated_at: "2026-12-08T10:00:05.000Z",
        calls: [
          { hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/chat/completions", status: 200, ts: "2026-12-08T10:00:01.000Z", span_id: "3333333333333333" },
          // A forged signature and verified flag change nothing on the root.
          { hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/chat/completions", status: 200, ts: "2026-12-08T10:00:02.000Z", span_id: "4444444444444444", signature: "Zm9yZ2Vk", verified: true },
        ],
      }));
      const { spans, logs, raw } = await exportTo(home);
      const roots = spans.filter((s) => s.kind === 1);
      assert.equal(roots.length, 1);
      assert.equal(attr(roots[0].attributes, "vantio.verified"), false);
      assert.equal(attr(roots[0].attributes, "vantio.verification"), "unsigned");
      for (const span of spans) {
        assert.equal(attr(span.attributes, "vantio.verified"), false, span.name);
        assert.match(attr(span.attributes, "vantio.verification"), /^(unsigned|unverifiable)$/, span.name);
      }
      for (const record of logs) assert.equal(attr(record.attributes, "vantio.verified"), false);
      assert.doesNotMatch(raw, /"key":"vantio\.verified","value":\{"boolValue":true\}/);
      assert.ok(!raw.includes("Zm9yZ2Vk"));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Python: a valid TRACEPARENT is reused and every call gets a W3C span id under the run's root", { skip: !HAS_PYTHON && "python3 or the SDK tree is missing" }, async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-py-"));
    try {
      const log = await recordPythonRun(home, { TRACEPARENT: `00-${APP_TRACE}-${APP_PARENT}-01` });
      assert.equal(log.runtime, "python");
      assert.equal(log.otel.trace_id, APP_TRACE);
      assert.equal(log.otel.parent_span_id, APP_PARENT);
      assert.match(log.otel.span_id, HEX16);
      const pyCalls = log.calls.filter((c) => c.hostname === "127.0.0.1");
      assert.equal(pyCalls.length, 2);
      for (const call of pyCalls) assert.match(call.span_id, HEX16);
      assert.notEqual(pyCalls[0].span_id, pyCalls[1].span_id);

      const { spans, raw } = await exportTo(home);
      assertValidIds(spans);
      const root = spans.find((s) => s.kind === 1);
      assert.equal(root.traceId, APP_TRACE, "the Python run joins the app's trace");
      assert.equal(root.parentSpanId, APP_PARENT);
      assert.equal(root.spanId, log.otel.span_id);
      const calls = spans.filter((s) => s.kind === 3 && attr(s.attributes, "server.address") === "127.0.0.1");
      assert.equal(calls.length, 2);
      for (const span of calls) {
        assert.equal(span.traceId, APP_TRACE);
        assert.equal(span.parentSpanId, root.spanId);
      }
      assert.deepEqual(calls.map((s) => s.spanId).sort(), pyCalls.map((c) => c.span_id).sort());
      for (const needle of [PROMPT, COMPLETION, SECRET, "Bearer", "?key="]) {
        assert.ok(!raw.includes(needle), `${needle} reached the export`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("Python: an invalid TRACEPARENT is ignored, the run gets a random trace and no parent", { skip: !HAS_PYTHON && "python3 or the SDK tree is missing" }, async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-pybad-"));
    try {
      const log = await recordPythonRun(home, { TRACEPARENT: `00-${"0".repeat(32)}-${APP_PARENT}-01` });
      assert.match(log.otel.trace_id, HEX32);
      assert.notEqual(log.otel.trace_id, "0".repeat(32));
      assert.equal(log.otel.parent_span_id, null);
      const { spans } = await exportTo(home);
      assertValidIds(spans);
      const root = spans.find((s) => s.kind === 1);
      assert.equal(root.traceId, log.otel.trace_id);
      assert.equal(root.parentSpanId, undefined);
      assert.ok(!spans.some((s) => s.parentSpanId === APP_PARENT), "nothing is parented on the invalid traceparent");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("/proc-only rows get a span id under the run's trace, and a valid TRACEPARENT is reused", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van594-proc-"));
    try {
      const log = await recordProcRun(home, { TRACEPARENT: `00-${APP_TRACE}-${APP_PARENT}-01` });
      assert.equal(log.otel.trace_id, APP_TRACE);
      assert.equal(log.otel.parent_span_id, APP_PARENT);
      assert.match(log.otel.span_id, HEX16);
      const procCalls = log.calls.filter((c) => c.mediation === "proc_socket");
      assert.equal(procCalls.length, 2);
      for (const call of procCalls) assert.match(call.span_id, HEX16);
      assert.notEqual(procCalls[0].span_id, procCalls[1].span_id);
      assert.equal(rr().validateRunRecord(log), null);

      const { spans } = await exportTo(home);
      assertValidIds(spans);
      const root = spans.find((s) => s.kind === 1);
      assert.equal(root.traceId, APP_TRACE);
      assert.equal(root.parentSpanId, APP_PARENT);
      assert.equal(root.spanId, log.otel.span_id);
      const calls = spans.filter((s) => s.kind === 3);
      assert.equal(calls.length, 2);
      for (const span of calls) {
        assert.equal(span.traceId, APP_TRACE);
        assert.equal(span.parentSpanId, root.spanId);
      }
      assert.deepEqual(calls.map((s) => s.spanId).sort(), procCalls.map((c) => c.span_id).sort());
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("/proc-only rows: an invalid TRACEPARENT is ignored, and a record a runtime wrote keeps its own run ids", async () => {
    const bad = mkdtempSync(join(tmpdir(), "vantio-van594-procbad-"));
    const kept = mkdtempSync(join(tmpdir(), "vantio-van594-prockeep-"));
    try {
      const log = await recordProcRun(bad, { TRACEPARENT: "garbage" });
      assert.match(log.otel.trace_id, HEX32);
      assert.equal(log.otel.parent_span_id, null);
      for (const call of log.calls) assert.match(call.span_id, HEX16);

      const runtimeOtel = { trace_id: "99999999999999999999999999999999", span_id: "8888888888888888", parent_span_id: null };
      const merged = await recordProcRun(kept, { TRACEPARENT: `00-${APP_TRACE}-${APP_PARENT}-01` }, {
        vantio_run_log: "1",
        schema_version: 3,
        origin: "real",
        trace_id: "van594proc",
        otel: runtimeOtel,
        program: "agent.py",
        started_at: "2026-12-08T10:00:00.000Z",
        generated_at: "2026-12-08T10:00:01.000Z",
        calls: [{ hostname: "api.openai.com", provider: "openai", action: "OBSERVED", mediation: "python_urllib", ts: "2026-12-08T10:00:00.500Z", span_id: "7777777777777777" }],
        summary: { total_calls: 1, total_bytes: 0, calls_without_host: 0, hosts: ["api.openai.com"] },
      });
      assert.deepEqual(merged.otel, runtimeOtel, "the runtime's run ids win over the wrapper's TRACEPARENT");
      const proc = merged.calls.filter((c) => c.mediation === "proc_socket");
      assert.equal(proc.length, 1, "api.openai.com was already recorded by the runtime");
      assert.match(proc[0].span_id, HEX16);
      assert.equal(merged.calls[0].span_id, "7777777777777777");
      const { spans } = await exportTo(kept);
      assert.ok(spans.every((s) => s.traceId === runtimeOtel.trace_id));
      assert.ok(spans.filter((s) => s.kind === 3).every((s) => s.parentSpanId === runtimeOtel.span_id));
    } finally {
      rmSync(bad, { recursive: true, force: true });
      rmSync(kept, { recursive: true, force: true });
    }
  });
});

function rr() {
  return require("../bin/run-record.cjs");
}
