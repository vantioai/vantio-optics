// First-publish copy: shipped package README and changelog text stays plain
// English, with no internal ticket IDs, no retired Gate product name, and no
// reviewer HTML comments.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const SHIPPED_COPY = [
  "packages/vantio-cli/README.md",
  "packages/vantio-agent-sdk/README.md",
  "packages/vantio-optics-mcp/README.md",
  "packages/vantio-agent-sdk-py/README.md",
  "packages/vantio-agent-sdk-py/CHANGELOG.md",
];

const TICKET = /\bVAN-\d+\b/;
const GATE = /\bGate\b/;
const REVIEW_COMMENT = /<!--[\s\S]*?-->/;

/** Problems in one shipped copy file. */
export function packageCopyProblems(text, label) {
  const problems = [];
  if (TICKET.test(text)) problems.push(`${label}: internal ticket id`);
  if (GATE.test(text)) problems.push(`${label}: retired Gate product name`);
  if (REVIEW_COMMENT.test(text)) problems.push(`${label}: HTML comment`);
  return problems;
}

test("shipped package copy has no ticket IDs, Gate name, or HTML comments", () => {
  const problems = [];
  for (const rel of SHIPPED_COPY) {
    const text = fs.readFileSync(path.join(root, rel), "utf8");
    problems.push(...packageCopyProblems(text, rel));
  }
  assert.deepEqual(problems, []);
});

test("negative: a ticket ID, Gate name, or HTML comment is reported", () => {
  assert.deepEqual(
    packageCopyProblems("See VAN-583 for the wording.", "fixture.md"),
    ["fixture.md: internal ticket id"],
  );
  assert.deepEqual(
    packageCopyProblems("Upgrade path to Gate.", "fixture.md"),
    ["fixture.md: retired Gate product name"],
  );
  assert.deepEqual(
    packageCopyProblems("<!-- needs review -->\nOptics records calls.", "fixture.md"),
    ["fixture.md: HTML comment"],
  );
});

test("negative: observe-only package copy with no ticket ID passes", () => {
  assert.deepEqual(
    packageCopyProblems("Optics records supported calls. Phantom Engine is in development (Roadmap).", "ok.md"),
    [],
  );
});
