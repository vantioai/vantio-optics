import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

// VAN-410 / VAN-388: no shipped CLI file may say Phantom Engine enforces
// today. Optics observes only; Phantom Engine enforcement is Roadmap.

const binDir = join(dirname(fileURLToPath(import.meta.url)), "..", "bin");
const OLD = "Enforcement is provided by Phantom Engine";

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else if (/\.(c?js|mjs|py)$/.test(name)) out.push(p);
  }
  return out;
}

test("no file under bin/ says Enforcement is provided by Phantom Engine", () => {
  const files = walk(binDir);
  assert.ok(files.length > 5, "guard must scan the bin tree");
  const hits = files.filter((f) => readFileSync(f, "utf8").includes(OLD));
  assert.deepEqual(hits, []);
});

test("interceptor key warning uses the observe-only text on one line", () => {
  const src = readFileSync(join(binDir, "interceptor.cjs"), "utf8");
  assert.match(
    src,
    /"\[ ∅ VANTIO \] VANTIO_API_KEY is set\. Optics observes only and does not enforce, so this call is not blocked\. Phantom Engine enforcement is Roadmap\.\\n"/,
  );
});
