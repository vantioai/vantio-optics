// VAN-729: every npm package ships the repository's MIT LICENSE. Before the
// first publish from this repository, @vantio/agent-sdk and
// @vantio/optics-mcp packed no LICENSE file.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = ["packages/vantio-cli", "packages/vantio-agent-sdk", "packages/vantio-optics-mcp"];

/** Problems with a package directory's LICENSE, compared with the root LICENSE. */
export function licenseProblems(pkgDir, rootLicense) {
  const problems = [];
  const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8"));
  if (pkg.license !== "MIT") problems.push(`license field is ${pkg.license}`);
  if (!Array.isArray(pkg.files) || !pkg.files.includes("LICENSE")) problems.push("files does not list LICENSE");
  const file = path.join(pkgDir, "LICENSE");
  if (!fs.existsSync(file)) problems.push("LICENSE is missing");
  else if (!fs.readFileSync(file).equals(rootLicense)) problems.push("LICENSE differs from the root LICENSE");
  return problems;
}

const ROOT_LICENSE = fs.readFileSync(path.join(root, "LICENSE"));

test("each npm package has the root MIT LICENSE and lists it in files", () => {
  for (const dir of PACKAGES) {
    assert.deepEqual(licenseProblems(path.join(root, dir), ROOT_LICENSE), [], dir);
  }
});

test("npm pack --dry-run lists LICENSE for each npm package", () => {
  for (const dir of PACKAGES) {
    const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
      cwd: path.join(root, dir),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    const files = JSON.parse(out)[0].files.map((f) => f.path);
    assert.ok(files.includes("LICENSE"), `${dir} packs ${files.join(", ")}`);
  }
});

test("negative: a missing, different or unlisted LICENSE is reported", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-license-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ license: "MIT", files: ["dist"] }));
  assert.deepEqual(licenseProblems(dir, ROOT_LICENSE), ["files does not list LICENSE", "LICENSE is missing"]);
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ license: "ISC", files: ["dist", "LICENSE"] }));
  fs.writeFileSync(path.join(dir, "LICENSE"), "ISC License\n");
  assert.deepEqual(licenseProblems(dir, ROOT_LICENSE), ["license field is ISC", "LICENSE differs from the root LICENSE"]);
});
