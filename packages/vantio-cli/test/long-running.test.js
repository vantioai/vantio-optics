// VAN-458: signals and the running record of `vantio run`.
//
// Every test uses a throwaway HOME and VANTIO_HOME and a local stand-in server
// on 127.0.0.1. No real LLM provider is called. Waits poll with a timeout.
// There is no fixed sleep that a test depends on.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, readFileSync, readdirSync, writeFileSync, mkdirSync, existsSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const SDK_PY = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const features = require("../bin/optics-features.cjs");

const hasPython = spawnSync("python3", ["--version"]).status === 0;

let standIn;
let standInPort;
let work;

before(async () => {
  standIn = createServer((req, res) => { req.resume(); res.end("ok"); });
  await new Promise((resolve) => standIn.listen(0, "127.0.0.1", resolve));
  standInPort = standIn.address().port;
  work = tempDir("van458-");
  // A Node program that calls the stand-in, then reacts to signals by mode.
  writeFileSync(join(work, "agent.mjs"), `
import http from "node:http";
const [port, mode] = process.argv.slice(2);
let n = 0;
function call() {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path: "/v1/c" + (n++), method: "POST" }, (res) => {
      res.resume();
      res.on("end", resolve);
    });
    req.on("error", resolve);
    req.end("{}");
  });
}
let terms = 0;
if (mode === "exit3") process.on("SIGTERM", () => process.exit(3));
if (mode === "twice") {
  process.on("SIGTERM", () => {
    terms += 1;
    console.log("term " + terms);
    if (terms >= 2) process.exit(0);
  });
}
if (mode === "ignore") process.on("SIGTERM", () => console.log("ignored"));
await call();
console.log("ready " + process.pid);
if (mode === "finite") {
  await call();
  await call();
  process.exit(0);
}
setInterval(call, 100);
`);
  writeFileSync(join(work, "agent.py"), `
import os, signal, sys, time, urllib.request
port, mode = sys.argv[1], sys.argv[2]
n = 0
def call():
    global n
    req = urllib.request.Request("http://127.0.0.1:%s/v1/p%d" % (port, n), data=b"{}")
    n += 1
    try:
        urllib.request.urlopen(req, timeout=2).read()
    except Exception:
        pass
if mode == "exit3":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(3))
call()
print("ready", os.getpid(), flush=True)
while True:
    call()
    time.sleep(0.1)
`);
});

const started = { procs: new Set(), pids: new Set(), dirs: new Set() };

function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  started.dirs.add(dir);
  return dir;
}

// Leave nothing behind: no process and no temp directory. Runs after the
// tests, and also when this file ends early (a failed test, a timeout that
// ends the process, or a signal from the test runner).
function descendants(pid) {
  let kids = [];
  try { kids = readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").split(/\s+/).filter(Boolean).map(Number); } catch { /* gone, or not Linux */ }
  return kids.flatMap((kid) => [kid, ...descendants(kid)]);
}

function cleanUp() {
  for (const proc of started.procs) {
    if (proc.exitCode !== null || proc.signalCode !== null) continue;
    // SIGKILL is not passed on, so end the program under `vantio run` first.
    for (const pid of descendants(proc.pid)) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
    try { proc.kill("SIGKILL"); } catch { /* gone */ }
  }
  for (const pid of started.pids) { try { process.kill(pid, "SIGKILL"); } catch { /* gone */ } }
  for (const dir of started.dirs) { try { rmSync(dir, { recursive: true, force: true }); } catch { /* gone */ } }
}
process.on("exit", cleanUp);
for (const name of ["SIGTERM", "SIGINT", "SIGHUP"]) {
  process.once(name, () => { cleanUp(); process.exit(1); });
}

after(async () => {
  cleanUp();
  standIn.closeAllConnections();
  await new Promise((resolve) => standIn.close(resolve));
});

async function until(fn, what, timeoutMs = 15000, stepMs = 25) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, stepMs));
  }
}

function alive(pid) {
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function newHome() {
  const home = tempDir("van458-home-");
  return { home, vantioHome: join(home, ".vantio"), runs: join(home, ".vantio", "runs") };
}

function envFor(h, extra = {}) {
  return {
    PATH: process.env.PATH,
    HOME: h.home,
    VANTIO_HOME: h.vantioHome,
    VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
    VANTIO_RUN_RECORD_INTERVAL_MS: "1000",
    ...extra,
  };
}

// How long a test waits for `vantio run` to exit. A run that never exits (for
// example because a signal was not passed on) fails that test with this
// message. It does not hang the file.
const EXIT_WAIT_MS = 30000;

// Start `vantio run ...`. Child output is collected so a test can wait on it.
function startRun(args, h, extra = {}, nodeArgs = []) {
  // detached: no controlling terminal, as under a supervisor. SIGINT and
  // SIGHUP sent to the wrapper alone are then passed on. A terminal
  // foreground group would treat those two as already delivered (VAN-402).
  const proc = spawn(process.execPath, [...nodeArgs, CLI_PATH, "run", ...args], {
    env: envFor(h, extra),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  const run = { proc, stdout: "", stderr: "" };
  started.procs.add(proc);
  proc.stdout.on("data", (c) => { run.stdout += c; });
  proc.stderr.on("data", (c) => { run.stderr += c; });
  const exit = new Promise((resolve) => proc.on("exit", (code, signal) => resolve({ code, signal })));
  run.exitedWithin = (waitMs) => {
    let timer;
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new assert.AssertionError({
        message: `vantio run ${args[0]} did not exit within ${waitMs} ms`,
      })), waitMs);
    });
    return Promise.race([exit, late]).finally(() => clearTimeout(timer));
  };
  Object.defineProperty(run, "exited", { get: () => run.exitedWithin(EXIT_WAIT_MS) });
  run.childPid = async () => {
    const m = await until(() => /ready (\d+)/.exec(run.stdout), "the program to be ready", 30000);
    started.pids.add(Number(m[1]));
    return Number(m[1]);
  };
  return run;
}

function runFiles(h) {
  try { return readdirSync(h.runs).filter((f) => f.endsWith(".json")); } catch { return []; }
}

function readOnlyRun(h) {
  const files = runFiles(h);
  assert.equal(files.length, 1, `expected one run file, got ${files.join(",")}`);
  return JSON.parse(readFileSync(join(h.runs, files[0]), "utf8"));
}

function runCli(args, h, extra = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { env: envFor(h, extra), encoding: "utf8" });
}

const SIGNAL_NUMBER = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 };

describe("signals reach the program and the run record is written", () => {
  for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) {
    test(`node program: ${signal} stops the program, writes the run file, ends with ${signal}`, async () => {
      const h = newHome();
      const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "plain"], h);
      const pid = await run.childPid();
      // The program dies without writing its own final record (default signal
      // action). The calls come from its last running record, so wait for it.
      await until(() => {
        try { return JSON.parse(readFileSync(join(h.runs, runFiles(h)[0]), "utf8")).calls.length >= 1; } catch { return false; }
      }, "a running record with a call");
      run.proc.kill(signal);
      const { code, signal: endedBy } = await run.exited;
      // vantio run ends itself with the same signal: the shell sees 128 + n.
      assert.equal(endedBy, signal, `exit was code=${code} signal=${endedBy}`);
      assert.equal(128 + SIGNAL_NUMBER[signal], 128 + SIGNAL_NUMBER[endedBy]);
      await until(() => !alive(pid), "the program to be gone", 5000);
      const log = readOnlyRun(h);
      assert.equal(log.vantio_run_log, "1");
      assert.equal(log.run_state, undefined, "the final record is not marked running");
      assert.equal(log.exit_signal, signal);
      assert.equal(log.exit_code, null);
      assert.ok(log.calls.length >= 1, "the call made before the signal is in the record");
      assert.ok(log.calls.every((c) => c.hostname === "127.0.0.1"));
      rmSync(h.home, { recursive: true, force: true });
    });
  }

  test("a program that handles SIGTERM and exits 3 gives vantio run exit code 3", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "exit3"], h);
    const pid = await run.childPid();
    run.proc.kill("SIGTERM");
    const { code, signal } = await run.exited;
    assert.equal(signal, null);
    assert.equal(code, 3);
    assert.equal(alive(pid), false);
    assert.equal(readOnlyRun(h).run_state, undefined);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("a second signal is passed on and the program is not orphaned", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "twice"], h);
    const pid = await run.childPid();
    run.proc.kill("SIGTERM");
    await until(() => /term 1/.test(run.stdout), "the program to see the first SIGTERM");
    // The program survived the first signal, so vantio run must still be waiting.
    assert.equal(run.proc.exitCode, null);
    assert.equal(run.proc.signalCode, null);
    assert.equal(alive(pid), true);
    run.proc.kill("SIGTERM");
    const { code, signal } = await run.exited;
    assert.match(run.stdout, /term 2/);
    assert.equal(signal, null);
    assert.equal(code, 0);
    assert.equal(alive(pid), false);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("negative: a program that ignores SIGTERM keeps vantio run waiting; vantio run is not ended by the signal", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "ignore"], h);
    const pid = await run.childPid();
    run.proc.kill("SIGTERM");
    await until(() => /ignored/.test(run.stdout), "the program to ignore SIGTERM");
    assert.equal(run.proc.exitCode, null, "vantio run must not exit while the program lives");
    assert.equal(run.proc.signalCode, null);
    assert.equal(alive(pid), true);
    // vantio run does not escalate. End the program by hand.
    process.kill(pid, "SIGKILL");
    const { signal } = await run.exited;
    assert.equal(signal, "SIGKILL", "vantio run reports how the program ended");
    await until(() => !alive(pid), "the program to be gone", 5000);
    const log = readOnlyRun(h);
    assert.equal(log.exit_signal, "SIGKILL");
    rmSync(h.home, { recursive: true, force: true });
  });

  test("a program that is not Node or Python: SIGTERM is passed to it", async () => {
    const h = newHome();
    const script = 'trap "exit 7" TERM; echo ready $$; while :; do sleep 0.05; done';
    const run = startRun(["sh", "-c", script], h);
    const pid = await run.childPid();
    run.proc.kill("SIGTERM");
    const { code, signal } = await run.exited;
    assert.equal(signal, null);
    assert.equal(code, 7);
    await until(() => !alive(pid), "the shell to be gone", 5000);
    const log = readOnlyRun(h);
    assert.equal(log.run_state, undefined);
    assert.equal(log.exit_code, 7);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("a program that exits on its own keeps its exit code", async () => {
    const h = newHome();
    const run = startRun(["sh", "-c", "exit 5"], h);
    const { code, signal } = await run.exited;
    assert.equal(signal, null);
    assert.equal(code, 5);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("python program: SIGTERM stops it and the run file is written", { skip: !hasPython }, async () => {
    const h = newHome();
    const run = startRun(["python3", join(work, "agent.py"), String(standInPort), "plain"], h, { PYTHONPATH: SDK_PY });
    const pid = await run.childPid();
    run.proc.kill("SIGTERM");
    const { signal } = await run.exited;
    assert.equal(signal, "SIGTERM");
    await until(() => !alive(pid), "the program to be gone", 5000);
    const log = readOnlyRun(h);
    assert.equal(log.run_state, undefined);
    assert.equal(log.exit_signal, "SIGTERM");
    assert.ok(log.calls.length >= 1);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("python program that exits 3 on SIGTERM gives exit code 3", { skip: !hasPython }, async () => {
    const h = newHome();
    const run = startRun(["python3", join(work, "agent.py"), String(standInPort), "exit3"], h, { PYTHONPATH: SDK_PY });
    const pid = await run.childPid();
    run.proc.kill("SIGTERM");
    const { code, signal } = await run.exited;
    assert.equal(signal, null);
    assert.equal(code, 3);
    assert.equal(alive(pid), false);
    rmSync(h.home, { recursive: true, force: true });
  });
});

describe("a running program keeps a run record", () => {
  test("node: a running record is visible to discover, then the final record replaces it", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "plain"], h);
    const pid = await run.childPid();
    const seen = await until(() => {
      const files = runFiles(h);
      if (!files.length) return null;
      try {
        const log = JSON.parse(readFileSync(join(h.runs, files[0]), "utf8"));
        return log.run_state === "running" && log.calls.length >= 1 ? log : null;
      } catch { return null; }
    }, "a running record with a call");
    assert.equal(seen.update_interval_ms, 1000);
    assert.equal(seen.vantio_run_log, "1");
    // discover reads it while the program is still running.
    const found = runCli(["discover", "--json"], h);
    assert.equal(found.status, 0, found.stderr);
    const report = JSON.parse(found.stdout);
    assert.equal(report.running_runs, 1);
    assert.equal(report.unfinished_runs, 0);
    assert.ok(report.hosts.some((row) => row.host === "127.0.0.1" && row.total >= 1));
    const text = runCli(["discover"], h);
    assert.match(text.stdout, /1 run\(s\) still running/);
    // The record holds metadata only.
    const raw = readFileSync(join(h.runs, runFiles(h)[0]), "utf8");
    assert.doesNotMatch(raw, /"body"|authorization|"headers"/i);
    run.proc.kill("SIGTERM");
    await run.exited;
    await until(() => !alive(pid), "the program to be gone", 5000);
    const final = readOnlyRun(h);
    assert.equal(final.run_state, undefined);
    assert.equal(final.update_interval_ms, undefined);
    assert.equal(runCli(["discover", "--json"], h).stdout.includes('"running_runs": 0'), true);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("node: a program that exits on its own writes a final record with no run_state", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "finite"], h);
    const { code } = await run.exited;
    assert.equal(code, 0);
    const log = readOnlyRun(h);
    assert.equal(log.run_state, undefined);
    assert.equal(log.calls.length, 3);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("negative: VANTIO_RUN_RECORD_INTERVAL_MS=off writes no record while the program runs", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "plain"], h, {
      VANTIO_RUN_RECORD_INTERVAL_MS: "off",
    });
    const pid = await run.childPid();
    // Wait until the program has made several more calls, then look.
    await until(() => (run.stdout.match(/ready/g) || []).length >= 1, "ready");
    assert.deepEqual(runFiles(h), [], "no running record when the interval is off");
    run.proc.kill("SIGTERM");
    await run.exited;
    await until(() => !alive(pid), "the program to be gone", 5000);
    // The final record is still written by vantio run.
    assert.equal(readOnlyRun(h).run_state, undefined);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("a reader polling the file in a tight loop never sees invalid JSON", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "plain"], h, {
      VANTIO_RUN_RECORD_INTERVAL_MS: "1000",
    });
    const pid = await run.childPid();
    await until(() => runFiles(h).length === 1, "the run file");
    const file = join(h.runs, runFiles(h)[0]);
    const stamps = new Set();
    let reads = 0;
    let bad = 0;
    const end = Date.now() + 3500;
    while (Date.now() < end) {
      try {
        const log = JSON.parse(readFileSync(file, "utf8"));
        stamps.add(log.generated_at);
        reads += 1;
      } catch { bad += 1; }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(bad, 0, `${bad} of ${reads + bad} reads failed to parse`);
    assert.ok(reads > 100, `only ${reads} reads`);
    assert.ok(stamps.size >= 2, "the record was rewritten while it was read");
    run.proc.kill("SIGTERM");
    await run.exited;
    await until(() => !alive(pid), "the program to be gone", 5000);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("a non-Node program has a running record written by vantio run, replaced at exit", async () => {
    const h = newHome();
    const run = startRun(["sh", "-c", 'trap "exit 0" TERM; echo ready $$; while :; do sleep 0.05; done'], h);
    await run.childPid();
    const seen = await until(() => {
      const files = runFiles(h);
      if (!files.length) return null;
      try {
        const log = JSON.parse(readFileSync(join(h.runs, files[0]), "utf8"));
        return log.run_state === "running" ? log : null;
      } catch { return null; }
    }, "a running record from vantio run");
    assert.equal(seen.update_interval_ms, 1000);
    assert.ok(seen.processes.length >= 1);
    run.proc.kill("SIGTERM");
    await run.exited;
    assert.equal(readOnlyRun(h).run_state, undefined);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("SIGKILL of vantio run leaves the last running record, still marked running", async () => {
    const h = newHome();
    const run = startRun(["node", join(work, "agent.mjs"), String(standInPort), "plain"], h);
    const pid = await run.childPid();
    await until(() => {
      try { return JSON.parse(readFileSync(join(h.runs, runFiles(h)[0]), "utf8")).calls.length >= 1; } catch { return false; }
    }, "a running record with a call");
    run.proc.kill("SIGKILL");
    const { signal } = await run.exited;
    assert.equal(signal, "SIGKILL");
    const log = readOnlyRun(h);
    assert.equal(log.run_state, "running", "nothing could replace the running record");
    // The program is not ours to leave behind in the test.
    process.kill(pid, "SIGKILL");
    await until(() => !alive(pid), "the program to be gone", 5000);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("python: a running record is visible while the program runs", { skip: !hasPython }, async () => {
    const h = newHome();
    const run = startRun(["python3", join(work, "agent.py"), String(standInPort), "plain"], h, { PYTHONPATH: SDK_PY });
    const pid = await run.childPid();
    const seen = await until(() => {
      const files = runFiles(h);
      if (!files.length) return null;
      try {
        const log = JSON.parse(readFileSync(join(h.runs, files[0]), "utf8"));
        return log.run_state === "running" && log.calls.length >= 1 ? log : null;
      } catch { return null; }
    }, "a running record with a call");
    assert.equal(seen.update_interval_ms, 1000);
    assert.equal(seen.calls[0].method, "POST");
    const report = JSON.parse(runCli(["discover", "--json"], h).stdout);
    assert.equal(report.running_runs, 1);
    run.proc.kill("SIGTERM");
    await run.exited;
    await until(() => !alive(pid), "the program to be gone", 5000);
    assert.equal(readOnlyRun(h).run_state, undefined);
    rmSync(h.home, { recursive: true, force: true });
  });
});

describe("readers handle running and unfinished records", () => {
  function fixtureLog(trace, extra) {
    const now = Date.now();
    return {
      vantio_run_log: "1",
      schema_version: 2,
      plane: "optics",
      trace_id: trace,
      program: "svc",
      system_hostname: "fixture-host",
      pid: 4242,
      started_at: new Date(now - 600000).toISOString(),
      generated_at: new Date(now).toISOString(),
      calls: [{ hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/x", bytes: 10, status: 200, ok: true, action: "OBSERVED", ts: new Date(now).toISOString() }],
      summary: { total_calls: 1, total_bytes: 10, hosts: ["api.openai.com"] },
      ...extra,
    };
  }
  let h;
  before(() => {
    h = newHome();
    mkdirSync(h.runs, { recursive: true });
    const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    // A writer that was killed half way leaves a temp file. Readers skip it.
    mkdirSync(join(h.runs, ".tmp"), { recursive: true });
    writeFileSync(join(h.runs, ".tmp", "1-1-half.json"), "{\"vantio_run_log\": ");
    writeFileSync(join(h.runs, "fin1.json.1.1.tmp"), "{");
    writeFileSync(join(h.runs, "fin1.json"), JSON.stringify(fixtureLog("fin1")));
    writeFileSync(join(h.runs, "run1.json"), JSON.stringify(fixtureLog("run1", { run_state: "running", update_interval_ms: 5000 })));
    writeFileSync(join(h.runs, "stale1.json"), JSON.stringify(fixtureLog("stale1", { run_state: "running", update_interval_ms: 5000, generated_at: old })));
  });
  after(() => rmSync(h.home, { recursive: true, force: true }));

  test("discover counts running and unfinished runs and still lists their hosts", () => {
    const report = JSON.parse(runCli(["discover", "--json"], h).stdout);
    assert.equal(report.scanned_runs, 3);
    assert.equal(report.running_runs, 1);
    assert.equal(report.unfinished_runs, 1);
    assert.equal(report.hosts[0].total, 3);
    const text = runCli(["discover"], h).stdout;
    assert.match(text, /1 run\(s\) still running/);
    assert.match(text, /1 run\(s\) unfinished.*crashed or been killed/);
  });

  test("prove marks the run state in json, markdown and the list", () => {
    const state = (id) => JSON.parse(runCli(["prove", "--run", id, "--json"], h).stdout).run_state;
    assert.equal(state("fin1"), "finished");
    assert.equal(state("run1"), "running");
    assert.equal(state("stale1"), "unfinished");
    assert.match(runCli(["prove", "--run", "run1", "--format", "md"], h).stdout, /Run state \| still running/);
    assert.match(runCli(["prove", "--run", "stale1", "--format", "md"], h).stdout, /Run state \| unfinished, no update for \d+s/);
    assert.doesNotMatch(runCli(["prove", "--run", "fin1", "--format", "md"], h).stdout, /Run state/);
    const list = runCli(["prove", "--list"], h).stdout;
    assert.match(list, /run1 \[running\]/);
    assert.match(list, /stale1 \[unfinished\]/);
    assert.doesNotMatch(list, /fin1 \[/);
  });

  test("diff reports the state of each side", () => {
    const json = JSON.parse(runCli(["diff", "fin1", "run1", "--json"], h).stdout);
    assert.equal(json.a.run_state, "finished");
    assert.equal(json.b.run_state, "running");
    const text = runCli(["diff", "fin1", "stale1"], h).stdout;
    assert.match(text, /Note: run B is unfinished/);
    assert.doesNotMatch(runCli(["diff", "fin1", "fin1"], h).stdout, /Note: run/);
  });

  test("coverage counts running and unfinished run records", () => {
    const report = JSON.parse(runCli(["coverage", "--json"], h).stdout);
    assert.deepEqual(report.run_records, { running: 1, unfinished: 1 });
    assert.match(runCli(["coverage"], h).stdout, /Run records still running: 1/);
    assert.match(runCli(["coverage"], h).stdout, /Run records unfinished: 1/);
  });
});

describe("run record helpers", () => {
  test("runRecordIntervalMs: default, floor, off, and bad input", () => {
    const f = (v) => features.runRecordIntervalMs(v === undefined ? null : v);
    assert.equal(f(undefined), 5000);
    assert.equal(f(""), 5000);
    assert.equal(f("2500"), 2500);
    assert.equal(f("10"), 1000, "a value below 1000 is raised to 1000");
    assert.equal(f("0"), 0);
    assert.equal(f("off"), 0);
    assert.equal(f("OFF"), 0);
    assert.equal(f("fast"), 5000, "an unreadable value falls back to the default");
    assert.equal(f("-5"), 5000);
    assert.equal(f("99999999999"), 3600000);
  });

  test("runStateOf: finished, running, unfinished", () => {
    const now = Date.parse("2026-11-25T12:00:00Z");
    const at = (ms) => new Date(now - ms).toISOString();
    assert.equal(features.runStateOf({ calls: [] }, now).state, "finished");
    assert.equal(features.runStateOf({ run_state: "finished" }, now).state, "finished");
    assert.equal(features.runStateOf({ run_state: "running", update_interval_ms: 5000, generated_at: at(14000) }, now).state, "running");
    assert.equal(features.runStateOf({ run_state: "running", update_interval_ms: 5000, generated_at: at(16000) }, now).state, "unfinished");
    // Three intervals when that is longer than 15 seconds.
    assert.equal(features.runStateOf({ run_state: "running", update_interval_ms: 20000, generated_at: at(59000) }, now).state, "running");
    assert.equal(features.runStateOf({ run_state: "running", update_interval_ms: 20000, generated_at: at(61000) }, now).state, "unfinished");
    assert.equal(features.runStateOf({ run_state: "running", generated_at: "not a date" }, now).state, "unfinished");
  });

  test("negative: a run_state this reader does not know is never read as finished", () => {
    const now = Date.parse("2026-11-25T12:00:00Z");
    const at = (ms) => new Date(now - ms).toISOString();
    for (const marker of ["RUNNING", "Running", "paused", "", 1, true, {}]) {
      const fresh = { run_state: marker, update_interval_ms: 5000, generated_at: at(1000) };
      const stale = { run_state: marker, update_interval_ms: 5000, generated_at: at(16000) };
      assert.equal(features.runStateOf(fresh, now).state, "running", `fresh ${JSON.stringify(marker)}`);
      assert.equal(features.runStateOf(stale, now).state, "unfinished", `stale ${JSON.stringify(marker)}`);
    }
    // Finished: no marker, a null marker, or the word the readers print.
    assert.equal(features.runStateOf({ run_state: null, generated_at: at(1000) }, now).state, "finished");
    assert.equal(features.runStateOf({ run_state: "finished", generated_at: at(1000) }, now).state, "finished");
    // The CLI readers use the same rule.
    const h = newHome();
    mkdirSync(h.runs, { recursive: true });
    writeFileSync(join(h.runs, "odd.json"), JSON.stringify({
      vantio_run_log: "1", trace_id: "odd", run_state: "RUNNING", update_interval_ms: 5000,
      started_at: new Date(Date.now() - 60000).toISOString(), generated_at: new Date().toISOString(),
      calls: [{ hostname: "api.openai.com", action: "OBSERVED", bytes: 1 }],
      summary: { total_calls: 1, total_bytes: 1, hosts: ["api.openai.com"] },
    }));
    assert.equal(JSON.parse(runCli(["discover", "--json"], h).stdout).running_runs, 1);
    assert.equal(JSON.parse(runCli(["prove", "--run", "odd", "--json"], h).stdout).run_state, "running");
  });

  test("writeRunFileAtomic: a reader in another process never sees half a file", async () => {
    const dir = tempDir("van458-atomic-");
    const file = join(dir, "run.json");
    writeFileSync(file, JSON.stringify({ n: -1 }));
    const writer = spawn(process.execPath, ["-e", `
      const { writeRunFileAtomic } = require(${JSON.stringify(join(__dirname, "..", "bin", "optics-features.cjs"))});
      const filler = "x".repeat(200000);
      for (let i = 0; i < 300; i += 1) writeRunFileAtomic(process.argv[1], { n: i, filler }, i % 2 ? { finalRecord: true } : undefined);
    `, file], { stdio: "ignore" });
    const done = new Promise((resolve) => writer.on("exit", resolve));
    let finished = false;
    done.then(() => { finished = true; });
    let reads = 0;
    let bad = 0;
    while (!finished) {
      try { JSON.parse(readFileSync(file, "utf8")); reads += 1; } catch { bad += 1; }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal(await done, 0);
    assert.equal(bad, 0, `${bad} of ${reads + bad} reads failed to parse`);
    assert.ok(reads > 10);
    assert.deepEqual(readdirSync(dir).filter((n) => n !== ".tmp"), ["run.json"], "no temp file is left behind");
    assert.deepEqual(readdirSync(join(dir, ".tmp")), [], "no temp file is left in .tmp");
    rmSync(dir, { recursive: true, force: true });
  });
});

describe("a signal after the program is gone does not stop the final record", () => {
  // The second signal lands while `vantio run` handles the program's exit.
  // Each case is run several times at once: the window is a few milliseconds.
  const ROUNDS = 3;
  const patterns = [
    ["SIGTERM", "SIGTERM", 1],
    ["SIGTERM", "SIGTERM", 3],
    ["SIGTERM", "SIGTERM", 10],
    ["SIGINT", "SIGTERM", 1],
  ];

  async function doubleSignal(args, extra, first, second, gapMs) {
    const h = newHome();
    const run = startRun(args, h, extra);
    const pid = await run.childPid();
    run.proc.kill(first);
    await new Promise((resolve) => setTimeout(resolve, gapMs));
    run.proc.kill(second);
    const { code, signal } = await run.exited;
    await until(() => !alive(pid), "the program to be gone", 5000);
    const files = runFiles(h);
    let log = null;
    try { log = JSON.parse(readFileSync(join(h.runs, files[0]), "utf8")); } catch { /* reported below */ }
    rmSync(h.home, { recursive: true, force: true });
    if (files.length !== 1 || !log) return `no run file (exit code=${code} signal=${signal})`;
    if ("run_state" in log) return `the record is still marked ${log.run_state}`;
    if (![first, second].includes(log.exit_signal)) return `exit_signal is ${log.exit_signal}`;
    if (![first, second].includes(signal)) return `vantio run ended with code=${code} signal=${signal}`;
    return "";
  }

  test("a signal that lands during the final write does not stop it", async () => {
    // Loaded into `vantio run` only. It sends SIGTERM to `vantio run` from
    // inside the write of the run record, after the program has exited.
    const hook = join(work, "signal-during-write.cjs");
    writeFileSync(hook, `
const fs = require("node:fs");
const realWrite = fs.writeFileSync;
fs.writeFileSync = function signalThenWrite(path, ...rest) {
  if (String(path).includes("/runs/")) process.kill(process.pid, "SIGTERM");
  return realWrite.call(this, path, ...rest);
};
`);
    const h = newHome();
    const run = startRun(["sh", "-c", "exit 6"], h, { VANTIO_RUN_RECORD_INTERVAL_MS: "off" }, ["--require", hook]);
    const { code, signal } = await run.exited;
    assert.equal(code, 6, `exit was code=${code} signal=${signal}: the reported exit is the program's`);
    const log = readOnlyRun(h);
    assert.equal(log.run_state, undefined);
    assert.equal(log.exit_code, 6);
    rmSync(h.home, { recursive: true, force: true });
  });

  const programs = [
    ["sleep", () => ["sh", "-c", "echo ready $$; exec sleep 60"], {}, false],
    ["a Node program", () => ["node", join(work, "agent.mjs"), String(standInPort), "plain"], {}, false],
    ["a Python program", () => ["python3", join(work, "agent.py"), String(standInPort), "plain"], { PYTHONPATH: SDK_PY }, !hasPython],
  ];
  for (const [label, args, extra, skip] of programs) {
    test(`${label}: two signals 1, 3 and 10 ms apart always leave a final record`, { skip }, async () => {
      const bad = [];
      for (const [first, second, gapMs] of patterns) {
        const results = await Promise.all(
          Array.from({ length: ROUNDS }, () => doubleSignal(args(), extra, first, second, gapMs)),
        );
        results.forEach((r) => { if (r) bad.push(`${first} then ${second} after ${gapMs} ms: ${r}`); });
      }
      assert.deepEqual(bad, [], `${bad.length} of ${patterns.length * ROUNDS} runs`);
    });
  }
});

describe("a signal that arrives while the program is being started is not lost", () => {
  test("SIGTERM during the spawn call reaches the program and the record is written", async () => {
    // Loaded into `vantio run` only. It sends SIGTERM to `vantio run` from
    // inside the call that starts the program, before that call returns.
    const hook = join(work, "signal-during-spawn.cjs");
    writeFileSync(hook, `
const cp = require("node:child_process");
const { syncBuiltinESMExports } = require("node:module");
const realSpawn = cp.spawn;
let fired = false;
cp.spawn = function spawnThenSignal(...args) {
  const child = realSpawn.apply(this, args);
  if (!fired) {
    fired = true;
    process.stderr.write("spawned " + child.pid + "\\n");
    process.kill(process.pid, "SIGTERM");
  }
  return child;
};
syncBuiltinESMExports();
`);
    const h = newHome();
    const run = startRun(["sleep", "60"], h, {}, ["--require", hook]);
    const m = await until(() => /spawned (\d+)/.exec(run.stderr), "the program to be started");
    const pid = Number(m[1]);
    started.pids.add(pid);
    const { code, signal } = await run.exited;
    assert.equal(signal, "SIGTERM", `exit was code=${code} signal=${signal}`);
    await until(() => !alive(pid), "the program to be gone: the early signal was not passed on", 5000);
    const log = readOnlyRun(h);
    assert.equal(log.run_state, undefined);
    assert.equal(log.exit_signal, "SIGTERM", "vantio run waited for the program and recorded how it ended");
    rmSync(h.home, { recursive: true, force: true });
  });
});

describe("one run, one record owner", () => {
  test("node: a hooked child process never replaces the running parent's record", async () => {
    const h = newHome();
    const marker = join(h.home, "parent-is-leaving");
    writeFileSync(join(work, "child.cjs"), `
require("node:http").request({ host: "127.0.0.1", port: process.argv[2], path: "/child", method: "POST" }, (res) => res.resume()).end("{}");
`);
    writeFileSync(join(work, "parent.mjs"), `
import http from "node:http";
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const [port, marker, child] = process.argv.slice(2);
function call(path) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST" }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.end("{}");
  });
}
await call("/parent-first");
console.log("ready " + process.pid);
const calls = setInterval(() => call("/parent-more"), 50);
for (let i = 0; i < 3; i += 1) {
  // The child inherits NODE_OPTIONS, so the hook is loaded in it too.
  await new Promise((resolve) => spawn(process.execPath, [child, port], { stdio: "ignore" }).on("exit", resolve));
  await new Promise((resolve) => setTimeout(resolve, 1000));
}
clearInterval(calls);
writeFileSync(marker, "");
`);
    const run = startRun(["node", join(work, "parent.mjs"), String(standInPort), marker, join(work, "child.cjs")], h);
    const pid = await run.childPid();
    let over = false;
    const exited = run.exitedWithin(90000).finally(() => { over = true; });
    exited.catch(() => { /* reported by the await below */ });
    let reads = 0;
    const bad = [];
    while (!over) {
      let log = null;
      try { log = JSON.parse(readFileSync(join(h.runs, runFiles(h)[0]), "utf8")); } catch { /* no file yet */ }
      // The parent makes the marker file only when its work is over. A read
      // made before that must be the parent's running record.
      if (log && !existsSync(marker)) {
        reads += 1;
        const paths = [...new Set(log.calls.map((c) => c.path))].sort();
        if (log.run_state !== "running" || log.pid !== pid || paths.includes("/child")) {
          bad.push(`run_state=${log.run_state} pid=${log.pid} paths=${paths.join(",")}`);
        }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal((await exited).code, 0);
    assert.deepEqual(bad.slice(0, 3), [], `${bad.length} of ${reads} reads were not the parent's running record`);
    assert.ok(reads > 100, `${reads} reads`);
    const log = readOnlyRun(h);
    assert.equal(log.run_state, undefined);
    assert.equal(log.pid, pid);
    const paths = log.calls.map((c) => c.path).filter(Boolean);
    // VAN-709: the children's calls reach the final record, which `vantio run`
    // writes after the program ends. They never replace the parent's record.
    assert.deepEqual([...new Set(paths)].sort(), ["/child", "/parent-first", "/parent-more"]);
    assert.equal(paths.filter((p) => p === "/child").length, 3, "each child's call is in the final record once");
    assert.ok(paths.length > 20, "the parent's calls are in the final record");
    rmSync(h.home, { recursive: true, force: true });
  });

  test("a nested vantio run has its own trace id and its own record", async () => {
    const h = newHome();
    writeFileSync(join(work, "outer.mjs"), `
import http from "node:http";
import { spawn } from "node:child_process";
const [port, cli, inner] = process.argv.slice(2);
function call(path) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST" }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.end("{}");
  });
}
await call("/outer-first");
console.log("ready " + process.pid);
const calls = setInterval(() => call("/outer-more"), 50);
const code = await new Promise((resolve) => {
  spawn(process.execPath, [cli, "run", "node", inner, port], { stdio: ["ignore", "ignore", "inherit"] }).on("exit", resolve);
});
await new Promise((resolve) => setTimeout(resolve, 300));
clearInterval(calls);
process.exit(code === 4 ? 0 : 9);
`);
    writeFileSync(join(work, "inner.mjs"), `
import http from "node:http";
const port = process.argv[2];
function call(path) {
  return new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port, path, method: "POST" }, (res) => { res.resume(); res.on("end", resolve); });
    req.on("error", resolve);
    req.end("{}");
  });
}
for (let i = 0; i < 12; i += 1) { await call("/inner"); await new Promise((resolve) => setTimeout(resolve, 100)); }
process.exit(4);
`);
    const run = startRun(["node", join(work, "outer.mjs"), String(standInPort), CLI_PATH, join(work, "inner.mjs")], h);
    const outerPid = await run.childPid();
    let over = false;
    const exited = run.exitedWithin(90000).finally(() => { over = true; });
    exited.catch(() => { /* reported by the await below */ });
    // Which program pids and which calls each file ever held.
    const seen = new Map();
    while (!over) {
      for (const file of runFiles(h)) {
        try {
          const log = JSON.parse(readFileSync(join(h.runs, file), "utf8"));
          const entry = seen.get(file) || { pids: new Set(), kinds: new Set() };
          entry.pids.add(log.pid);
          for (const c of log.calls) if (c.path) entry.kinds.add(c.path.split("-")[0]);
          seen.set(file, entry);
        } catch { /* a file can go away between the list and the read */ }
      }
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.equal((await exited).code, 0, "the inner run ended with the inner program's exit code 4");
    const traces = [...run.stderr.matchAll(/run trace_id=(\S+)/g)].map((m) => m[1]);
    assert.equal(traces.length, 2, run.stderr);
    assert.notEqual(traces[0], traces[1], "the nested run did not reuse the outer trace id");
    assert.deepEqual(runFiles(h).sort(), traces.map((t) => `${t}.json`).sort());
    for (const [file, entry] of seen) {
      assert.equal(entry.pids.size, 1, `${file} held records of ${entry.pids.size} programs`);
      assert.equal(entry.kinds.size, 1, `${file} held calls of both runs: ${[...entry.kinds].join(",")}`);
    }
    const outer = JSON.parse(readFileSync(join(h.runs, `${traces[0]}.json`), "utf8"));
    const inner = JSON.parse(readFileSync(join(h.runs, `${traces[1]}.json`), "utf8"));
    assert.equal(outer.run_state, undefined);
    assert.equal(inner.run_state, undefined);
    assert.equal(outer.pid, outerPid);
    assert.notEqual(inner.pid, outerPid);
    assert.equal(outer.exit_code, 0);
    assert.equal(inner.exit_code, 4);
    assert.deepEqual([...new Set(outer.calls.map((c) => c.path).filter(Boolean))].sort(), ["/outer-first", "/outer-more"]);
    assert.deepEqual([...new Set(inner.calls.map((c) => c.path).filter(Boolean))], ["/inner"]);
    assert.equal(inner.calls.filter((c) => c.path === "/inner").length, 12);
    rmSync(h.home, { recursive: true, force: true });
  });

  test("negative: a VANTIO_TRACE_ID set by the caller is still used", async () => {
    const h = newHome();
    const run = startRun(["sh", "-c", "exit 0"], h, { VANTIO_TRACE_ID: "caller-chosen-id" });
    assert.equal((await run.exited).code, 0);
    assert.deepEqual(runFiles(h), ["caller-chosen-id.json"]);
    rmSync(h.home, { recursive: true, force: true });
  });
});

// VAN-732: ported from open-core (75dd2b26), where this suite was added.
// VAN-394 (owner decision, option A) with VAN-458: a call with no known host
// stays in `calls`, and the running record and the final record both leave it
// out of the call count, the host list and the byte totals.
describe("running and final records leave calls with no known host out of the counts", () => {
  // A stand-in curl on PATH. It makes no network call.
  function standInCurl() {
    const dir = tempDir("van394-458-bin-");
    writeFileSync(join(dir, "curl"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(dir, "curl"), 0o755);
    return dir;
  }

  function checkOptionA(log, what) {
    const known = log.calls.filter((c) => c.hostname);
    const noHost = log.calls.length - known.length;
    assert.equal(noHost, 1, `${what}: the no-host call is kept in calls`);
    assert.ok(known.length >= 1, `${what}: the known-host call is kept`);
    assert.equal(log.summary.total_calls, known.length, `${what}: total_calls`);
    assert.equal(log.summary.calls_without_host, 1, `${what}: calls_without_host`);
    assert.deepEqual(log.summary.hosts, ["127.0.0.1"], `${what}: hosts`);
    return log;
  }

  async function runningRecord(h) {
    return until(() => {
      const files = runFiles(h);
      if (!files.length) return null;
      try {
        const log = JSON.parse(readFileSync(join(h.runs, files[0]), "utf8"));
        return log.run_state === "running" && log.calls.length >= 2 ? log : null;
      } catch { return null; }
    }, "a running record with both calls");
  }

  async function check(run, h, pid, what) {
    const running = checkOptionA(await runningRecord(h), `${what} running record`);
    assert.equal(running.run_state, "running");
    // A reader sees the same counts while the program runs.
    const report = JSON.parse(runCli(["discover", "--json"], h).stdout);
    assert.equal(report.running_runs, 1);
    assert.equal(report.calls_without_host, 1);
    assert.deepEqual(report.hosts.map((row) => row.host), ["127.0.0.1"]);
    run.proc.kill("SIGTERM");
    const { code, signal } = await run.exited;
    assert.equal(signal, null);
    assert.equal(code, 0);
    await until(() => !alive(pid), "the program to be gone", 5000);
    const final = checkOptionA(readOnlyRun(h), `${what} final record`);
    assert.equal(final.run_state, undefined, "the final record is not marked running");
    assert.equal(final.update_interval_ms, undefined);
    return { running, final };
  }

  test("node: the running record and the final record count by the same rule", async () => {
    const h = newHome();
    const dir = tempDir("van394-458-agent-");
    writeFileSync(join(dir, "agent.cjs"), `
const http = require("node:http");
const { spawnSync } = require("node:child_process");
process.on("SIGTERM", () => process.exit(0));
spawnSync("curl", ["-K", "/dev/null", "-d", "abc"], { stdio: "ignore" });
const req = http.request({ host: "127.0.0.1", port: process.argv[2], path: "/v1/known", method: "POST" }, (res) => {
  res.resume();
  res.on("end", () => console.log("ready " + process.pid));
});
req.end("{}");
setInterval(() => {}, 1000);
`);
    const run = startRun(["node", join(dir, "agent.cjs"), String(standInPort)], h, { PATH: `${standInCurl()}:${process.env.PATH}` });
    const pid = await run.childPid();
    const { running, final } = await check(run, h, pid, "node");
    // The fields only the Node writer has follow the rule too.
    for (const log of [running, final]) {
      assert.deepEqual(Object.keys(log.summary.by_host), ["127.0.0.1"]);
      assert.equal(log.summary.by_host["127.0.0.1"].calls, log.summary.total_calls);
      assert.ok(!Object.keys(log.summary.by_host).includes("unknown"));
    }
    rmSync(h.home, { recursive: true, force: true });
  });

  test("python: the running record and the final record count by the same rule", { skip: !hasPython }, async () => {
    const h = newHome();
    const dir = tempDir("van394-458-agent-");
    writeFileSync(join(dir, "agent.py"), `
import os, signal, subprocess, sys, time, urllib.request
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
subprocess.run(["curl", "-K", "/dev/null", "-d", "abc"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:%s/v1/known" % sys.argv[1], data=b"{}"), timeout=5).read()
print("ready", os.getpid(), flush=True)
while True:
    time.sleep(0.05)
`);
    const run = startRun(["python3", join(dir, "agent.py"), String(standInPort)], h, {
      PYTHONPATH: SDK_PY,
      PATH: `${standInCurl()}:${process.env.PATH}`,
    });
    const pid = await run.childPid();
    const { running, final } = await check(run, h, pid, "python");
    for (const log of [running, final]) {
      assert.equal(log.summary.opticsStatus, "SUCCESS");
      assert.equal(log.calls.find((c) => !c.hostname).opticsStatus, "NOT_OBSERVED", "no success word for the no-host call");
    }
    rmSync(h.home, { recursive: true, force: true });
  });

  test("negative: a run with only known-host calls has no no-host count", async () => {
    const h = newHome();
    const dir = tempDir("van394-458-known-");
    writeFileSync(join(dir, "agent.cjs"), `
const http = require("node:http");
process.on("SIGTERM", () => process.exit(0));
const req = http.request({ host: "127.0.0.1", port: process.argv[2], path: "/v1/known", method: "POST" }, (res) => {
  res.resume();
  res.on("end", () => console.log("ready " + process.pid));
});
req.end("{}");
setInterval(() => {}, 1000);
`);
    const run = startRun(["node", join(dir, "agent.cjs"), String(standInPort)], h);
    const pid = await run.childPid();
    const running = await until(() => {
      const files = runFiles(h);
      if (!files.length) return null;
      try {
        const log = JSON.parse(readFileSync(join(h.runs, files[0]), "utf8"));
        return log.run_state === "running" && log.calls.length >= 1 ? log : null;
      } catch { return null; }
    }, "a running record with the known-host call");
    assert.equal(running.summary.calls_without_host, 0);
    assert.equal(running.summary.total_calls, running.calls.length);
    run.proc.kill("SIGTERM");
    assert.equal((await run.exited).code, 0);
    await until(() => !alive(pid), "the program to be gone", 5000);
    const final = readOnlyRun(h);
    assert.equal(final.summary.calls_without_host, 0);
    assert.equal(final.summary.total_calls, final.calls.length);
    rmSync(h.home, { recursive: true, force: true });
  });
});
