// VAN-231: the Dependabot file is present and stays on weekly updates.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function dependabotProblems(text, options = {}) {
  const problems = [];
  if (!/^version:\s*2\s*$/m.test(text)) problems.push("version");
  if (!/package-ecosystem:\s*"npm"/.test(text)) problems.push("npm");
  if (!/package-ecosystem:\s*"github-actions"/.test(text)) problems.push("github-actions");
  const intervals = [...text.matchAll(/interval:\s*"([^"]+)"/g)].map((m) => m[1]);
  if (intervals.length < 2 || intervals.some((interval) => interval !== "weekly")) problems.push("interval");
  if (/patterns:\s*\[\s*\]/.test(text)) problems.push("patterns");
  const rootDir = options.rootDir;
  if (rootDir) {
    const dirs = [...text.matchAll(/^\s*directory:\s*"([^"]*)"/gm)].map((m) => m[1]);
    if (dirs.length === 0) problems.push("directory");
    for (const dir of dirs) {
      const rel = dir === "/" ? "." : dir.replace(/^\//, "");
      if (!existsSync(path.join(rootDir, rel))) problems.push("directory");
    }
  }
  return problems;
}

test("dependabot.yml is version 2 and weekly for npm and GitHub Actions", () => {
  const text = readFileSync(path.join(root, ".github/dependabot.yml"), "utf8");
  assert.deepEqual(dependabotProblems(text, { rootDir: root }), []);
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

test("an empty patterns list is reported", () => {
  const text = readFileSync(path.join(root, ".github/dependabot.yml"), "utf8").replace('patterns: ["*"]', "patterns: []");
  assert.match(text, /patterns:\s*\[\s*\]/);
  assert.deepEqual(dependabotProblems(text), ["patterns"]);
});

test("a missing manifest directory is reported", () => {
  const text = readFileSync(path.join(root, ".github/dependabot.yml"), "utf8").replaceAll('directory: "/"', 'directory: "/no-such-manifest"');
  assert.match(text, /directory: "\/no-such-manifest"/);
  assert.ok(dependabotProblems(text, { rootDir: root }).includes("directory"));
});
