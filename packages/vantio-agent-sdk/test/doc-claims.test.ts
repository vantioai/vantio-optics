// VAN-583: the doc comments in src/index.ts ship in the .d.ts files. They
// describe what the code does: Optics observes only. A word for stopping or
// enforcing appears only as a field or value name, never as a claim.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(join(here, "..", "src", "index.ts"), "utf8");

function docComments(text: string): string[] {
  return [...text.matchAll(/\/\*\*[\s\S]*?\*\//g)].map((m) => m[0]);
}

// Field and value names that stay in the API, cut before the check.
const NAMES = /\b(?:blocked_hosts|enforce(?= and redact_pii)|BLOCKED_[A-Z]+|DRY_RUN_BLOCKED_[A-Z]+|ENFORCEMENT_GAP)\b/g;
const CLAIM = /\bblock(?:s|ed|ing)?\b|\benforc(?:e|es|ed|ing|ement)\b|\bredacted\b/i;

test("no doc comment claims that Optics blocks or enforces", () => {
  const hits = docComments(source).map((c) => c.replace(NAMES, "")).filter((c) => CLAIM.test(c));
  assert.deepEqual(hits, []);
});

test("negative: the check finds a claim when one is there", () => {
  const sample = "/** Deny-list of hosts; always blocked when enforce is true. */";
  assert.equal(docComments(sample).map((c) => c.replace(NAMES, "")).filter((c) => CLAIM.test(c)).length, 1);
});
