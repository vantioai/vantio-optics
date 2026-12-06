import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

// VAN-388: VANTIO_TELEMETRY_DISABLED and DO_NOT_TRACK opt out for any value
// other than unset, empty, "0" or "false" (trimmed, case-insensitive). The
// opt-in VANTIO_TELEMETRY stays exact ("1" only). Opt-out beats opt-in.

const require = createRequire(import.meta.url);
const { telemetryDisabled, optOutSet, sendTelemetry } = require("../bin/telemetry.cjs");
const { telemetryPosture } = require("../bin/optics-cx.cjs");

const ENV = ["VANTIO_TELEMETRY", "VANTIO_TELEMETRY_DISABLED", "DO_NOT_TRACK"];
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));

function setEnv(values) {
  for (const k of ENV) delete process.env[k];
  for (const [k, v] of Object.entries(values)) process.env[k] = v;
}

afterEach(() => {
  for (const k of ENV) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

const OPT_OUT = ["1", "true", "TRUE", "True", "yes", "on", " 1 ", "\ttrue\n", "2", "anything"];
const KEEP_ON = [undefined, "", "   ", "0", " 0 ", "false", "FALSE", " False "];

describe("optOutSet()", () => {
  for (const v of OPT_OUT) {
    test(`${JSON.stringify(v)} opts out`, () => assert.equal(optOutSet(v), true));
  }
  for (const v of KEEP_ON) {
    test(`${JSON.stringify(v)} does not opt out`, () => assert.equal(optOutSet(v), false));
  }
});

for (const name of ["VANTIO_TELEMETRY_DISABLED", "DO_NOT_TRACK"]) {
  describe(`telemetryDisabled() with ${name} and VANTIO_TELEMETRY=1`, () => {
    for (const v of ["true", "TRUE", "yes", " 1 ", "1"]) {
      test(`${name}=${JSON.stringify(v)} turns telemetry off (opt-out beats opt-in)`, () => {
        setEnv({ VANTIO_TELEMETRY: "1", [name]: v });
        assert.equal(telemetryDisabled(), true);
        assert.equal(telemetryPosture(process.env), "disabled");
      });
    }
    for (const v of ["0", "false", "FALSE", ""]) {
      test(`${name}=${JSON.stringify(v)} leaves telemetry on`, () => {
        setEnv({ VANTIO_TELEMETRY: "1", [name]: v });
        assert.equal(telemetryDisabled(), false);
        assert.equal(telemetryPosture(process.env), "opt-in");
      });
    }
    test(`${name} unset leaves telemetry on`, () => {
      setEnv({ VANTIO_TELEMETRY: "1" });
      assert.equal(telemetryDisabled(), false);
      assert.equal(telemetryPosture(process.env), "opt-in");
    });
  });
}

describe("opt-in stays exact", () => {
  for (const v of ["true", "yes", " 1 ", "0", ""]) {
    test(`VANTIO_TELEMETRY=${JSON.stringify(v)} does not turn telemetry on`, () => {
      setEnv({ VANTIO_TELEMETRY: v });
      assert.equal(telemetryDisabled(), true);
      assert.equal(telemetryPosture(process.env), "off");
    });
  }
  test("default (nothing set) stays off", () => {
    setEnv({});
    assert.equal(telemetryDisabled(), true);
    assert.equal(telemetryPosture(process.env), "off");
  });
  test("an opt-out value without opt-in reports disabled", () => {
    setEnv({ DO_NOT_TRACK: "true" });
    assert.equal(telemetryDisabled(), true);
    assert.equal(telemetryPosture(process.env), "disabled");
  });
});

// The helper checks above do not prove the ping stays off the wire.
// sendTelemetry posts to VANTIO_INGEST_URL when telemetryDisabled() is false.
describe("sendTelemetry ping and opt-out values", () => {
  let server;
  let received;
  let homeDir;
  const saved = {};
  const keys = ["HOME", "VANTIO_INGEST_URL", "VANTIO_TELEMETRY", "VANTIO_TELEMETRY_DISABLED", "DO_NOT_TRACK"];

  beforeEach(async () => {
    received = [];
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        received.push({ url: req.url, body: Buffer.concat(chunks).toString("utf8") });
        res.writeHead(202, { "content-type": "application/json" });
        res.end('{"ok":true}');
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    homeDir = mkdtempSync(join(tmpdir(), "vantio-opt-out-"));
    for (const key of keys) saved[key] = process.env[key];
    process.env.HOME = homeDir;
    process.env.VANTIO_INGEST_URL = `http://127.0.0.1:${server.address().port}`;
    delete process.env.VANTIO_TELEMETRY_DISABLED;
    delete process.env.DO_NOT_TRACK;
    process.env.VANTIO_TELEMETRY = "1";
  });

  afterEach(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(homeDir, { recursive: true, force: true });
    for (const key of keys) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  async function waitForPing() {
    await new Promise((resolve) => setTimeout(resolve, 400));
  }

  test("VANTIO_TELEMETRY=1 with no opt-out sends the ping", async () => {
    sendTelemetry({ event: "run", hosts: ["api.openai.com"], callCount: 1 });
    await waitForPing();
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/api/v1/telemetry");
  });

  test("VANTIO_TELEMETRY=1 with DO_NOT_TRACK=true does not send the ping", async () => {
    process.env.DO_NOT_TRACK = "true";
    sendTelemetry({ event: "run", hosts: ["api.openai.com"], callCount: 1 });
    await waitForPing();
    assert.equal(
      received.length,
      0,
      "DO_NOT_TRACK=true must not send the telemetry ping when VANTIO_TELEMETRY=1",
    );
  });

  test("VANTIO_TELEMETRY=1 with DO_NOT_TRACK=0 still sends the ping", async () => {
    process.env.DO_NOT_TRACK = "0";
    sendTelemetry({ event: "run", hosts: ["api.openai.com"], callCount: 1 });
    await waitForPing();
    assert.equal(received.length, 1);
    assert.equal(received[0].url, "/api/v1/telemetry");
  });

  test("VANTIO_TELEMETRY=1 with VANTIO_TELEMETRY_DISABLED=true does not send the ping", async () => {
    process.env.VANTIO_TELEMETRY_DISABLED = "true";
    sendTelemetry({ event: "run", hosts: ["api.openai.com"], callCount: 1 });
    await waitForPing();
    assert.equal(received.length, 0);
  });

  test("default stays off: no VANTIO_TELEMETRY does not send the ping", async () => {
    delete process.env.VANTIO_TELEMETRY;
    sendTelemetry({ event: "run", hosts: ["api.openai.com"], callCount: 1 });
    await waitForPing();
    assert.equal(received.length, 0);
  });
});
