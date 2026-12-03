import { test, describe, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

// VAN-388: VANTIO_TELEMETRY_DISABLED and DO_NOT_TRACK opt out for any value
// other than unset, empty, "0" or "false" (trimmed, case-insensitive). The
// opt-in VANTIO_TELEMETRY stays exact ("1" only). Opt-out beats opt-in.

const require = createRequire(import.meta.url);
const { telemetryDisabled, optOutSet } = require("../bin/telemetry.cjs");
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
