// VAN-516: the public README says a demo run is left out of history.
// The sentence is the public copy. This check reads that sentence.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const readme = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "README.md"), "utf8");
const sentence = /leave runs written by `vantio demo` out of history by default/;

test("the doc says a demo run is not history", () => {
  assert.match(readme, sentence);
});

test("mutation: a changed byte in that sentence fails the check", () => {
  const mutated = readme.replace("out of history", "out of historx");
  assert.doesNotMatch(mutated, sentence);
});
