// VAN-709: a call made only in a child process or worker thread reaches the
// run record, or the record reads partial with the reason. It never reads
// complete without that call. A run where the parent makes every call stays
// complete.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const SDK_PY = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const ORIGIN = require("../bin/optics-origin.cjs");
const hasPython = spawnSync("python3", ["-c", "import sys; sys.exit(0 if sys.version_info >= (3, 9) else 1)"]).status === 0;
const POSIX = process.platform !== "win32";

const CHILD_JS = `
const http = require("node:http");
const q = http.request({ host: "127.0.0.1", port: Number(process.env.STUB_PORT), method: "POST", path: "/v1/child" }, (r) => { r.resume(); });
q.on("error", () => {});
q.end("{}");
`;

const PARENT_JS = `
const cp = require("node:child_process");
const { Worker } = require("node:worker_threads");
const path = require("node:path");
const child = path.join(__dirname, "child.cjs");
const mode = process.argv[2];
if (mode === "spawn") cp.spawn(process.execPath, [child], { stdio: "ignore" });
if (mode === "exec") cp.exec(JSON.stringify(process.execPath) + " " + JSON.stringify(child), () => {});
if (mode === "fork") cp.fork(child, [], { stdio: "ignore" });
if (mode === "worker") new Worker(child);
if (mode === "parent") require(child);
if (mode === "native") cp.spawn("sleep", ["1.2"], { stdio: "ignore" });
if (mode === "pure") setTimeout(() => {}, 1200);
if (mode === "linger") {
  // The child makes its call, then outlives the program.
  const c = cp.spawn(process.execPath, ["-e", "require(" + JSON.stringify(child) + "); setTimeout(() => {}, 4000);"], { stdio: "ignore", detached: true });
  c.unref();
  setTimeout(() => {}, 1500);
}
`;

const CHILD_PY = `
import os, urllib.request
def call():
    urllib.request.urlopen(urllib.request.Request("http://127.0.0.1:%s/v1/pychild" % os.environ["STUB_PORT"], data=b"{}"), timeout=5).read()
if __name__ == "__main__":
    call()
`;

const PARENT_PY = `
import os, sys, subprocess, multiprocessing, signal, time
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import child
def linger():
    child.call()
    time.sleep(30)
if __name__ == "__main__":
    mode = sys.argv[1]
    here = os.path.dirname(os.path.abspath(__file__))
    if mode == "subprocess":
        subprocess.run([sys.executable, os.path.join(here, "child.py")], check=True)
    elif mode in ("fork", "spawn", "forkserver"):
        p = multiprocessing.get_context(mode).Process(target=child.call)
        p.start()
        p.join()
    elif mode == "killed":
        p = multiprocessing.get_context("fork").Process(target=linger)
        p.start()
        time.sleep(1.5)
        os.kill(p.pid, signal.SIGKILL)
        p.join()
    elif mode == "parent":
        child.call()
    elif mode == "pure":
        time.sleep(1.2)
`;

let server;
let port;
let work;

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json", "content-length": "2" }); res.end("{}"); });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  work = mkdtempSync(join(tmpdir(), "van709-work-"));
  writeFileSync(join(work, "child.cjs"), CHILD_JS);
  writeFileSync(join(work, "parent.cjs"), PARENT_JS);
  writeFileSync(join(work, "child.py"), CHILD_PY);
  writeFileSync(join(work, "parent.py"), PARENT_PY);
});

after(async () => {
  await new Promise((r) => server.close(r));
  rmSync(work, { recursive: true, force: true });
});

// The stub server runs in this process, so the run is spawned asynchronously.
function runAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function runCase(trace, program, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "van709-home-"));
  mkdirSync(join(home, ".vantio"), { recursive: true });
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    VANTIO_TELEMETRY_DISABLED: "1",
    VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
    VANTIO_TRACE_ID: trace,
    STUB_PORT: String(port),
    ...extraEnv,
  };
  const run = await runAsync([CLI_PATH, "run", ...program], env);
  const prove = await runAsync([CLI_PATH, "prove", `--run=${trace}`, "--json"], env);
  const leftovers = readdirSync(join(home, ".vantio", "runs")).filter((n) => n.includes(".child-"));
  rmSync(home, { recursive: true, force: true });
  assert.equal(prove.status, 0, `${prove.stderr}\n${run.stderr}`);
  const report = JSON.parse(prove.stdout);
  return { report, paths: report.calls.map((c) => c.path), leftovers, run, record: report };
}

describe("VAN-709 Node: calls from child processes and worker threads", { skip: !POSIX && "POSIX" }, () => {
  for (const mode of ["spawn", "exec", "fork", "worker"]) {
    test(`a call made only in a ${mode} child is in the record, and the run reads complete`, { timeout: 90000 }, async () => {
      const { report, paths, leftovers } = await runCase(`van709${mode}`, ["node", join(work, "parent.cjs"), mode]);
      assert.deepEqual(paths, ["/v1/child"], JSON.stringify(report.calls));
      assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
      assert.equal(report.summary.total_calls, 1);
      assert.deepEqual(leftovers, [], "merged parts are removed");
    });
  }

  test("a child still running when the record is written makes the run partial, with the reason", { timeout: 90000 }, async () => {
    const { report } = await runCase("van709linger", ["node", join(work, "parent.cjs"), "linger"]);
    assert.equal(report.completeness.state, "partial", JSON.stringify(report.completeness));
    assert.match(report.completeness.reason, /1 child process of the run had not finished/);
  });

  test("negative: a run where the parent makes every call stays complete", { timeout: 90000 }, async () => {
    const { report, paths } = await runCase("van709nodeparent", ["node", join(work, "parent.cjs"), "parent"]);
    assert.deepEqual(paths, ["/v1/child"]);
    assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
  });
});

describe("VAN-709 Python: calls from subprocess and multiprocessing children", { skip: (!POSIX || !hasPython) && "needs python3 on POSIX" }, () => {
  const py = (mode) => ["python3", join(work, "parent.py"), mode];
  for (const mode of ["subprocess", "fork", "spawn", "forkserver"]) {
    test(`a call made only in a ${mode} child is in the record, and the run reads complete`, { timeout: 90000 }, async () => {
      const { report, paths, leftovers } = await runCase(`van709py${mode}`, py(mode), { PYTHONPATH: SDK_PY });
      assert.deepEqual(paths, ["/v1/pychild"], JSON.stringify(report.calls));
      assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
      assert.deepEqual(leftovers, []);
    });
  }

  test("a multiprocessing child killed after its call makes the run partial", { timeout: 90000 }, async () => {
    const { report, paths } = await runCase("van709pykilled", py("killed"), { PYTHONPATH: SDK_PY });
    assert.deepEqual(paths, ["/v1/pychild"], "the call it wrote before it was killed is kept");
    assert.equal(report.completeness.state, "partial", JSON.stringify(report.completeness));
    assert.match(report.completeness.reason, /child process/);
  });

  test("negative: a run where the parent makes every call stays complete", { timeout: 90000 }, async () => {
    const { report, paths } = await runCase("van709pyparent", py("parent"), { PYTHONPATH: SDK_PY });
    assert.deepEqual(paths, ["/v1/pychild"]);
    assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
  });
});

describe("VAN-709 completeness rule", () => {
  const base = { origin: "real", scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: false }, truncated: false, calls: [], summary: {} };

  test("an unfinished child makes the record partial with a reason", () => {
    const c = ORIGIN.reportCompleteness(Object.assign({}, base, { child_processes_unfinished: 2 }));
    assert.equal(c.state, "partial");
    assert.match(c.reason, /2 child processes/);
    assert.match(ORIGIN.describeLines(ORIGIN.describeRecord(Object.assign({}, base, { child_processes_unfinished: 2 }))).find(([k]) => k === "Completeness")[1], /^partial \(2 child processes/);
  });

  test("negative: zero or a missing count leaves the record complete", () => {
    assert.equal(ORIGIN.reportCompleteness(Object.assign({}, base, { child_processes_unfinished: 0 })).state, "complete");
    assert.equal(ORIGIN.reportCompleteness(base).state, "complete");
  });
});

describe("VAN-709 /proc sample interval", { skip: process.platform !== "linux" && "/proc sampling is Linux only" }, () => {
  const node = (mode) => ["node", join(work, "parent.cjs"), mode];

  test("250 ms with a native child reads partial: sampling interval 250ms", { timeout: 90000 }, async () => {
    const { report } = await runCase("van709s250native", node("native"), { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250" });
    assert.equal(report.completeness.state, "partial", JSON.stringify(report.completeness));
    assert.equal(report.completeness.reason, "sampling interval 250ms");
  });

  test("250 ms with Python whose SDK did not load reads partial: sampling interval 250ms", { skip: !hasPython && "python3", timeout: 90000 }, async () => {
    const { report } = await runCase("van709s250nosdk", ["python3", join(work, "parent.py"), "pure"], { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250", PYTHONPATH: "" });
    assert.equal(report.completeness.state, "partial", JSON.stringify(report.completeness));
    assert.equal(report.completeness.reason, "sampling interval 250ms");
  });

  // VAN-584: a Node program's default is 250 ms, so 20 ms is set here.
  test("negative: 20 ms with a native child stays complete", { timeout: 90000 }, async () => {
    const { report } = await runCase("van709s20native", node("native"), { VANTIO_PROC_SAMPLE_INTERVAL_MS: "20" });
    assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
  });

  test("negative: 250 ms with a pure Node run and no native child stays complete", { timeout: 90000 }, async () => {
    const { report } = await runCase("van709s250pure", node("pure"), { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250" });
    assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
  });

  test("negative: 250 ms with Python and the SDK loaded, no native child, stays complete", { skip: !hasPython && "python3", timeout: 90000 }, async () => {
    const { report } = await runCase("van709s250py", ["python3", join(work, "parent.py"), "pure"], { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250", PYTHONPATH: SDK_PY });
    assert.equal(report.completeness.state, "complete", JSON.stringify(report.completeness));
  });
});

describe("VAN-709 sampler_interval_ms in the record", { skip: process.platform !== "linux" && "/proc sampling is Linux only" }, () => {
  const FEATURES = require("../bin/optics-features.cjs");

  test("the interval is read from VANTIO_PROC_SAMPLE_INTERVAL_MS, default 20", () => {
    assert.equal(FEATURES.procSampleIntervalMs(""), 20);
    assert.equal(FEATURES.procSampleIntervalMs("250"), 250);
    assert.equal(FEATURES.procSampleIntervalMs("abc"), 20);
  });

  test("samplingGap: native child or an unconfirmed hook above 20 ms; nothing at 20 ms", () => {
    const log = { scope: { runtimes: ["node"] } };
    const procs = [{ pid: 1, program: "node" }, { pid: 2, program: "sleep" }];
    assert.equal(FEATURES.samplingGap(log, { samplerIntervalMs: 250, runtime: "node", pid: 1, processes: procs }), "native_child");
    assert.equal(FEATURES.samplingGap({ scope: { runtimes: [] } }, { samplerIntervalMs: 250, runtime: "python", pid: 1, processes: [] }), "hook_not_confirmed");
    assert.equal(FEATURES.samplingGap(log, { samplerIntervalMs: 20, runtime: "node", pid: 1, processes: procs }), null);
    assert.equal(FEATURES.samplingGap(log, { samplerIntervalMs: 250, runtime: "node", pid: 1, processes: [procs[0], { pid: 3, program: "node" }] }), null);
  });

  test("completeness reads sampling_gap with the interval as the reason", () => {
    const base = { origin: "real", scope: { runtimes: ["node"], hooks: [], proc_sampling: true }, truncated: false, calls: [], summary: {} };
    const c = ORIGIN.reportCompleteness(Object.assign({}, base, { sampler_interval_ms: 250, sampling_gap: "native_child" }));
    assert.deepEqual([c.state, c.reason], ["partial", "sampling interval 250ms"]);
    assert.equal(ORIGIN.reportCompleteness(Object.assign({}, base, { sampler_interval_ms: 20, sampling_gap: null })).state, "complete");
  });
});
