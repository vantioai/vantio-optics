// VAN-584: CPU that `vantio run node` adds per recorded call.
//
// The full product test ran 8 wrapped processes on 2 vCPUs and found them
// 3.2-3.5x slower than without Optics. The cost was CPU, not the seen lock:
// each `vantio run` read every process's stat and cmdline and both TCP tables
// every 20 ms. This test measures CPU time, not wall time, so it does not
// depend on how many cores the host has or how busy it is.
//
// The child makes paced, recorded calls to a local server and reports its own
// CPU (process.cpuUsage) and its parent's (the wrapper, from /proc) around the
// call loop. The same child without `vantio run` is the baseline. Added CPU
// per call = (child CPU with Optics - child CPU without + wrapper CPU) / calls.
// Linux only (the wrapper's CPU is read from /proc). VANTIO_SKIP_BENCH=1 skips it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const VANTIO = join(__dirname, "..", "bin", "vantio.js");

const CALLS = 300;
const PACE_MS = 5;
// Budgets (proposed VAN-584 budget: added CPU <= 1 ms per recorded call, idle
// wrapper <= 5% of a CPU). Measured on a 2 vCPU host with about 100
// processes: the old sampler gave 1.47 ms per call with the wrapper at 16-18%
// of a CPU; this head gives well under 1 ms with the wrapper under 2%.
const ADDED_CPU_MS_PER_CALL = 1.0;
const WRAPPER_CPU_SHARE = 0.05;

const CHILD = `
const http = require("node:http");
const { readFileSync } = require("node:fs");
const N = Number(process.env.BENCH_CALLS), PACE = Number(process.env.BENCH_PACE_MS);
const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const body = '{"model":"x","messages":[]}';
const tick = Number(process.env.BENCH_CLK_TCK || 100);
function parentCpuMs() {
  if (process.env.BENCH_WRAPPED !== "1") return 0;
  const stat = readFileSync("/proc/" + process.ppid + "/stat", "utf8");
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return (Number(rest[11]) + Number(rest[12])) * 1000 / tick;
}
function call() {
  return new Promise((res, rej) => {
    const r = http.request({ host: "127.0.0.1", port: Number(process.env.BENCH_PORT), path: "/v1/chat/completions",
      method: "POST", agent, headers: { "content-type": "application/json", "content-length": body.length } },
      (s) => { s.resume(); s.on("end", res); });
    r.on("error", rej);
    r.end(body);
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
(async () => {
  for (let i = 0; i < 20; i++) await call();
  const c0 = process.cpuUsage(), p0 = parentCpuMs(), t0 = Date.now();
  for (let i = 0; i < N; i++) { await call(); await sleep(PACE); }
  const c1 = process.cpuUsage(c0), p1 = parentCpuMs(), wall = Date.now() - t0;
  agent.destroy();
  console.log(JSON.stringify({ child_ms: (c1.user + c1.system) / 1000, wrapper_ms: p1 - p0, wall_ms: wall }));
})();
`;

function runChild(args, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 120000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(killer);
      const line = stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop();
      if (code !== 0 || !line) reject(new Error(`bench child rc=${code}\n${stderr.slice(-2000)}`));
      else resolve(JSON.parse(line));
    });
  });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

test("vantio run node adds a bounded CPU time per recorded call", {
  skip: process.env.VANTIO_SKIP_BENCH === "1"
    ? "VANTIO_SKIP_BENCH=1"
    : (process.platform !== "linux" || !existsSync("/proc/self/stat") ? "needs Linux /proc" : false),
  timeout: 300000,
}, async () => {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": 2 });
      res.end("{}");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const home = mkdtempSync(join(tmpdir(), "vantio-cpu-bench-"));
  try {
    const env = {
      PATH: process.env.PATH,
      HOME: home,
      VANTIO_HOME: join(home, ".vantio"),
      // Recorded calls: the path whose cost this test pins.
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      VANTIO_TELEMETRY_DISABLED: "1",
      BENCH_PORT: String(server.address().port),
      BENCH_CALLS: String(CALLS),
      BENCH_PACE_MS: String(PACE_MS),
    };
    const rounds = [];
    for (let round = 0; round < 3; round++) {
      const base = await runChild(["-e", CHILD], env);
      const wrapped = await runChild([VANTIO, "run", process.execPath, "-e", CHILD], { ...env, BENCH_WRAPPED: "1" });
      rounds.push({
        added: (wrapped.child_ms - base.child_ms + wrapped.wrapper_ms) / CALLS,
        share: wrapped.wrapper_ms / wrapped.wall_ms,
        base,
        wrapped,
      });
    }
    const added = median(rounds.map((r) => r.added));
    const share = median(rounds.map((r) => r.share));
    const detail = JSON.stringify(rounds.map((r) => ({
      added_ms_per_call: Number(r.added.toFixed(3)),
      wrapper_share: Number(r.share.toFixed(3)),
      base_child_ms: r.base.child_ms,
      child_ms: r.wrapped.child_ms,
      wrapper_ms: r.wrapped.wrapper_ms,
      wall_ms: r.wrapped.wall_ms,
    })));
    process.stderr.write(`# van584 cpu bench: ${detail}\n`);
    assert.ok(added <= ADDED_CPU_MS_PER_CALL,
      `added CPU per recorded call ${added.toFixed(3)} ms > ${ADDED_CPU_MS_PER_CALL} ms: ${detail}`);
    assert.ok(share <= WRAPPER_CPU_SHARE,
      `wrapper CPU ${(share * 100).toFixed(1)}% of the run > ${WRAPPER_CPU_SHARE * 100}%: ${detail}`);
  } finally {
    server.close();
    rmSync(home, { recursive: true, force: true });
  }
});

const IDLE_CHILD = `
const { readFileSync } = require("node:fs");
const tick = Number(process.env.BENCH_CLK_TCK || 100);
function parentCpuMs() {
  const stat = readFileSync("/proc/" + process.ppid + "/stat", "utf8");
  const rest = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
  return (Number(rest[11]) + Number(rest[12])) * 1000 / tick;
}
setTimeout(() => {
  const p0 = parentCpuMs(), t0 = Date.now();
  setTimeout(() => console.log(JSON.stringify({ wrapper_ms: parentCpuMs() - p0, wall_ms: Date.now() - t0 })), 3000);
}, 500);
`;

test("an idle vantio run node keeps the wrapper under 5% of a CPU", {
  skip: process.env.VANTIO_SKIP_BENCH === "1"
    ? "VANTIO_SKIP_BENCH=1"
    : (process.platform !== "linux" || !existsSync("/proc/self/stat") ? "needs Linux /proc" : false),
  timeout: 120000,
}, async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-idle-bench-"));
  try {
    const env = { PATH: process.env.PATH, HOME: home, VANTIO_HOME: join(home, ".vantio"), VANTIO_TELEMETRY_DISABLED: "1" };
    const rounds = [];
    for (let round = 0; round < 3; round++) {
      rounds.push(await runChild([VANTIO, "run", process.execPath, "-e", IDLE_CHILD], env));
    }
    const share = median(rounds.map((r) => r.wrapper_ms / r.wall_ms));
    assert.ok(share <= WRAPPER_CPU_SHARE,
      `idle wrapper ${(share * 100).toFixed(1)}% of a CPU > ${WRAPPER_CPU_SHARE * 100}%: ${JSON.stringify(rounds)}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
