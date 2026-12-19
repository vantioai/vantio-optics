// VAN-450: live_seq alone is per process; shared trace + destination need live_writer
// on the span hash so two Node processes do not emit the same observation span id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const FEATURES = join(__dirname, "..", "bin", "optics-features.cjs");
const features = require(FEATURES);

const SHARED_TRACE = "van450-shared-trace";
const DEST = "llm.van450.example.test";

function observationSpanIdFromChild() {
  const code = `
    const f = require(${JSON.stringify(FEATURES)});
    const event = {
      schema: "vantio.optics.live.v1",
      kind: "observation",
      trace_id: process.env.VANTIO_TRACE_ID,
      destination: process.env.VANTIO_DEST,
      live_seq: 1,
      live_writer: f.liveProcessWriter(),
      time: "2026-12-19T00:00:00.000Z",
      program: "agent",
    };
    console.log(f.liveToExportEvent(event).otel_span_id);
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["-e", code], {
      env: { ...process.env, VANTIO_TRACE_ID: SHARED_TRACE, VANTIO_DEST: DEST },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (chunk) => { out += chunk; });
    child.stderr.on("data", (chunk) => { err += chunk; });
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) reject(new Error(err || `child exit ${code}`));
      else resolve(out.trim());
    });
  });
}

test("two Node processes with the same trace and destination get distinct observation span ids", async () => {
  const [first, second] = await Promise.all([observationSpanIdFromChild(), observationSpanIdFromChild()]);
  assert.notEqual(first, second);
  assert.match(first, /^[0-9a-f]{16}$/);
  assert.match(second, /^[0-9a-f]{16}$/);
});

test("negative: without live_writer the same trace, seq, and destination collide", () => {
  const base = {
    kind: "observation",
    trace_id: SHARED_TRACE,
    destination: DEST,
    live_seq: 1,
    time: "2026-12-19T00:00:00.000Z",
    program: "agent",
  };
  const a = features.liveToExportEvent({ ...base }).otel_span_id;
  const b = features.liveToExportEvent({ ...base }).otel_span_id;
  assert.equal(a, b);
});

test("lines with live_writer and live_seq match the Node export span hash", () => {
  const event = {
    kind: "observation",
    trace_id: "py-bridge",
    destination: "api.openai.com",
    live_seq: 3,
    live_writer: "aabbccddeeff0011",
    program: "python",
    time: "2026-12-19T00:00:00.000Z",
  };
  const exported = features.liveToExportEvent(event);
  const again = features.liveToExportEvent({ ...event });
  assert.equal(exported.otel_span_id, again.otel_span_id);
  const withoutWriter = features.liveToExportEvent({ ...event, live_writer: null });
  assert.notEqual(exported.otel_span_id, withoutWriter.otel_span_id);
});