// VAN-387 item 1: the wrapper's own run log write (proc socket rows and the
// process tree) takes the same <trace>.json.lock as the interceptor, so a
// child that is still writing does not lose its calls, or the wrapper its rows.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const INTERCEPTOR_PATH = join(__dirname, "..", "bin", "interceptor.cjs");
const FEATURES_PATH = join(__dirname, "..", "bin", "optics-features.cjs");
const features = createRequire(import.meta.url)(FEATURES_PATH);

// A writer like the interceptor: take the lock, read the log, wait, then
// write the log with one more call and drop the lock.
const SLOW_WRITER = `
const fs = require("node:fs");
const [path, ready] = process.argv.slice(1);
const fd = fs.openSync(path + ".lock", "wx", 0o600);
const log = JSON.parse(fs.readFileSync(path, "utf8"));
fs.writeFileSync(ready, "1");
setTimeout(() => {
  log.calls.push({ hostname: "child.example", mediation: "node_fetch", ts: "2026-11-24T00:00:02.000Z" });
  fs.writeFileSync(path + ".tmp-child", JSON.stringify(log));
  fs.renameSync(path + ".tmp-child", path);
  fs.closeSync(fd);
  fs.unlinkSync(path + ".lock");
}, 600);
`;

function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "vantio-wrap-lock-"));
  const previous = process.env.VANTIO_HOME;
  process.env.VANTIO_HOME = home;
  const done = () => {
    if (previous == null) delete process.env.VANTIO_HOME;
    else process.env.VANTIO_HOME = previous;
    rmSync(home, { recursive: true, force: true });
  };
  return Promise.resolve(fn(home)).finally(done);
}

function baseLog(traceId) {
  return {
    vantio_run_log: "1",
    trace_id: traceId,
    run_id: "run-1",
    program: "agent.js",
    pid: 11,
    started_at: "2026-11-24T00:00:00.000Z",
    calls: [{ hostname: "parent.example", mediation: "node_fetch", ts: "2026-11-24T00:00:01.000Z" }],
  };
}

const SOCKET = { pid: 12, ppid: 11, program: "curl", destination: "socket.example", port: 443 };

describe("wrapper run log write and the run log lock", () => {
  test("the wrapper waits for a writer that holds the lock, and keeps its calls", async () => {
    await withHome(async (home) => {
      const runs = join(home, "runs");
      mkdirSync(runs, { recursive: true });
      const path = join(runs, "0xlock.json");
      writeFileSync(path, JSON.stringify(baseLog("0xlock")));
      const ready = join(home, "ready");
      const writer = spawn(process.execPath, ["-e", SLOW_WRITER, path, ready], { stdio: "ignore" });
      const exited = new Promise((resolve) => writer.on("exit", resolve));
      const deadline = Date.now() + 10000;
      while (!existsSync(ready) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
      assert.ok(existsSync(ready), "the writer did not start");
      features.recordWrappedRun({
        traceId: "0xlock",
        runId: "run-1",
        program: "node",
        pid: 11,
        ppid: 1,
        startedAt: "2026-11-24T00:00:00.000Z",
        processes: [{ pid: 11, ppid: 1, program: "node" }, { pid: 12, ppid: 11, program: "curl" }],
        connections: [SOCKET],
      });
      await exited;
      const log = JSON.parse(readFileSync(path, "utf8"));
      const hosts = log.calls.map((call) => call.hostname).sort();
      assert.deepEqual(hosts, ["child.example", "parent.example", "socket.example"]);
      assert.equal(existsSync(`${path}.lock`), false);
    });
  });

  test("a lock older than 10 s is taken over at once", async () => {
    await withHome(async (home) => {
      const runs = join(home, "runs");
      mkdirSync(runs, { recursive: true });
      const path = join(runs, "0xstale.json");
      writeFileSync(path, JSON.stringify(baseLog("0xstale")));
      writeFileSync(`${path}.lock`, "");
      const old = new Date(Date.now() - 60 * 1000);
      utimesSync(`${path}.lock`, old, old);
      const started = Date.now();
      features.recordWrappedRun({ traceId: "0xstale", runId: "run-1", program: "node", pid: 11, ppid: 1, processes: [], connections: [SOCKET] });
      assert.ok(Date.now() - started < 1000, "took the stale lock over without waiting");
      const log = JSON.parse(readFileSync(path, "utf8"));
      assert.deepEqual(log.calls.map((call) => call.hostname).sort(), ["parent.example", "socket.example"]);
      assert.equal(existsSync(`${path}.lock`), false);
    });
  });

  test("with no earlier log, the wrapper's log carries the run id", async () => {
    await withHome(async (home) => {
      const { log } = features.recordWrappedRun({ traceId: "0xfresh", runId: "run-fresh", program: "node", pid: 11, ppid: 1, processes: [], connections: [] });
      assert.equal(log.run_id, "run-fresh");
      const onDisk = JSON.parse(readFileSync(join(home, "runs", "0xfresh.json"), "utf8"));
      assert.equal(onDisk.run_id, "run-fresh");
    });
  });

  test("a log from another run with the same trace id is replaced, not merged", async () => {
    await withHome(async (home) => {
      const runs = join(home, "runs");
      mkdirSync(runs, { recursive: true });
      writeFileSync(join(runs, "0xother.json"), JSON.stringify(baseLog("0xother")));
      const { log } = features.recordWrappedRun({ traceId: "0xother", runId: "run-2", program: "sh", pid: 21, ppid: 1, processes: [], connections: [SOCKET] });
      assert.equal(log.run_id, "run-2");
      assert.equal(log.program, "sh");
      assert.equal(log.pid, 21);
      assert.deepEqual(log.calls.map((call) => call.hostname), ["socket.example"]);
      const onDisk = JSON.parse(readFileSync(join(runs, "0xother.json"), "utf8"));
      assert.equal(onDisk.run_id, "run-2");
    });
  });

  test("negative: a log of the same run keeps its calls and identity", async () => {
    await withHome(async (home) => {
      const runs = join(home, "runs");
      mkdirSync(runs, { recursive: true });
      writeFileSync(join(runs, "0xsame.json"), JSON.stringify(baseLog("0xsame")));
      const { log } = features.recordWrappedRun({ traceId: "0xsame", runId: "run-1", program: "node", pid: 11, ppid: 1, processes: [], connections: [SOCKET] });
      assert.equal(log.run_id, "run-1");
      assert.equal(log.program, "agent.js");
      assert.deepEqual(log.calls.map((call) => call.hostname).sort(), ["parent.example", "socket.example"]);
    });
  });

  test("negative: a log with no run id (a runtime that sets none) is kept, as on main", async () => {
    await withHome(async (home) => {
      const runs = join(home, "runs");
      mkdirSync(runs, { recursive: true });
      const old = baseLog("0xnoid");
      delete old.run_id;
      writeFileSync(join(runs, "0xnoid.json"), JSON.stringify(old));
      const { log } = features.recordWrappedRun({ traceId: "0xnoid", runId: "run-3", program: "node", pid: 11, ppid: 1, processes: [], connections: [] });
      assert.equal(log.run_id, "run-3");
      assert.equal(log.program, "agent.js");
      assert.deepEqual(log.calls.map((call) => call.hostname), ["parent.example"]);
    });
  });

  test("two vantio runs with one trace id and two run ids keep separate records", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-two-runs-"));
    try {
      const target = join(home, "first.js");
      writeFileSync(target, "require('node:http').request({ host: '127.0.0.1', port: 9, path: '/first-run' }).on('error', () => {}).end();\n");
      const env = { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1", VANTIO_MCP_AWARENESS: "off", VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", VANTIO_TRACE_ID: "0xsharedtrace" };
      const first = spawnSync(process.execPath, [CLI_PATH, "run", "node", target], { env, encoding: "utf8", timeout: 30000 });
      assert.equal(first.status, 0, first.stderr);
      const path = join(home, ".vantio", "runs", "0xsharedtrace.json");
      const one = JSON.parse(readFileSync(path, "utf8"));
      assert.ok(one.calls.some((call) => call.path === "/first-run"), JSON.stringify(one.calls));
      // Not a Node program, so only the wrapper writes the second record.
      const second = spawnSync(process.execPath, [CLI_PATH, "run", "sh", "-c", "exit 0"], { env, encoding: "utf8", timeout: 30000 });
      assert.equal(second.status, 0, second.stderr);
      const two = JSON.parse(readFileSync(path, "utf8"));
      assert.equal(typeof two.run_id, "string");
      assert.notEqual(two.run_id, one.run_id);
      assert.equal(two.program, "sh");
      assert.equal(two.calls.some((call) => call.path === "/first-run"), false, "the second run kept the first run's call");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// The lock wait must end by its deadline whatever sits at the lock path. Each
// case runs in its own process with a time limit, so a wait that never ends
// fails the test instead of hanging the file.
describe("the run log lock wait always ends", () => {
  const WRAPPER = `
const features = require(process.argv[1]);
features.recordWrappedRun({ traceId: "0xlockpath", runId: "run-1", program: "node", pid: 11, ppid: 1, processes: [], connections: [{ pid: 12, ppid: 11, program: "curl", destination: "socket.example", port: 443 }] });
`;

  function runWrapper(home) {
    return spawnSync(process.execPath, ["-e", WRAPPER, FEATURES_PATH], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_HOME: home },
      encoding: "utf8",
      timeout: 10000,
    });
  }

  function runInterceptor(home, extra = {}) {
    const script = join(home, "call.js");
    writeFileSync(script, "require('node:http').request({ host: '127.0.0.1', port: 9, path: '/hooked' }).on('error', () => {}).end();\n");
    return spawnSync(process.execPath, ["--require", INTERCEPTOR_PATH, script], {
      env: {
        PATH: process.env.PATH, HOME: home, VANTIO_HOME: home, VANTIO_TELEMETRY_DISABLED: "1", VANTIO_MCP_AWARENESS: "off",
        VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", VANTIO_TRACE_ID: "0xlockpath", VANTIO_RUN_ID: "run-1", ...extra,
      },
      encoding: "utf8",
      timeout: 20000,
    });
  }

  function lockPath(home) {
    mkdirSync(join(home, "runs"), { recursive: true });
    return join(home, "runs", "0xlockpath.json.lock");
  }

  test("wrapper: a dangling symlink at the lock path is not waited on", async () => {
    await withHome(async (home) => {
      symlinkSync(join(home, "nowhere"), lockPath(home));
      const started = Date.now();
      const result = runWrapper(home);
      assert.equal(result.error, undefined, "the wrapper's write did not end");
      assert.equal(result.status, 0, result.stderr);
      assert.ok(Date.now() - started < 5000);
      const log = JSON.parse(readFileSync(join(home, "runs", "0xlockpath.json"), "utf8"));
      assert.deepEqual(log.calls.map((call) => call.hostname), ["socket.example"]);
      assert.equal(existsSync(join(home, "nowhere")), false, "nothing was created through the symlink");
    });
  });

  test("wrapper: an old directory at the lock path is waited out, then the write goes on", async () => {
    await withHome(async (home) => {
      const lock = lockPath(home);
      mkdirSync(lock);
      const old = new Date(Date.now() - 60 * 1000);
      utimesSync(lock, old, old);
      const result = runWrapper(home);
      assert.equal(result.error, undefined, "the wrapper's write did not end");
      assert.equal(result.status, 0, result.stderr);
      const log = JSON.parse(readFileSync(join(home, "runs", "0xlockpath.json"), "utf8"));
      assert.deepEqual(log.calls.map((call) => call.hostname), ["socket.example"]);
      assert.equal(lstatSync(lock).isDirectory(), true, "a directory is never removed");
    });
  });

  test("interceptor: a dangling symlink at the lock path is not waited on", async () => {
    await withHome(async (home) => {
      symlinkSync(join(home, "nowhere"), lockPath(home));
      const result = runInterceptor(home);
      assert.equal(result.error, undefined, "the program did not exit");
      assert.equal(result.status, 0, result.stderr);
      const log = JSON.parse(readFileSync(join(home, "runs", "0xlockpath.json"), "utf8"));
      assert.deepEqual(log.calls.map((call) => call.path), ["/hooked"]);
      assert.equal(existsSync(join(home, "nowhere")), false);
    });
  });

  test("interceptor: an old directory at the lock path is waited out, then the record is written", async () => {
    await withHome(async (home) => {
      const lock = lockPath(home);
      mkdirSync(lock);
      const old = new Date(Date.now() - 60 * 1000);
      utimesSync(lock, old, old);
      const result = runInterceptor(home, { VANTIO_RUN_RECORD_INTERVAL_MS: "off" });
      assert.equal(result.error, undefined, "the program did not exit");
      assert.equal(result.status, 0, result.stderr);
      const log = JSON.parse(readFileSync(join(home, "runs", "0xlockpath.json"), "utf8"));
      assert.deepEqual(log.calls.map((call) => call.path), ["/hooked"]);
    });
  });

  test("negative: a fresh lock held by a live writer is still waited for", async () => {
    await withHome(async (home) => {
      const lock = lockPath(home);
      writeFileSync(lock, "");
      const holder = spawn(process.execPath, ["-e", `setTimeout(() => require("node:fs").unlinkSync(${JSON.stringify(lock)}), 500)`], { stdio: "ignore" });
      const released = new Promise((resolve) => holder.on("exit", resolve));
      const started = Date.now();
      features.recordWrappedRun({ traceId: "0xlockpath", runId: "run-1", program: "node", pid: 11, ppid: 1, processes: [], connections: [SOCKET] });
      const waited = Date.now() - started;
      await released;
      assert.ok(waited >= 300 && waited < 2500, `waited ${waited} ms`);
    });
  });
});

// The temp file of a run record write is created exclusively and never
// through a symlink (VAN-387, open-core review).
describe("run record temp file", () => {
  test("a symlink at the temp path does not receive the record", async () => {
    await withHome(async (home) => {
      const runs = join(home, "runs");
      mkdirSync(runs, { recursive: true });
      const path = join(runs, "0xtmp.json");
      const victim = join(home, "victim.txt");
      writeFileSync(victim, "untouched");
      for (let n = 1; n <= 200; n += 1) symlinkSync(victim, `${path}.${process.pid}.${n}.tmp`);
      features.writeRunFileAtomic(path, { vantio_run_log: "1", trace_id: "0xtmp", calls: [] });
      assert.equal(readFileSync(victim, "utf8"), "untouched");
      assert.equal(lstatSync(path).isFile(), true);
      assert.equal(JSON.parse(readFileSync(path, "utf8")).trace_id, "0xtmp");
    });
  });
});
