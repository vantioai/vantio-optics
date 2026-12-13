// Dual-package fixup: the SDK ships both an ESM build (dist/esm) and a CJS
// build (dist/cjs). The root package.json's top-level "type" (set to
// "module" so `src/`/`test/` run natively as ESM under Node's built-in
// TypeScript support) has no bearing on either build directory — Node
// resolves the nearest package.json to each file, so without per-directory
// "type" markers here dist/cjs/index.js would incorrectly inherit "module"
// and throw a SyntaxError on its CommonJS `exports.foo = ...` syntax.
//
// Emitting dist/esm/package.json {"type":"module"} and
// dist/cjs/package.json {"type":"commonjs"} pins each build to the correct
// module system regardless of the parent package's resolution.
import { writeFileSync, mkdirSync, readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const distDir = join(here, "..", "dist");

const markers = [
  ["esm", "module"],
  ["cjs", "commonjs"],
];

for (const [sub, type] of markers) {
  const dir = join(distDir, sub);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type }, null, 2) + "\n");
}

// CommonJS TypeScript consumers (.cts, module node16/nodenext) resolve the
// "require" types condition. Those declarations must sit under the
// {"type":"commonjs"} marker, or TypeScript reads them as ESM and reports
// TS1471/TS1479. Fail the build if any exports target is missing, or if a
// "require" types file is outside dist/cjs.
const pkg = JSON.parse(readFileSync(join(here, "..", "package.json"), "utf8"));
const problems = [];
for (const [cond, targets] of Object.entries(pkg.exports["."])) {
  for (const [kind, rel] of Object.entries(targets)) {
    if (!existsSync(join(here, "..", rel))) problems.push(`exports["."].${cond}.${kind} -> ${rel} is missing`);
    if (cond === "require" && kind === "types" && !rel.startsWith("./dist/cjs/")) {
      problems.push(`exports["."].require.types -> ${rel} is not under ./dist/cjs/`);
    }
  }
}
if (problems.length) {
  for (const p of problems) console.error(`postbuild: ${p}`);
  process.exit(1);
}
