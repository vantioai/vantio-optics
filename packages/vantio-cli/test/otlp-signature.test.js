import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { generateKeyPairSync, sign } from "node:crypto";

const require = createRequire(import.meta.url);
const features = require("../bin/optics-features.cjs");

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

function spansOf(events) {
  const payloads = features.otlpPayloads(events, { hostname: "box", platform: "linux" });
  return payloads.traces.resourceSpans[0].scopeSpans[0].spans;
}

test("an unsigned OTLP observation is dropped", () => {
  assert.equal(spansOf([observation()]).length, 0);
});

test("an empty signature is dropped", () => {
  assert.equal(spansOf([observation({ signature: "" })]).length, 0);
});

test("a signature made in this process is kept", () => {
  const spans = spansOf([withEphemeralSignature(observation())]);
  assert.equal(spans.length, 1);
});
