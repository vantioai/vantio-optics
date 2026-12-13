// VAN-254: every "bin" entry ships executable in the npm tarball.
// npm takes the tarball mode from the file on disk, which git sets from the
// index mode. bin/vantio.js was 100644; other Vantio bins are 100755.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { readFileSync } from "node:fs";

const PKG_DIR = join(dirname(fileURLToPath(import.meta.url)), "..");

function binPaths(pkg) {
  const bin = typeof pkg.bin === "string" ? { [pkg.name]: pkg.bin } : pkg.bin || {};
  return Object.values(bin).map((p) => String(p).replace(/^\.\//, ""));
}

// Bins that are missing from the packed file list or lack an execute bit.
function nonExecutableBins(files, bins) {
  const modes = new Map(files.map((f) => [f.path, f.mode]));
  return bins.filter((p) => !modes.has(p) || (modes.get(p) & 0o111) !== 0o111);
}

test("npm pack lists every bin as executable", () => {
  const pkg = JSON.parse(readFileSync(join(PKG_DIR, "package.json"), "utf8"));
  const bins = binPaths(pkg);
  assert.deepEqual(bins, ["bin/vantio.js"]);
  const res = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: PKG_DIR,
    encoding: "utf8",
    env: { ...process.env, npm_config_update_notifier: "false" },
  });
  assert.equal(res.status, 0, res.stderr);
  const files = JSON.parse(res.stdout)[0].files;
  assert.deepEqual(nonExecutableBins(files, bins), []);
});

test("a 0644 bin or a bin missing from the pack is reported", () => {
  const bins = ["bin/vantio.js", "bin/other.js"];
  assert.deepEqual(nonExecutableBins([{ path: "bin/vantio.js", mode: 0o644 }, { path: "bin/other.js", mode: 0o755 }], bins), ["bin/vantio.js"]);
  assert.deepEqual(nonExecutableBins([{ path: "bin/vantio.js", mode: 0o744 }], ["bin/vantio.js"]), ["bin/vantio.js"]);
  assert.deepEqual(nonExecutableBins([{ path: "bin/other.js", mode: 0o755 }], bins), ["bin/vantio.js"]);
  assert.deepEqual(nonExecutableBins([{ path: "bin/vantio.js", mode: 0o755 }], ["bin/vantio.js"]), []);
});

test("bin paths are read from a string or an object", () => {
  assert.deepEqual(binPaths({ name: "x", bin: "./bin/x.js" }), ["bin/x.js"]);
  assert.deepEqual(binPaths({ name: "x", bin: { a: "bin/a.js", b: "./bin/b.js" } }), ["bin/a.js", "bin/b.js"]);
  assert.deepEqual(binPaths({ name: "x" }), []);
});
