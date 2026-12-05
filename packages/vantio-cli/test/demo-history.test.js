// VAN-516: runs written by `vantio demo` are not real history.
// discover and a history-wide search leave them out unless --include-demo.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const DEMO_HOST = "optics-demo.invalid";

function runCli(args, home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function runsDir(home) { return join(home, ".vantio", "runs"); }

function writeLog(home, name, log) {
  mkdirSync(runsDir(home), { recursive: true, mode: 0o700 });
  writeFileSync(join(runsDir(home), `${name}.json`), JSON.stringify(log), { mode: 0o600 });
}

function realLog(traceId, host) {
  const now = new Date().toISOString();
  return {
    vantio_run_log: "1",
    trace_id: traceId,
    program: "node",
    started_at: now,
    generated_at: now,
    calls: [{ hostname: host, provider: "openai", method: "POST", path: "/v1/chat/completions", status: 200, bytes: 10, ts: now, action: "OBSERVED" }],
  };
}

// A demo log as an older CLI wrote it: no demo marker.
function oldDemoLog(traceId) {
  const log = realLog(traceId, DEMO_HOST);
  log.program = "vantio-demo";
  log.calls[0].bytes = 0;
  return log;
}

function withHome(prefix, fn) {
  return async () => {
    const home = mkdtempSync(join(tmpdir(), prefix));
    try { await fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
  };
}

describe("VAN-516 demo runs and history", () => {
  test("demo writes a log marked demo: true", withHome("v516-mark-", async (home) => {
    const r = await runCli(["demo", "--json"], home);
    assert.equal(r.code, 0, r.stderr);
    const files = readdirSync(runsDir(home)).filter((f) => f.endsWith(".json"));
    assert.equal(files.length, 1);
    const log = JSON.parse(readFileSync(join(runsDir(home), files[0]), "utf8"));
    assert.equal(log.demo, true);
    assert.equal(log.calls[0].hostname, DEMO_HOST);
  }));

  test("after only vantio demo, discover lists no demo host", withHome("v516-disc-", async (home) => {
    assert.equal((await runCli(["demo"], home)).code, 0);
    const text = await runCli(["discover"], home);
    assert.equal(text.code, 0, text.stderr);
    assert.doesNotMatch(text.stdout, /optics-demo\.invalid/);
    assert.match(text.stdout, /Left out 1 demo run\(s\)/);
    assert.match(text.stdout, /--include-demo/);

    const json = await runCli(["discover", "--json"], home);
    assert.equal(json.code, 0, json.stderr);
    const body = JSON.parse(json.stdout);
    assert.deepEqual(body.hosts, []);
    assert.equal(body.scanned_runs, 0);
    assert.equal(body.demo_runs_skipped, 1);
  }));

  test("--include-demo shows the demo host marked as demo", withHome("v516-incl-", async (home) => {
    assert.equal((await runCli(["demo"], home)).code, 0);
    const text = await runCli(["discover", "--include-demo"], home);
    assert.equal(text.code, 0, text.stderr);
    assert.match(text.stdout, /optics-demo\.invalid \(demo\)/);

    const body = JSON.parse((await runCli(["discover", "--include-demo", "--json"], home)).stdout);
    assert.equal(body.hosts.length, 1);
    assert.equal(body.hosts[0].host, DEMO_HOST);
    assert.equal(body.hosts[0].demo, true);
    assert.equal(body.demo_runs_skipped, 0);
  }));

  test("real runs still show next to a demo run, unmarked", withHome("v516-real-", async (home) => {
    assert.equal((await runCli(["demo"], home)).code, 0);
    writeLog(home, "0xreal0001", realLog("0xreal0001", "api.openai.com"));
    const body = JSON.parse((await runCli(["discover", "--json"], home)).stdout);
    assert.deepEqual(body.hosts.map((h) => h.host), ["api.openai.com"]);
    assert.equal(body.hosts[0].demo, false);
    assert.equal(body.hosts[0].total, 1);
    assert.equal(body.scanned_runs, 1);
  }));

  test("a demo log from an older CLI, with no marker, is still left out", withHome("v516-old-", async (home) => {
    writeLog(home, "0xolddemo01", oldDemoLog("0xolddemo01"));
    const body = JSON.parse((await runCli(["discover", "--json"], home)).stdout);
    assert.deepEqual(body.hosts, []);
    assert.equal(body.demo_runs_skipped, 1);
  }));

  test("negative: a real run that calls the demo host name is not treated as demo", withHome("v516-neg1-", async (home) => {
    writeLog(home, "0xreal0002", realLog("0xreal0002", DEMO_HOST));
    const body = JSON.parse((await runCli(["discover", "--json"], home)).stdout);
    assert.equal(body.hosts.length, 1);
    assert.equal(body.hosts[0].demo, false);
    assert.equal(body.demo_runs_skipped, 0);
  }));

  test("negative: demo:true on a real run does not hide it", withHome("v516-flag-", async (home) => {
    const log = realLog("0xrealflag1", "api.openai.com");
    log.demo = true;
    writeLog(home, "0xrealflag1", log);
    const body = JSON.parse((await runCli(["discover", "--json"], home)).stdout);
    assert.deepEqual(body.hosts.map((h) => h.host), ["api.openai.com"]);
    assert.equal(body.demo_runs_skipped, 0);
  }));

  test("mutation: demo:true hides a run only for the demo program and the demo host", withHome("v516-mut-", async (home) => {
    const log = realLog("0xdemomut01", DEMO_HOST);
    log.program = "vantio-demo";
    log.demo = true;
    log.calls[0].bytes = 0;
    writeLog(home, "0xdemomut01", log);
    const body = JSON.parse((await runCli(["discover", "--json"], home)).stdout);
    assert.deepEqual(body.hosts, []);
    assert.equal(body.demo_runs_skipped, 1);
  }));

  test("negative: a program named vantio-demo that calls a real host is not treated as demo", withHome("v516-neg2-", async (home) => {
    const log = realLog("0xreal0003", "api.anthropic.com");
    log.program = "vantio-demo";
    writeLog(home, "0xreal0003", log);
    const body = JSON.parse((await runCli(["discover", "--json"], home)).stdout);
    assert.deepEqual(body.hosts.map((h) => h.host), ["api.anthropic.com"]);
    assert.equal(body.demo_runs_skipped, 0);
  }));

  test("search across history leaves demo runs out; --include-demo and --run find them", withHome("v516-search-", async (home) => {
    const demo = JSON.parse((await runCli(["demo", "--json"], home)).stdout);
    writeLog(home, "0xreal0004", realLog("0xreal0004", "api.openai.com"));

    const plain = await runCli(["search", "chat"], home);
    assert.equal(plain.code, 0, plain.stderr);
    assert.match(plain.stdout, /api\.openai\.com/);
    assert.doesNotMatch(plain.stdout, /optics-demo\.invalid/);

    const incl = await runCli(["search", "chat", "--include-demo"], home);
    assert.match(incl.stdout, /optics-demo\.invalid/);

    const byRun = await runCli(["search", "chat", `--run=${demo.trace_id}`], home);
    assert.match(byRun.stdout, /optics-demo\.invalid/);
  }));
});
