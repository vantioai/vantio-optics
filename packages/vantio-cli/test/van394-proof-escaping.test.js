// VAN-394 with VAN-395: the proof keeps its escaping on every field once a
// call with no known host is listed and counted apart. Each field of the run
// file holds a hostile value here, in a counted call and in a no-host call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const MCP_RUNS_PATH = join(__dirname, "..", "..", "vantio-optics-mcp", "src", "runs.js");
const HAS_MCP = existsSync(MCP_RUNS_PATH);

const EVIL = "<script>x</script><img src=x onerror=1>|`*_[a](javascript:1)\n| 9 | new row |";
const NOTE = (n) => `Calls with no known host: ${n} (listed above, not counted in the summary)`;

// One counted call and two calls with no known host. `noHostField` is what the
// file says in summary.calls_without_host.
function hostileLog(noHostField) {
  const call = (hostname) => ({
    hostname,
    provider: EVIL,
    method: EVIL,
    path: EVIL,
    status: EVIL,
    bytes: 3,
    ts: EVIL,
    action: EVIL,
    duration_ms: EVIL,
    mediation: EVIL,
  });
  return {
    vantio_run_log: "1",
    trace_id: "0xvan394evil",
    cli_version: EVIL,
    pid: EVIL,
    machine: EVIL,
    node_version: EVIL,
    platform: EVIL,
    arch: EVIL,
    started_at: EVIL,
    generated_at: "2026-11-28T00:00:01.000Z",
    duration_ms: 5,
    summary: {
      total_calls: EVIL,
      total_bytes: 3,
      hosts: [EVIL],
      providers: [EVIL],
      errors: EVIL,
      ...(noHostField === undefined ? {} : { calls_without_host: noHostField }),
    },
    calls: [call(EVIL), call(null), call("")],
  };
}

function homeWith(log) {
  const home = mkdtempSync(join(tmpdir(), "van394-escape-"));
  const dir = join(home, ".vantio", "runs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, "0xvan394evil.json"), JSON.stringify(log));
  return home;
}

function prove(home, args) {
  const run = spawnSync(process.execPath, [CLI_PATH, "prove", "--run=0xvan394evil", ...args], {
    env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" },
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

// Pipes that are not escaped by a backslash.
const cellEdges = (line) => (line.replace(/\\./g, "").match(/\|/g) || []).length;

function checkMarkdown(md, edges, what) {
  const lines = md.split("\n");
  const rows = lines.filter((l) => /^\| \d+ \|/.test(l));
  assert.equal(rows.length, 3, `${what}: three rows, none added by a field`);
  for (const row of rows) {
    assert.equal(cellEdges(row), edges, `${what}: a field cannot add a cell: ${row}`);
    assert.doesNotMatch(row.replace(/\\./g, ""), /[<[]/, `${what}: no live tag or link in a row`);
  }
  for (const line of lines) {
    assert.doesNotMatch(line.replace(/\\./g, ""), /<script|<img/, `${what}: ${line}`);
  }
}

for (const [name, field, noHost] of [
  ["a log with the no-host count", 2, 2],
  ["a log whose no-host count is hostile text", EVIL, 0],
  ["a log from before the count", undefined, 0],
]) {
  test(`prove escapes every field of ${name}`, async () => {
    const log = hostileLog(field);
    const home = homeWith(log);
    try {
      // HTML.
      const out = join(home, "proof.html");
      prove(home, ["--format=html", `--out=${out}`]);
      const html = readFileSync(out, "utf8");
      assert.doesNotMatch(html, /<script|<img/, "no tag from a field reaches the HTML");
      assert.match(html, /&lt;script&gt;x&lt;\/script&gt;/);
      assert.equal((html.match(/<tr>/g) || []).length, 4, "the header row and three call rows");
      assert.equal(html.includes(`<p style="color:#555;font-size:.875rem">${NOTE(noHost)}</p>`), noHost > 0, "HTML no-host line");
      assert.match(html, /<h2>Call log \(3 calls\)<\/h2>/);
      assert.equal((html.match(/<td>Not observed<\/td>/g) || []).length, 2, "a row with no hostname is not given the success word");

      // Markdown.
      const md = prove(home, ["--format=md"]);
      checkMarkdown(md, 8, "prove md");
      assert.equal(md.split("\n").includes(NOTE(noHost)), noHost > 0, "Markdown no-host line");
      assert.match(md, /^## Call log \(3 calls\)$/m);

      // JSON: the count is a number made from the rows, never the file's text.
      const json = JSON.parse(prove(home, ["--json"]));
      if (noHost > 0) assert.equal(json.summary.calls_without_host, noHost);
      else assert.ok(!("calls_without_host" in json.summary));
      assert.deepEqual(json.calls.map((c) => c.optics_status), ["SUCCESS", "NOT_OBSERVED", "NOT_OBSERVED"]);

      // The MCP proof.
      if (HAS_MCP) {
        const mcp = await import(pathToFileURL(MCP_RUNS_PATH).href);
        const mcpMd = mcp.proveMarkdown(log);
        checkMarkdown(mcpMd, 10, "MCP prove");
        assert.equal(mcpMd.split("\n").includes(NOTE(noHost)), noHost > 0, "MCP no-host line");
        assert.match(mcpMd, /^## Calls \(3\)$/m);
        const hosts = mcp.discoverLocal(1e15, join(home, ".vantio", "runs"));
        assert.equal(hosts.calls_without_host, noHost);
        assert.equal(typeof hosts.calls_without_host, "number");
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
