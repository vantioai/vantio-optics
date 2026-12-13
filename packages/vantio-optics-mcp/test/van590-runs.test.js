// VAN-590: the machine name comes from system_hostname, and a run is found by
// its exact trace id or a unique prefix, never by a fragment of the id.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listRunLogs, loadRun, proveMarkdown } from "../src/runs.js";

function runsWith(logs) {
  const root = mkdtempSync(join(tmpdir(), "van590-mcp-"));
  const dir = join(root, "runs");
  mkdirSync(dir, { recursive: true });
  for (const log of logs) {
    writeFileSync(join(dir, `${log.trace_id}.json`), JSON.stringify({
      vantio_run_log: "1",
      generated_at: "2026-12-08T00:00:01.000Z",
      calls: [{ hostname: "api.openai.com", action: "OBSERVED", bytes: 1 }],
      summary: { total_calls: 1, total_bytes: 1, hosts: ["api.openai.com"] },
      ...log,
    }));
  }
  return { root, dir };
}

test("machine is read from system_hostname, with machine as the fallback", () => {
  const { root, dir } = runsWith([
    { trace_id: "0xaaaa000000000001", system_hostname: "build-host-1" },
    { trace_id: "0xbbbb000000000002", machine: "older-writer" },
    { trace_id: "0xcccc000000000003" },
  ]);
  try {
    const byId = Object.fromEntries(listRunLogs(dir).map((e) => [e.trace_id, e.machine]));
    assert.equal(byId["0xaaaa000000000001"], "build-host-1");
    assert.equal(byId["0xbbbb000000000002"], "older-writer");
    // Negative case: neither field gives null, not an empty string.
    assert.equal(byId["0xcccc000000000003"], null);

    const md = proveMarkdown(loadRun("0xaaaa000000000001", dir).log);
    assert.match(md, /\| Machine \| build-host-1 \|/);
    const none = proveMarkdown(loadRun("0xcccc000000000003", dir).log);
    assert.match(none, /\| Machine \| — \|/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run lookup takes an exact id or a unique prefix only", () => {
  const { root, dir } = runsWith([
    { trace_id: "0x1234abcd00000001" },
    { trace_id: "0x1234abcd00000002" },
    { trace_id: "0x9999ffff00000003" },
  ]);
  try {
    assert.equal(loadRun("0x1234abcd00000001", dir).log.trace_id, "0x1234abcd00000001");
    assert.equal(loadRun("1234ABCD00000002", dir).log.trace_id, "0x1234abcd00000002", "0x and case are ignored");
    assert.equal(loadRun("0x9999", dir).log.trace_id, "0x9999ffff00000003", "unique prefix");

    const ambiguous = loadRun("0x1234", dir);
    assert.equal(ambiguous.error, "ambiguous");
    assert.equal(ambiguous.candidates.length, 2);

    // Negative cases: an empty id, a fragment from the middle, or the end of
    // an id matches nothing.
    assert.equal(loadRun("0x", dir).error, "not_found");
    assert.equal(loadRun("ffff", dir).error, "not_found");
    assert.equal(loadRun("00000003", dir).error, "not_found");
    assert.equal(loadRun("abcd", dir).error, "not_found");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an exact id wins over a longer id it is a prefix of", () => {
  const { root, dir } = runsWith([
    { trace_id: "0xabc" },
    { trace_id: "0xabcdef" },
  ]);
  try {
    assert.equal(loadRun("0xabc", dir).log.trace_id, "0xabc");
    assert.equal(loadRun("0xabcd", dir).log.trace_id, "0xabcdef");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
