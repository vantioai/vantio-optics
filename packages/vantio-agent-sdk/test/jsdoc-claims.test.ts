import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

// VAN-410 / VAN-388: the JSDoc in src/index.ts ships in the published .d.ts
// and shows on hover. It must not say Optics blocks, redacts or enforces
// today. Planned behavior is labeled "Roadmap".

const src = readFileSync(new URL("../src/index.ts", import.meta.url), "utf8");
const jsdoc = (src.match(/\/\*\*[\s\S]*?\*\//g) ?? []).join("\n");

describe("shipped JSDoc in src/index.ts", () => {
  const removed = [
    "Enforcement runs locally in the SDK/CLI",
    "always blocked when enforce is true",
    "never blocked/redacted",
    "matching PII is redacted",
    "before enabling hard enforcement",
    "Used until a cloud policy loads",
    "enforcement engine in the CLI interceptor",
    "replaced by a label token",
    "Enforcement is provided by Phantom Engine",
  ];
  for (const phrase of removed) {
    test(`does not say "${phrase}"`, () => {
      assert.equal(jsdoc.includes(phrase), false);
    });
  }

  test("says VantioPolicy is a shape Optics does not fetch or apply", () => {
    assert.match(jsdoc, /A policy shape\. Optics does not fetch this policy and does not apply it/);
  });

  test("says redactPII returns the input unchanged", () => {
    assert.match(jsdoc, /Returns the input unchanged\. This function does not remove PII\./);
    assert.match(jsdoc, /Optics stores no prompts or completions/);
  });

  test("labels the reserved action values as Roadmap", () => {
    assert.match(jsdoc, /Roadmap: the REDACTED, BLOCKED_\*, DRY_RUN_\* and ENFORCEMENT_GAP values/);
  });

  test("the guard is not vacuous: the file has JSDoc blocks", () => {
    assert.ok(jsdoc.length > 500);
  });
});
