import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fetchPolicy, redactPII } from "../src/index.ts";

// VAN-410 / VAN-388: runtime warnings must not say Phantom Engine enforces
// today. Optics observes only; Phantom Engine enforcement is Roadmap.

const OLD = "Enforcement is provided by Phantom Engine";
const NEW = "Optics observes only and does not enforce. Phantom Engine enforcement is Roadmap.";

describe("runtime warnings", () => {
  let calls: unknown[][];
  let originalWarn: typeof console.warn;
  beforeEach(() => {
    originalWarn = console.warn;
    calls = [];
    console.warn = (...args: unknown[]) => { calls.push(args); };
  });
  afterEach(() => {
    console.warn = originalWarn;
  });

  test("fetchPolicy still warns once, on one line, with the observe-only text", async () => {
    await fetchPolicy("vk_test_dummy");
    assert.equal(calls.length, 1);
    const line = String(calls[0][0]);
    assert.ok(line.includes(NEW));
    assert.ok(!line.includes(OLD));
    assert.ok(!line.includes("\n"));
  });

  test("redactPII still warns once, on one line, with the observe-only text", () => {
    redactPII("a@b.com");
    assert.equal(calls.length, 1);
    const line = String(calls[0][0]);
    assert.ok(line.includes(NEW));
    assert.ok(!line.includes(OLD));
    assert.ok(!line.includes("\n"));
  });
});

test("src/index.ts never says Enforcement is provided by Phantom Engine", () => {
  const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
  assert.equal(src.includes(OLD), false);
});
