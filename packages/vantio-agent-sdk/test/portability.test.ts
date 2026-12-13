import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_POLICY, fetchPolicy, normalizePolicy } from "../src/index.ts";

const pkgDir = join(dirname(fileURLToPath(import.meta.url)), "..");
const tscBin = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");

function run(cmd: string, args: string[], cwd: string): { code: number | null; out: string } {
  const r = spawnSync(cmd, args, { cwd, encoding: "utf8" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}

const CTS = `import sdk = require("@vantio/agent-sdk");
import { shield, type FetchPolicyOptions } from "@vantio/agent-sdk";
declare const fromEnv: string | undefined;
const opts: FetchPolicyOptions = { ingestUrl: fromEnv, timeoutMs: undefined };
export async function main(): Promise<void> {
  await shield(async () => {
    await sdk.reportAnomaly({ target_host: "api.openai.com" }, { ingestUrl: fromEnv, identity: undefined, auditMode: undefined });
  }, { traceId: fromEnv });
  void opts;
}
`;

const MTS = `import { shield, reportAnomaly, fetchPolicy } from "@vantio/agent-sdk";
declare const fromEnv: string | undefined;
await shield(async () => {
  await reportAnomaly({ target_host: "api.openai.com" }, { ingestUrl: fromEnv });
}, { traceId: fromEnv });
const p = await fetchPolicy("k", { ingestUrl: fromEnv, signal: undefined });
p.allowed_hosts.push("x");
`;

describe("published types compile for CommonJS and ESM TypeScript consumers", () => {
  let root = "";
  let consumer = "";
  let installed = "";

  before(() => {
    root = mkdtempSync(join(tmpdir(), "vantio-sdk-types-"));
    consumer = join(root, "consumer");
    installed = join(consumer, "node_modules", "@vantio", "agent-sdk");
    mkdirSync(installed, { recursive: true });
    for (const entry of ["package.json", "tsconfig.json", "tsconfig.esm.json", "tsconfig.cjs.json", "tsconfig.types.json", "src", "scripts"]) {
      cpSync(join(pkgDir, entry), join(installed, entry), { recursive: true });
    }
    // The build and the consumer both use this package's installed dev dependencies.
    symlinkSync(join(pkgDir, "node_modules"), join(installed, "node_modules"), "dir");
    symlinkSync(join(pkgDir, "node_modules", "@types"), join(consumer, "node_modules", "@types"), "dir");
    for (const cfg of ["tsconfig.esm.json", "tsconfig.cjs.json", "tsconfig.types.json"]) {
      const r = run(process.execPath, [tscBin, "-p", cfg], installed);
      assert.equal(r.code, 0, `${cfg}: ${r.out}`);
    }
    const post = run(process.execPath, ["scripts/postbuild.mjs"], installed);
    assert.equal(post.code, 0, post.out);
    writeFileSync(join(consumer, "a.cts"), CTS);
    writeFileSync(join(consumer, "b.mts"), MTS);
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const flags = ["--noEmit", "--strict", "--exactOptionalPropertyTypes", "--target", "ES2022", "--types", "node", "--skipLibCheck", "false"];

  for (const mode of ["node16", "nodenext"]) {
    test(`a .cts and a .mts consumer compile (module ${mode}, exactOptionalPropertyTypes)`, () => {
      const r = run(process.execPath, [tscBin, ...flags, "--module", mode, "--moduleResolution", mode, "a.cts", "b.mts"], consumer);
      assert.equal(r.code, 0, r.out);
    });
  }

  test("negative: require types pointing at the ESM declarations give TS1471/TS1479", () => {
    const pkgPath = join(installed, "package.json");
    const good = readFileSync(pkgPath, "utf8");
    try {
      const pkg = JSON.parse(good) as { exports: { ".": { require: { types: string } } } };
      pkg.exports["."].require.types = "./dist/types/index.d.ts";
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2));
      const r = run(process.execPath, [tscBin, ...flags, "--module", "node16", "--moduleResolution", "node16", "a.cts"], consumer);
      assert.notEqual(r.code, 0);
      assert.match(r.out, /TS1471|TS1479/);
      const post = run(process.execPath, ["scripts/postbuild.mjs"], installed);
      assert.notEqual(post.code, 0);
      assert.match(post.out, /require\.types .* is not under \.\/dist\/cjs\//);
    } finally {
      writeFileSync(pkgPath, good);
    }
  });

  test("negative: a wrong option type is still rejected", () => {
    writeFileSync(join(consumer, "bad.mts"), `import { reportAnomaly } from "@vantio/agent-sdk";\nawait reportAnomaly({}, { ingestUrl: 42 });\n`);
    const r = run(process.execPath, [tscBin, ...flags, "--module", "node16", "--moduleResolution", "node16", "bad.mts"], consumer);
    assert.notEqual(r.code, 0);
    assert.match(r.out, /TS2322/);
  });
});

describe("fetchPolicy() copy", () => {
  test("changing the returned lists does not change DEFAULT_POLICY or later defaults", async () => {
    const before = JSON.stringify(DEFAULT_POLICY);
    const originalWarn = console.warn;
    console.warn = () => {};
    try {
      const p = await fetchPolicy("k");
      p.allowed_hosts.push("evil.example");
      p.blocked_hosts.push("x.example");
      p.pii_types.push("passport");
      assert.notEqual(p.allowed_hosts, DEFAULT_POLICY.allowed_hosts);
      assert.equal(JSON.stringify(DEFAULT_POLICY), before);
      assert.deepEqual(normalizePolicy({}).allowed_hosts, []);
      assert.deepEqual(normalizePolicy({}).pii_types, ["ssn", "email", "credit_card", "phone"]);
      const again = await fetchPolicy("k");
      assert.deepEqual(again.allowed_hosts, []);
      assert.equal(again.enforce, false);
      assert.equal(again.redact_pii, false);
    } finally {
      console.warn = originalWarn;
    }
  });
});
