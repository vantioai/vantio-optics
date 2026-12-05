// VAN-231: the Dependabot file is present and stays on weekly updates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function dependabotProblems(text) {
  const problems = [];
  if (!/^version:\s*2\s*$/m.test(text)) problems.push("version");
  if (!/package-ecosystem:\s*"npm"/.test(text)) problems.push("npm");
  if (!/package-ecosystem:\s*"github-actions"/.test(text)) problems.push("github-actions");
  const intervals = [...text.matchAll(/interval:\s*"([^"]+)"/g)].map((m) => m[1]);
  if (intervals.length < 2 || intervals.some((interval) => interval !== "weekly")) problems.push("interval");
  return problems;
}

test("dependabot.yml is version 2 and weekly for npm and GitHub Actions", () => {
  const text = readFileSync(path.join(root, ".github/dependabot.yml"), "utf8");
  assert.deepEqual(dependabotProblems(text), []);
});

test("negative: a file without version 2 is reported", () => {
  const text = [
    "updates:",
    '  - package-ecosystem: "npm"',
    "    schedule:",
    '      interval: "weekly"',
    '  - package-ecosystem: "github-actions"',
    "    schedule:",
    '      interval: "weekly"',
    "",
  ].join("\n");
  assert.deepEqual(dependabotProblems(text), ["version"]);
});

test("mutation: a daily interval is reported", () => {
  const text = readFileSync(path.join(root, ".github/dependabot.yml"), "utf8").replaceAll('"weekly"', '"daily"');
  assert.deepEqual(dependabotProblems(text), ["interval"]);
});
