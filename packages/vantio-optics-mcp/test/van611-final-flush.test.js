// VAN-611 follow-up: the MCP copy of the completeness rule reads a run ended
// by SIGTERM after the hook's recorded final write (final_flush) as complete,
// as the CLI does. SIGKILL and a record without final_flush stay unknown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reportCompleteness, describeRecord, proveMarkdown } from "../src/runs.js";

const REAL = {
  vantio_run_log: "1",
  trace_id: "0x611m",
  origin: "real",
  scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: false },
  truncated: false,
  calls: [],
  summary: { total_calls: 0, total_bytes: 0, hosts: [] },
};

test("SIGTERM after a recorded final write reads complete, with the signal", () => {
  const c = reportCompleteness({ ...REAL, exit_signal: "SIGTERM", final_flush: true });
  assert.equal(c.state, "complete");
  assert.equal(c.signal, "SIGTERM");
  assert.equal(describeRecord({ ...REAL, exit_signal: "SIGTERM", final_flush: true }).exit.signal, "SIGTERM");
  const md = proveMarkdown({ ...REAL, exit_signal: "SIGTERM", final_flush: true });
  assert.match(md, /complete \(the writer says no recorded call was left out; the hook finished its final write before SIGTERM\)/);
  assert.match(md, /ended by SIGTERM/);
});

test("negative: SIGKILL, or no final_flush, stays unknown", () => {
  assert.equal(reportCompleteness({ ...REAL, exit_signal: "SIGKILL", final_flush: true }).state, "unknown");
  assert.equal(reportCompleteness({ ...REAL, exit_signal: "SIGTERM" }).state, "unknown");
  assert.equal(reportCompleteness({ ...REAL, exit_signal: "SIGTERM", final_flush: "yes" }).state, "unknown");
});
