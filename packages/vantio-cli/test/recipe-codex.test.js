// Recipe smoke test: Codex CLI (docs/products/optics/recipes/codex.md).
// The stand-in has the npm launch shape: a Node bin script that starts a
// native binary. Here the native binary is curl, which makes two requests in
// two processes. Optics sees a program that is not Node or Python only through
// /proc sampling on Linux. The real Codex CLI is not installed or run here.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { callsTo, cleanup, makeNodeBin, makeWorkdir, nonLoopbackIpv4, runVantio, startStub } from "./recipe-harness.js";

const CANARY = "CANARY_RECIPE_CODEX_c03a";

function hasCurl() {
  try {
    execFileSync("curl", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const IP = nonLoopbackIpv4();
const SKIP = process.platform !== "linux"
  ? "/proc sampling is Linux only"
  : !IP ? "no non-loopback IPv4 address on this host" : !hasCurl() ? "curl is not on PATH" : false;

const LAUNCHER = `
const { spawnSync } = require("node:child_process");
for (let i = 0; i < 2; i += 1) {
  const r = spawnSync("curl", ["-s", "-o", "/dev/null", "-d", process.env.CANARY, process.env.OPENAI_BASE_URL + "/responses"], { stdio: "inherit" });
  if (r.status !== 0) process.exit(r.status == null ? 1 : r.status);
}
`;

describe("recipe: Codex CLI (Node launcher, native child)", { timeout: 60000, skip: SKIP }, () => {
  let stub;
  let loopStub;
  let dir;
  let bin;

  before(async () => {
    stub = await startStub(IP);
    loopStub = await startStub("127.0.0.1");
    dir = makeWorkdir("codex");
    bin = makeNodeBin(dir, "codex", LAUNCHER);
  });

  after(async () => {
    await stub.close();
    await loopStub.close();
    cleanup(dir);
  });

  test("vantio run <codex bin> records the stub address once, with port and no per-call detail", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, [bin], { OPENAI_BASE_URL: `${stub.origin}/v1`, CANARY });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 2, "the native child sent two requests");
    const calls = callsTo(result.record, IP);
    assert.equal(calls.length, 1, JSON.stringify(result.record && result.record.calls));
    const [call] = calls;
    assert.equal(call.mediation, "proc_socket");
    assert.equal(call.port, stub.port);
    assert.equal(call.program, "curl");
    assert.equal(call.method, null);
    assert.equal(call.path, null);
    assert.equal(call.status, null);
    assert.equal(call.request_bytes, null);
    assert.equal(call.duration_ms, null);
    const programs = result.record.processes.map((proc) => proc.program);
    assert.equal(programs[0], "codex");
    assert.ok(programs.includes("curl"), JSON.stringify(programs));
    assert.equal(result.files.includes(CANARY), false, "request body reached a file");
  });

  test("negative: a native child talking to a loopback address records 0 calls", async () => {
    loopStub.seen.length = 0;
    const result = await runVantio(dir, [bin], { OPENAI_BASE_URL: `${loopStub.origin}/v1`, CANARY });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(loopStub.seen.length, 2);
    assert.equal(result.record.calls.length, 0, JSON.stringify(result.record.calls));
  });
});
