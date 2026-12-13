// VAN-709: the MCP copy of the completeness rule reads a record with an
// unfinished child process as partial, with the reason, as the CLI does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { reportCompleteness, proveMarkdown } from "../src/runs.js";

const REAL = {
  vantio_run_log: "1",
  trace_id: "0x709",
  origin: "real",
  scope: { runtimes: ["python"], hooks: ["urllib"], proc_sampling: false },
  truncated: false,
  calls: [],
  summary: { total_calls: 0, total_bytes: 0, hosts: [] },
};

test("an unfinished child process makes the record partial with a reason", () => {
  const c = reportCompleteness({ ...REAL, child_processes_unfinished: 1 });
  assert.equal(c.state, "partial");
  assert.match(c.reason, /1 child process of the run had not finished/);
  assert.match(proveMarkdown({ ...REAL, child_processes_unfinished: 1 }), /partial \(1 child process/);
});

test("negative: no unfinished child leaves the record complete", () => {
  assert.equal(reportCompleteness({ ...REAL, child_processes_unfinished: 0 }).state, "complete");
  assert.equal(reportCompleteness(REAL).state, "complete");
});
