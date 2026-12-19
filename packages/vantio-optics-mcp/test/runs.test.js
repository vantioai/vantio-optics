import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRunLogs, loadRun, proveMarkdown, discoverLocal, UPGRADE_PATH } from "../src/runs.js";
import { classifyRunRecord } from "../src/run-record.js";

test("list/load/prove/discover from fixture runs dir", () => {
  const root = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-"));
  const dir = join(root, "runs");
  mkdirSync(dir, { recursive: true });

  const log = {
    vantio_run_log: "1",
    trace_id: "0xabcoptics01",
    pid: 42,
    machine: "test",
    started_at: "2026-07-17T00:00:00.000Z",
    generated_at: "2026-07-17T00:00:01.000Z",
    duration_ms: 1000,
    cli_version: "0.3.0",
    calls: [
      { hostname: "api.openai.com", action: "OBSERVED", bytes: 1200, ts: "2026-07-17T00:00:00.500Z" },
      { hostname: "api.anthropic.com", action: "OBSERVED", bytes: 800, ts: "2026-07-17T00:00:00.800Z" },
    ],
    summary: {
      total_calls: 2,
      total_bytes: 2000,
      hosts: ["api.openai.com", "api.anthropic.com"],
      redacted: 0,
      blocked: 0,
    },
  };
  writeFileSync(join(dir, "0xabcoptics01.json"), JSON.stringify(log, null, 2));

  const listed = listRunLogs(dir);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].trace_id, "0xabcoptics01");

  const loaded = loadRun("0xabc", dir);
  assert.ok(loaded.log);
  assert.equal(loaded.log.trace_id, "0xabcoptics01");

  const md = proveMarkdown(loaded.log);
  assert.match(md, /Vantio Optics/);
  assert.match(md, /api\.openai\.com/);
  assert.match(md, /metadata only|No prompts or completions/i);
  assert.match(md, /Developer egress data log|Traffic metadata only/i);
  assert.doesNotMatch(md, /"role"\s*:\s*"user"|completion_tokens/);

  const hosts = discoverLocal(30 * 24 * 60 * 60 * 1000, dir);
  assert.equal(hosts.length, 2);
  assert.equal(UPGRADE_PATH.next[0].brand, "Vantio Phantom Engine");
  assert.match(UPGRADE_PATH.fence, /read-only/i);

  rmSync(root, { recursive: true, force: true });
});

// VAN-394, owner decision option A: a call with no known host is listed, but
// it is left out of the host rows, the call count and the byte totals.

function fixtureDir(log) {
  const root = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-van394-"));
  const dir = join(root, "runs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${log.trace_id}.json`), JSON.stringify(log));
  return { root, dir };
}

const NO_HOST = { hostname: null, action: "OBSERVED", bytes: 5000, ts: "2026-11-25T00:00:00.500Z" };
const KNOWN = { hostname: "llm.example.test", action: "OBSERVED", bytes: 300, ts: "2026-11-25T00:00:00.800Z" };

test("a no-host call gets no discover row, no place in the totals, and its own count", () => {
  const { root, dir } = fixtureDir({ vantio_run_log: "1", trace_id: "van394mcp", calls: [NO_HOST, KNOWN], summary: { total_calls: 1, total_bytes: 300, calls_without_host: 1, hosts: ["llm.example.test"] } });
  const hosts = discoverLocal(30 * 24 * 60 * 60 * 1000, dir);
  assert.deepEqual(hosts.map((h) => [h.hostname, h.calls, h.bytes]), [["llm.example.test", 1, 300]]);
  assert.equal(hosts.calls_without_host, 1);
  const listed = listRunLogs(dir);
  assert.equal(listed[0].total_calls, 1);
  assert.equal(listed[0].total_bytes, 300);
  const md = proveMarkdown(loadRun("van394mcp", dir).log);
  assert.match(md, /- Total calls: \*\*1\*\*/);
  assert.match(md, /- Total bytes: \*\*300\*\*/);
  assert.match(md, /## Calls \(2\)\n/);
  assert.equal(md.split("\n").filter((l) => /^\| \d+ \|/.test(l)).length, 2, "both rows are listed");
  assert.match(md, /\nCalls with no known host: 1 \(listed above, not counted in the summary\)\n/);
  rmSync(root, { recursive: true, force: true });
});

test("a known-host call is still counted with its bytes, with no no-host line", () => {
  const { root, dir } = fixtureDir({ vantio_run_log: "1", trace_id: "van394mcpk", calls: [KNOWN] });
  const hosts = discoverLocal(30 * 24 * 60 * 60 * 1000, dir);
  assert.deepEqual(hosts.map((h) => [h.hostname, h.calls, h.bytes]), [["llm.example.test", 1, 300]]);
  assert.equal(hosts.calls_without_host, 0);
  const md = proveMarkdown(loadRun("van394mcpk", dir).log);
  assert.match(md, /- Total calls: \*\*1\*\*/);
  assert.match(md, /## Calls \(1\)\n/);
  assert.ok(!md.includes("no known host"), md);
  rmSync(root, { recursive: true, force: true });
});

test("a log from before option A is read as main read it, in every MCP reader", () => {
  const { root, dir } = fixtureDir({
    vantio_run_log: "1",
    trace_id: "van394mcpold",
    calls: [NO_HOST, KNOWN],
    summary: { total_calls: 2, total_bytes: 5300, hosts: ["llm.example.test", "unknown"] },
  });
  // The same total, 2, in the list, in prove and in discover.
  assert.equal(listRunLogs(dir)[0].total_calls, 2);
  assert.equal(listRunLogs(dir)[0].total_bytes, 5300);
  const md = proveMarkdown(loadRun("van394mcpold", dir).log);
  assert.match(md, /- Total calls: \*\*2\*\*/);
  assert.ok(!md.includes("no known host"), md);
  const hosts = discoverLocal(30 * 24 * 60 * 60 * 1000, dir);
  assert.deepEqual(hosts.map((h) => [h.hostname, h.calls, h.bytes]).sort(), [["llm.example.test", 1, 300], ["unknown", 1, 5000]]);
  assert.equal(hosts.calls_without_host, 0);
  rmSync(root, { recursive: true, force: true });
});

test("run list marks running and unfinished runs; finished runs are unmarked", () => {
  const root = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-"));
  const dir = join(root, "runs");
  mkdirSync(dir, { recursive: true });
  const base = (trace, extra) => ({
    vantio_run_log: "1",
    trace_id: trace,
    started_at: new Date(Date.now() - 600000).toISOString(),
    generated_at: new Date().toISOString(),
    calls: [{ hostname: "api.openai.com", action: "OBSERVED", bytes: 1 }],
    summary: { total_calls: 1, total_bytes: 1, hosts: ["api.openai.com"] },
    ...extra,
  });
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  writeFileSync(join(dir, "fin.json"), JSON.stringify(base("fin", {})));
  writeFileSync(join(dir, "run.json"), JSON.stringify(base("run", { run_state: "running", update_interval_ms: 5000 })));
  writeFileSync(join(dir, "stale.json"), JSON.stringify(base("stale", { run_state: "running", update_interval_ms: 5000, generated_at: old })));
  // A leftover temp file from a writer that was killed is not a run.
  writeFileSync(join(dir, "run.json.123.1.tmp"), "{");

  const states = Object.fromEntries(listRunLogs(dir).map((e) => [e.trace_id, e.run_state]));
  assert.deepEqual(states, { fin: "finished", run: "running", stale: "unfinished" });
  assert.match(proveMarkdown(loadRun("run", dir).log), /Run state \| running/);
  assert.match(proveMarkdown(loadRun("stale", dir).log), /Run state \| unfinished/);
  rmSync(root, { recursive: true, force: true });
});

// Ported from open-core (75dd2b26, VAN-394 option A with VAN-458) for VAN-732.
// open-core's fixture was a legacy record with no schema_version. Here it is
// a schema v3 record, which this reader validates, and it must be read as v3.
test("a running record with a no-host call is listed as running and counted by option A", () => {
  const record = {
    vantio_run_log: "1",
    schema_version: 3,
    plane: "optics",
    data_note: "Metadata only.",
    trace_id: "van394running",
    program: "agent.js",
    system_hostname: "host",
    started_at: new Date(Date.now() - 1000).toISOString(),
    generated_at: new Date().toISOString(),
    duration_ms: 1000,
    cli_version: "0.4.0",
    run_state: "running",
    update_interval_ms: 5000,
    calls: [
      { ...NO_HOST, provider: "other", mediation: "node_curl" },
      { ...KNOWN, provider: "other", mediation: "node_http" },
    ],
    summary: { total_calls: 1, total_bytes: 300, calls_without_host: 1, hosts: ["llm.example.test"] },
    residual: { note: "Metadata only." },
  };
  assert.deepEqual(classifyRunRecord(record), { kind: "valid", version: 3 });
  const { root, dir } = fixtureDir(record);
  try {
    const listed = listRunLogs(dir);
    assert.equal(listed.skipped_records, 0);
    assert.equal(listed[0].run_state, "running");
    assert.equal(listed[0].total_calls, 1);
    assert.equal(listed[0].total_bytes, 300);
    assert.deepEqual(listed[0].hosts, ["llm.example.test"]);
    const md = proveMarkdown(loadRun("van394running", dir).log);
    assert.match(md, /Run state \| running/);
    assert.match(md, /- Total calls: \*\*1\*\*/);
    assert.match(md, /\nCalls with no known host: 1 \(listed above, not counted in the summary\)\n/);
    const hosts = discoverLocal(30 * 24 * 60 * 60 * 1000, dir);
    assert.deepEqual(hosts.map((h) => [h.hostname, h.calls, h.bytes]), [["llm.example.test", 1, 300]]);
    assert.equal(hosts.calls_without_host, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("negative: a running record that counts the no-host call is not treated as option A", () => {
  const record = {
    vantio_run_log: "1",
    schema_version: 3,
    plane: "optics",
    data_note: "Metadata only.",
    trace_id: "van394runningbad",
    program: "agent.js",
    system_hostname: "host",
    started_at: new Date(Date.now() - 1000).toISOString(),
    generated_at: new Date().toISOString(),
    duration_ms: 1000,
    cli_version: "0.4.0",
    run_state: "running",
    update_interval_ms: 5000,
    calls: [
      { ...NO_HOST, provider: "other", mediation: "node_curl" },
      { ...KNOWN, provider: "other", mediation: "node_http" },
    ],
    summary: { total_calls: 2, total_bytes: 5300, calls_without_host: 0, hosts: ["llm.example.test", "unknown"] },
    residual: { note: "Metadata only." },
  };
  const { root, dir } = fixtureDir(record);
  try {
    const listed = listRunLogs(dir);
    // A stored summary that still counts the no-host call is not rewritten
    // into option A by the reader. The listed total stays the stored total.
    assert.equal(listed[0].total_calls, 2);
    assert.notEqual(listed[0].total_calls, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("negative: a run_state the reader does not know is never listed as finished", () => {
  const root = mkdtempSync(join(tmpdir(), "vantio-optics-mcp-"));
  const dir = join(root, "runs");
  mkdirSync(dir, { recursive: true });
  const record = (trace, extra) => ({
    vantio_run_log: "1",
    trace_id: trace,
    generated_at: new Date().toISOString(),
    update_interval_ms: 5000,
    calls: [],
    ...extra,
  });
  const old = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  try {
    writeFileSync(join(dir, "upper.json"), JSON.stringify(record("upper", { run_state: "RUNNING" })));
    writeFileSync(join(dir, "other.json"), JSON.stringify(record("other", { run_state: "paused", generated_at: old })));
    writeFileSync(join(dir, "empty.json"), JSON.stringify(record("empty", { run_state: "" })));
    writeFileSync(join(dir, "word.json"), JSON.stringify(record("word", { run_state: "finished" })));
    writeFileSync(join(dir, "none.json"), JSON.stringify(record("none", { run_state: null })));
    const states = Object.fromEntries(listRunLogs(dir).map((e) => [e.trace_id, e.run_state]));
    assert.deepEqual(states, { upper: "running", other: "unfinished", empty: "running", word: "finished", none: "finished" });
    assert.match(proveMarkdown(loadRun("upper", dir).log), /Run state \| running/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
