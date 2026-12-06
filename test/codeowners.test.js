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
  for (const line of lines) {
    const parts = line.split(/\s+/);
    const path = parts[0];
    for (const owner of parts.slice(1)) {
      if (owner.startsWith("@") && owner !== "@zacharybalicki") {
        problems.push(`extra owner ${owner} on ${path}`);
      }
    }
  }
  return problems;
}

export function codeownersFileProblems(root) {
  try {
    return codeownersProblems(readFileSync(join(root, ".github", "CODEOWNERS"), "utf8"));
  } catch (err) {
    if (err && err.code === "ENOENT") return ["CODEOWNERS is missing"];
    throw err;
  }
}

test(".github/CODEOWNERS names Zach on every path and on .github/", () => {
  assert.deepEqual(codeownersFileProblems(ROOT), []);
});

test("negative: a file that does not name Zach on every path is reported", () => {
  const text = "# note\n/.github/ @zacharybalicki\n";
  assert.deepEqual(codeownersProblems(text), ["every path"]);
});

test("a missing CODEOWNERS file is reported by name", () => {
  assert.deepEqual(codeownersFileProblems("/tmp/vantio-no-such-codeowners-root"), ["CODEOWNERS is missing"]);
});

test("mutation: a different owner on .github/ is reported", () => {
  const text = readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8").replace(
    "/.github/ @zacharybalicki",
    "/.github/ @someoneelse",
  );
  assert.notEqual(text, readFileSync(join(ROOT, ".github/CODEOWNERS"), "utf8"));
  assert.deepEqual(codeownersProblems(text), [".github", "extra owner @someoneelse on /.github/"]);
});

test("an extra owner on another path is reported", () => {
  const text = "* @zacharybalicki\n/.github/ @zacharybalicki\ndocs/ @someoneelse\n";
  assert.deepEqual(codeownersProblems(text), ["extra owner @someoneelse on docs/"]);
});
