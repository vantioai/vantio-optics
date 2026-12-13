// VAN-404: a run file that is cut short or is not valid JSON is skipped with
// one stderr line and counted in skipped_records, as in the CLI. The other
// runs are still listed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRunLogs } from "../src/runs.js";

function run(trace) {
  return {
    vantio_run_log: "1",
    trace_id: trace,
    started_at: "2026-12-08T00:00:00.000Z",
    generated_at: "2026-12-08T00:00:01.000Z",
    calls: [{ hostname: "api.openai.com", action: "OBSERVED", bytes: 10 }],
    summary: { total_calls: 1, total_bytes: 10, hosts: ["api.openai.com"] },
  };
}

function listQuietly(dir) {
  const writes = [];
  const orig = process.stderr.write.bind(process.stderr);
  process.stderr.write = (chunk) => { writes.push(String(chunk)); return true; };
  try {
    return { listed: listRunLogs(dir), writes };
  } finally {
    process.stderr.write = orig;
  }
}

test("a cut-short run file is skipped with one line and counted", () => {
  const dir = mkdtempSync(join(tmpdir(), "van404-mcp-"));
  try {
    writeFileSync(join(dir, "0xgood.json"), JSON.stringify(run("0xgood")));
    const text = JSON.stringify(run("0xbroken"));
    writeFileSync(join(dir, "0xbroken.json"), text.slice(0, 40));
    const { listed, writes } = listQuietly(dir);
    assert.deepEqual(listed.map((e) => e.trace_id), ["0xgood"]);
    assert.equal(listed.skipped_records, 1);
    assert.equal(writes.length, 1);
    assert.match(writes[0], /^vantio-optics-mcp: skipped .*0xbroken\.json: could not read the file \(/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("negative: JSON that is not a run log is left out without a line or a count", () => {
  const dir = mkdtempSync(join(tmpdir(), "van404-mcp-"));
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "0xgood.json"), JSON.stringify(run("0xgood")));
    writeFileSync(join(dir, "settings.json"), JSON.stringify({ hello: "world" }));
    const { listed, writes } = listQuietly(dir);
    assert.deepEqual(listed.map((e) => e.trace_id), ["0xgood"]);
    assert.equal(listed.skipped_records, 0);
    assert.deepEqual(writes, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
