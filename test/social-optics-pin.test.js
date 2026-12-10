import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkHooks,
  checkSocialTree,
  failedTestCueErrors,
  findWordingHits,
  oldDurationHits,
  pngSize,
  stripChecklist,
  toolCountClaim,
} from "../scripts/check_social_copy.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("the pin copy, clips, and covers match the capture rules", () => {
  const result = checkSocialTree(repoRoot);
  assert.equal(result.ok, true, result.errors.join("\n"));
});

test("negative: a caption that uses a banned word is rejected", () => {
  const hits = findWordingHits("Optics will block the call and keep the prompt.");
  assert.ok(hits.includes("block"));
});

test("negative: a hook that claims an hour is rejected", () => {
  const errors = checkHooks("1. I watched a coding AI for an hour. What did it talk to?\n");
  assert.ok(errors.some((error) => /hour/.test(error)));
  assert.ok(errors.some((error) => /21 minutes 10\.4 seconds/.test(error)));
});

test("negative: allow, proof, and stopped are rejected", () => {
  assert.ok(findWordingHits("the default left on allow").includes("allow"));
  assert.ok(findWordingHits("a local proof artifact").includes("proof"));
  assert.ok(findWordingHits("stopped after model call 8").includes("stopped"));
});

test("negative: a 31 tool-call caption against a different log count is rejected", () => {
  const result = toolCountClaim("31 tool calls in the Optics log", 14);
  assert.equal(result.ok, false);
  assert.equal(result.claimed, 31);
  assert.equal(result.logCount, 14);
});

test("negative: a cue that omits the program sentence is rejected", () => {
  const errors = failedTestCueErrors("Printed by the program in this session\n24 LLM calls.");
  assert.ok(errors.some((error) => /sentence/.test(error)));
  assert.equal(errors.some((error) => /label/.test(error)), false);
});

test("negative: the program sentence in the opening cue is rejected", () => {
  const text = [
    "1",
    "00:00:00,000 --> 00:00:06,200",
    "Printed by the program in this session",
    "finished without a passing test run",
    "",
  ].join("\n");
  const errors = failedTestCueErrors(text, { requireEndCue: true });
  assert.ok(errors.some((error) => /end cue/.test(error)));
});

test("negative: the old short-session duration is rejected", () => {
  const shortSeconds = ["263", ".2"].join("");
  const shortMark = ["4", "m", "23"].join("");
  const shortWords = ["4", " minutes ", "23.2", " seconds"].join("");
  assert.equal(oldDurationHits(`recorded ${shortSeconds}s session`), true);
  assert.equal(oldDurationHits(`a ${shortMark} cut`), true);
  assert.equal(oldDurationHits(shortWords), true);
  assert.equal(oldDurationHits("21 minutes 10.4 seconds"), false);
});

test("negative: the AI-agents phrase is rejected, and the checklist fence is not scanned", () => {
  assert.ok(findWordingHits("A post about AI agents.").includes("ai agents"));
  const fenced = "```wording-checklist\nblock\nAI agents\n```\nClean line about a coding AI.\n";
  assert.deepEqual(findWordingHits(fenced), []);
  assert.match(stripChecklist(fenced), /Clean line/);
  assert.equal(pngSize(Buffer.from("not a png")), null);
});
