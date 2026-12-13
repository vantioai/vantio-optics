// VAN-611 follow-up: the hook records `final_flush: true` in the final record
// it finished writing at exit. A program ended by SIGTERM after that write may
// read complete, with the signal shown. SIGKILL never reads complete, and a
// record without final_flush keeps the VAN-611 rule (unknown).
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const ORIGIN = require("../bin/optics-origin.cjs");

const REAL = { origin: "real", scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: true }, truncated: false };

function record(fields) {
  return Object.assign({
    vantio_run_log: "1",
    trace_id: "0x611f",
    program: "agent",
    started_at: "2026-12-09T00:00:00.000Z",
    generated_at: "2026-12-09T00:00:01.000Z",
    calls: [{ hostname: "llm.example.test", status: 200, bytes: 1, action: "OBSERVED" }],
    summary: { total_calls: 1, total_bytes: 1, calls_without_host: 0, hosts: ["llm.example.test"] },
  }, REAL, fields);
}

describe("final_flush and the completeness rule", () => {
  const at = (fields) => ORIGIN.reportCompleteness(record(fields));

  test("SIGTERM after a recorded final write reads complete, with the signal shown", () => {
    const c = at({ exit_code: null, exit_signal: "SIGTERM", final_flush: true });
    assert.equal(c.state, "complete");
    assert.equal(c.signal, "SIGTERM");
    const info = ORIGIN.describeRecord(record({ exit_code: null, exit_signal: "SIGTERM", final_flush: true }));
    const rows = Object.fromEntries(ORIGIN.describeLines(info));
    assert.match(rows.Completeness, /^complete .*final write before SIGTERM/);
    assert.equal(rows["Program exit"], "ended by SIGTERM");
  });

  test("negative: SIGKILL never reads complete, even with final_flush", () => {
    const c = at({ exit_code: null, exit_signal: "SIGKILL", final_flush: true });
    assert.equal(c.state, "unknown");
    assert.match(c.reason, /SIGKILL/);
  });

  test("negative: without final_flush, or with it not true, a signal stays unknown", () => {
    for (const flush of [undefined, false, "true", 1]) {
      const c = at({ exit_code: null, exit_signal: "SIGTERM", final_flush: flush });
      assert.equal(c.state, "unknown", String(flush));
    }
  });

  test("negative: final_flush does not hide a running record or left-out calls", () => {
    assert.equal(at({ final_flush: true, run_state: "running", update_interval_ms: 60000, generated_at: new Date().toISOString() }).state, "unknown");
    assert.equal(at({ exit_signal: "SIGTERM", final_flush: true, truncated: true }).state, "partial");
    assert.equal(at({ exit_signal: "SIGTERM", final_flush: true, origin: undefined }).state, "unknown");
  });
});

// The program makes no call. After the hook's exit handler wrote the final
// record, the program's own exit handler ends it with a signal.
const AGENT = `
const mode = process.argv[2];
if (mode === "term-mid-run") process.kill(process.pid, "SIGTERM");
process.on("exit", () => {
  if (mode === "term-at-exit") process.kill(process.pid, "SIGTERM");
  if (mode === "kill-at-exit") process.kill(process.pid, "SIGKILL");
});
setTimeout(() => {}, 50);
`;

function runAgent(mode) {
  const home = mkdtempSync(join(tmpdir(), "van611-flush-"));
  mkdirSync(join(home, ".vantio"), { recursive: true });
  const agent = join(home, "agent.cjs");
  writeFileSync(agent, AGENT);
  const trace = `van611flush${mode.replace(/-/g, "")}`;
  const env = { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1", VANTIO_TRACE_ID: trace };
  const run = spawnSync(process.execPath, [CLI_PATH, "run", "--json", "node", agent, mode], { env, encoding: "utf8", timeout: 60000 });
  const record = JSON.parse(readFileSync(join(home, ".vantio", "runs", `${trace}.json`), "utf8"));
  const prove = spawnSync(process.execPath, [CLI_PATH, "prove", `--run=${trace}`, "--json"], { env, encoding: "utf8", timeout: 60000 });
  rmSync(home, { recursive: true, force: true });
  return { run, record, prove };
}

function lastJson(text) {
  const lines = text.trim().split("\n");
  return JSON.parse(lines.slice(lines.findIndex((l) => l.startsWith("{"))).join("\n"));
}

describe("vantio run with a program ended by a signal", { skip: process.platform === "win32" && "POSIX signals" }, () => {
  test("SIGTERM after the hook's final write: final_flush is recorded and the run reads complete", { timeout: 90000 }, () => {
    const { run, record, prove } = runAgent("term-at-exit");
    assert.equal(record.exit_signal, "SIGTERM", run.stderr);
    assert.equal(record.final_flush, true);
    assert.equal(record.run_state, undefined);
    const body = lastJson(run.stdout);
    assert.equal(body.completeness, "complete", run.stdout);
    assert.equal(body.exit_signal ?? record.exit_signal, "SIGTERM");
    assert.equal(prove.status, 0, prove.stderr);
    const report = JSON.parse(prove.stdout);
    assert.equal(report.completeness.state, "complete", prove.stdout);
    assert.equal(report.completeness.signal, "SIGTERM");
    assert.equal(report.exit_signal, "SIGTERM");
  });

  test("negative: SIGTERM before the hook's final write leaves no final_flush and reads unknown", { timeout: 90000 }, () => {
    const { run, record } = runAgent("term-mid-run");
    assert.equal(record.exit_signal, "SIGTERM", run.stderr);
    assert.notEqual(record.final_flush, true);
    assert.equal(lastJson(run.stdout).completeness, "unknown", run.stdout);
  });

  test("negative: SIGKILL after the hook's final write still reads unknown", { timeout: 90000 }, () => {
    const { run, record } = runAgent("kill-at-exit");
    assert.equal(record.exit_signal, "SIGKILL", run.stderr);
    assert.equal(record.final_flush, true);
    assert.equal(lastJson(run.stdout).completeness, "unknown", run.stdout);
  });

  test("negative: a program that exits on its own has final_flush and no signal", { timeout: 90000 }, () => {
    const { record } = runAgent("plain");
    assert.equal(record.final_flush, true);
    assert.equal(record.exit_signal, null);
    assert.equal(record.exit_code, 0);
  });
});
