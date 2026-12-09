// VAN-597: the coding-agent recipe pages stay labelled Roadmap, name the exact
// `vantio run` command and their smoke test, and are linked from the README.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const RECIPES_DIR = path.join(repoRoot, "docs", "products", "optics", "recipes");
const RECIPES = {
  "claude-code.md": { test: "recipe-claude-code.test.js", command: "vantio run claude", fallback: 'vantio run node "$(command -v claude)"' },
  "gemini-cli.md": { test: "recipe-gemini-cli.test.js", command: "vantio run gemini", fallback: 'vantio run node "$(command -v gemini)"' },
  "codex.md": { test: "recipe-codex.test.js", command: "vantio run codex", fallback: null },
  "aider.md": { test: "recipe-aider.test.js", command: "vantio run aider", fallback: 'vantio run "$AIDER_PY" "$(command -v aider)"' },
  "openhands.md": { test: "recipe-openhands.test.js", command: "vantio run openhands", fallback: 'vantio run "$OH_PY" "$(command -v openhands)"' },
};
// Optics observes. These pages make no claim of control.
const CONTROL_WORDS = /\b(enforc\w*|withh\w*|protect\w*|prevent\w*|guard\w*|Phantom Engine)\b/i;

export function recipeProblems(name, text, spec) {
  const problems = [];
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (!/^# /.test(lines[0] || "")) problems.push(`${name}: first line is not a title`);
  if (!/^> \*\*Roadmap\.\*\*/.test(lines[1] || "")) problems.push(`${name}: not labelled Roadmap under the title`);
  if (spec && !text.includes(spec.command)) problems.push(`${name}: missing command ${spec.command}`);
  if (spec && spec.fallback && !text.includes(spec.fallback)) problems.push(`${name}: missing fallback ${spec.fallback}`);
  if (/PRNUM_/.test(text)) problems.push(`${name}: unfilled PR placeholder`);
  if (spec && !text.includes(`packages/vantio-cli/test/${spec.test}`)) problems.push(`${name}: does not name its smoke test`);
  if (spec && !/was not installed or run/.test(lines[1] || "")) problems.push(`${name}: does not say the real agent was not run`);
  if (spec && !/^## If the run shows 0 calls$/m.test(text)) problems.push(`${name}: no "0 calls" section`);
  const control = text.match(CONTROL_WORDS);
  if (control) problems.push(`${name}: control wording "${control[0]}"`);
  return problems;
}

test("each recipe page is labelled Roadmap, names its command and smoke test, and the test exists", () => {
  for (const [name, spec] of Object.entries(RECIPES)) {
    const text = fs.readFileSync(path.join(RECIPES_DIR, name), "utf8");
    assert.deepEqual(recipeProblems(name, text, spec), []);
    assert.ok(fs.existsSync(path.join(repoRoot, "packages", "vantio-cli", "test", spec.test)), spec.test);
  }
});

test("the recipe index is labelled Roadmap and links every recipe, and the README links the index", () => {
  const index = fs.readFileSync(path.join(RECIPES_DIR, "README.md"), "utf8");
  assert.deepEqual(recipeProblems("README.md", index, null), []);
  for (const name of Object.keys(RECIPES)) assert.ok(index.includes(`](${name})`), `index does not link ${name}`);
  const pages = fs.readdirSync(RECIPES_DIR).filter((entry) => entry.endsWith(".md") && entry !== "README.md").sort();
  assert.deepEqual(pages, Object.keys(RECIPES).sort());
  const readme = fs.readFileSync(path.join(repoRoot, "README.md"), "utf8");
  assert.ok(readme.includes("](docs/products/optics/recipes/README.md)"));
});

test("negative: a page without the Roadmap label, command, or 0-calls section is rejected", () => {
  const spec = RECIPES["codex.md"];
  const bad = "# Optics recipe: Codex CLI\n\nRun it.\n\nOptics will protect this agent.\n";
  const problems = recipeProblems("codex.md", bad, spec);
  assert.ok(problems.some((p) => p.includes("not labelled Roadmap")));
  assert.ok(problems.some((p) => p.includes("missing command")));
  assert.ok(problems.some((p) => p.includes('"0 calls"')));
  assert.ok(problems.some((p) => p.includes("control wording")));
});
