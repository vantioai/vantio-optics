// VAN-611: coverage lists each process once per run. A `vantio run` record
// names the program (agent.mjs) and its process list names the binary (node)
// for the same pid; that is one process, shown with the name its calls use.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "vantio.js");

function write(runs, trace, pid) {
  const now = new Date().toISOString();
  writeFileSync(join(runs, `${trace}.json`), JSON.stringify({
    vantio_run_log: "1",
    trace_id: trace,
    origin: "real",
    scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: true },
    truncated: false,
    program: "agent.mjs",
    system_hostname: hostname(),
    pid,
    ppid: 1,
    started_at: now,
    generated_at: now,
    socket_observation: "read_only_proc",
    processes: [
      { pid, ppid: 1, program: "node" },
      { pid: pid + 1, ppid: pid, program: "curl" },
    ],
    calls: [{ hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/x", status: 200, bytes: 5, ts: now, action: "OBSERVED", pid }],
    summary: { total_calls: 1, total_bytes: 5, calls_without_host: 0, hosts: ["api.openai.com"] },
  }));
}

test("coverage lists a run's pid once, named as its calls name it; a child pid and the same pid in another run stay", () => {
  const home = mkdtempSync(join(tmpdir(), "van611-cov-"));
  try {
    const runs = join(home, ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    write(runs, "0x611a", 4242);
    write(runs, "0x611b", 4242);
    const r = spawnSync(process.execPath, [CLI_PATH, "coverage", "--json"], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" },
      encoding: "utf8",
    });
    assert.equal(r.status, 0, r.stderr);
    const rows = JSON.parse(r.stdout).systems.flatMap((s) => s.processes).filter((p) => p.trace_id === "0x611a");
    assert.deepEqual(rows.filter((p) => p.pid === 4242).map((p) => p.program), ["agent.mjs"]);
    // Negative: the child process is its own row.
    assert.deepEqual(rows.filter((p) => p.pid === 4243).map((p) => p.program), ["curl"]);
    // Negative: the same pid in another run is another process.
    const other = JSON.parse(r.stdout).systems.flatMap((s) => s.processes).filter((p) => p.trace_id === "0x611b" && p.pid === 4242);
    assert.equal(other.length, 1);
    const text = spawnSync(process.execPath, [CLI_PATH, "coverage"], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" },
      encoding: "utf8",
    }).stdout;
    assert.equal(text.split("\n").filter((line) => /\bpid 4242\b/.test(line) && /node/.test(line)).length, 0, text);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
