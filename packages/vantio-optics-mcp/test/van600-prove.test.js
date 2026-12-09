// VAN-600: optics_prove says what the record is, and a record of unknown
// origin is never read as real traffic.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRunLogs, proveMarkdown, runOrigin, ZERO_CALLS_TEXT } from "../src/runs.js";

const CALL = { hostname: "api.openai.com", action: "OBSERVED", bytes: 10, ts: "2026-12-09T00:00:00.000Z" };
const base = (fields) => Object.assign({
  vantio_run_log: "1",
  trace_id: "0x600mcp",
  generated_at: "2026-12-09T00:00:01.000Z",
  calls: [CALL],
  summary: { total_calls: 1, total_bytes: 10, hosts: ["api.openai.com"] },
}, fields);

test("optics_prove Markdown is titled and states origin, scope, completeness and unsigned", () => {
  const md = proveMarkdown(base({
    origin: "real",
    scope: { runtimes: ["python"], hooks: ["urllib"], proc_sampling: false },
    truncated: false,
  }));
  assert.match(md, /^# Optics observation report$/m);
  assert.match(md, /\| Origin \| real /);
  assert.match(md, /\| Runtimes attached \| python \|/);
  assert.match(md, /\| \/proc sampling was the only source \| no \|/);
  assert.match(md, /\| Completeness \| complete /);
  assert.match(md, /\| Signature \| unsigned \|/);
  assert.doesNotMatch(md, /Run Proof|auditor-ready/);
});

test("negative: a record with no origin, scope or completeness marker reads unknown, not real", () => {
  const md = proveMarkdown(base({}));
  assert.match(md, /\| Origin \| unknown /);
  assert.doesNotMatch(md, /\| Origin \| real/);
  assert.match(md, /\| Runtimes attached \| unknown \|/);
  assert.match(md, /\| Completeness \| unknown /);
  assert.equal(runOrigin(base({ origin: "prod" })), "unknown");
});

test("partial: truncated or dropped calls are named", () => {
  const md = proveMarkdown(base({ origin: "real", truncated: true, calls_dropped: 7 }));
  assert.match(md, /\| Completeness \| partial \(truncated: yes, dropped: 7, deferred: 0\) \|/);
});

test("zero calls say no supported calls were recorded; a missing error count is unknown, not 0", () => {
  const md = proveMarkdown(base({ calls: [], summary: { total_calls: 0, total_bytes: 0, hosts: [] } }));
  assert.ok(md.includes(ZERO_CALLS_TEXT));
  assert.match(md, /Errors \/ non-OK: \*\*unknown\*\*/);
  // Negative: a recorded error count is shown as is.
  assert.match(proveMarkdown(base({ summary: { total_calls: 1, errors: 0, hosts: [] } })), /Errors \/ non-OK: \*\*0\*\*/);
});

test("optics_list_runs entries carry origin", () => {
  const root = mkdtempSync(join(tmpdir(), "van600-mcp-"));
  const dir = join(root, "runs");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.json"), JSON.stringify(base({ trace_id: "a", origin: "demo" })));
  writeFileSync(join(dir, "b.json"), JSON.stringify(base({ trace_id: "b" })));
  const byId = Object.fromEntries(listRunLogs(dir).map((e) => [e.trace_id, e.origin]));
  assert.deepEqual(byId, { a: "demo", b: "unknown" });
});

test("optics_prove makes no present-tense enforcement claim; Phantom Engine is Roadmap", () => {
  const md = proveMarkdown(base({ origin: "real", truncated: false }));
  assert.match(md, /Phantom Engine is in development \(Roadmap\)\./);
  assert.doesNotMatch(md, /Enforce|enforces|blocks|protects|\$799/);
});
