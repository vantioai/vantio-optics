// VAN-363: .github/CODEOWNERS names Zach on every path and on .github/.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

export function codeownersProblems(text) {
  const problems = [];
  const lines = text.split("\n").map((line) => line.trim()).filter((line) => line && !line.startsWith("#"));
  if (!lines.includes("* @zacharybalicki")) problems.push("every path");
  if (!lines.includes("/.github/ @zacharybalicki")) problems.push(".github");
  return problems;
}

test(".github/CODEOWNERS names Zach on every path and on .github/", () => {
  const text = readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8");
  assert.deepEqual(codeownersProblems(text), []);
});

test("negative: a file that does not name Zach on every path is reported", () => {
  const text = "# note\n/.github/ @zacharybalicki\n";
  assert.deepEqual(codeownersProblems(text), ["every path"]);
});

test("mutation: a different owner on .github/ is reported", () => {
  const text = readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8").replace(
    "/.github/ @zacharybalicki",
    "/.github/ @someoneelse",
  );
  assert.notEqual(text, readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8"));
  assert.deepEqual(codeownersProblems(text), [".github"]);
});
