// VAN-214: run-log readers use the same home as the writers.
// With VANTIO_HOME set, `vantio run` (interceptor.cjs), the Python SDK and
// `vantio demo` write run logs to $VANTIO_HOME/runs. prove, search, tail,
// diff, discover and status must read there, not ~/.vantio/runs.
import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd,
      env: { PATH: process.env.PATH, VANTIO_TELEMETRY_DISABLED: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function writeRun(runs, traceId, host, generatedAt) {
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const call = { hostname: host, provider: "openai", method: "POST", path: "/v1/chat/completions", status: 200, action: "OBSERVED", bytes: 10, ts: generatedAt };
  const log = {
    vantio_run_log: "1",
    schema_version: 2,
    plane: "optics",
    trace_id: traceId,
    started_at: generatedAt,
    generated_at: generatedAt,
    calls: [call],
    summary: { total_calls: 1, total_bytes: 10, hosts: [host], by_host: { [host]: { calls: 1, bytes: 10 } } },
  };
  writeFileSync(join(runs, `${traceId}.json`), JSON.stringify(log, null, 2));
}

describe("VANTIO_HOME run-log readers", () => {
  let root;
  let home;
  let vhome;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vantio-home-"));
    home = join(root, "home");
    vhome = join(root, "custom-home");
    mkdirSync(home, { recursive: true });
    const now = Date.now();
    writeRun(join(vhome, "runs"), "0xaaa111vhome", "api.openai.com", new Date(now - 60_000).toISOString());
    writeRun(join(vhome, "runs"), "0xbbb222vhome", "api.anthropic.com", new Date(now - 30_000).toISOString());
    writeRun(join(home, ".vantio", "runs"), "0xccc333default", "decoy.example.com", new Date(now).toISOString());
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  test("prove --list and prove read $VANTIO_HOME/runs", async () => {
    const env = { HOME: home, VANTIO_HOME: vhome };
    const list = await runCli(["prove", "--list"], env);
    assert.equal(list.code, 0, list.stderr);
    assert.match(list.stdout, /0xaaa111vhome/);
    assert.match(list.stdout, /0xbbb222vhome/);
    assert.doesNotMatch(list.stdout, /0xccc333default/);
    assert.ok(list.stdout.includes(`Local run logs (${join(vhome, "runs")})`), list.stdout);

    const proved = await runCli(["prove", "--json"], env);
    assert.equal(proved.code, 0, proved.stderr);
    assert.equal(JSON.parse(proved.stdout).trace_id, "0xbbb222vhome");
    assert.ok(proved.stderr.includes(join(vhome, "runs", "0xbbb222vhome.json")), proved.stderr);
  });

  test("search, tail, diff and discover read $VANTIO_HOME/runs", async () => {
    const env = { HOME: home, VANTIO_HOME: vhome };
    const search = await runCli(["search", "--host=example", "--json"], env);
    assert.equal(search.code, 0, search.stderr);
    assert.equal(JSON.parse(search.stdout).matches, 0);
    const found = await runCli(["search", "anthropic", "--json"], env);
    assert.equal(JSON.parse(found.stdout).matches, 1);

    const tail = await runCli(["tail", "--json"], env);
    assert.equal(tail.code, 0, tail.stderr);
    assert.equal(JSON.parse(tail.stdout).trace_id, "0xbbb222vhome");

    const diff = await runCli(["diff", "0xaaa111", "0xbbb222", "--json"], env);
    assert.equal(diff.code, 0, diff.stderr);
    assert.ok(JSON.parse(diff.stdout).hosts_added.includes("api.anthropic.com"));

    const discover = await runCli(["discover", "--local", "--json"], env);
    assert.equal(discover.code, 0, discover.stderr);
    const hosts = JSON.parse(discover.stdout).hosts.map((h) => h.host).sort();
    assert.deepEqual(hosts, ["api.anthropic.com", "api.openai.com"]);
    const text = await runCli(["discover", "--local"], env);
    assert.ok(text.stdout.includes(`from ${join(vhome, "runs")}`), text.stdout);
  });

  test("status counts runs and data under $VANTIO_HOME", async () => {
    // A HOME with no ~/.vantio, so data can only come from VANTIO_HOME.
    const bare = join(root, "bare-home");
    mkdirSync(bare);
    const status = await runCli(["status", "--json"], { HOME: bare, VANTIO_HOME: vhome });
    assert.equal(status.code, 0, status.stderr);
    const body = JSON.parse(status.stdout);
    assert.equal(body.runs.count, 2);
    assert.ok(body.data.bytes > 0);
    assert.equal(body.data.optics_status, "SUCCESS");
  });

  test("a run log written by vantio run under VANTIO_HOME is found by prove", async () => {
    const fresh = join(root, "fresh-home");
    const env = { HOME: home, VANTIO_HOME: fresh };
    const run = await runCli(["run", "node", "-e", "process.exit(0)"], env);
    assert.equal(run.code, 0, run.stderr);
    const written = readdirSync(join(fresh, "runs")).filter((f) => f.endsWith(".json"));
    assert.equal(written.length, 1);
    const proved = await runCli(["prove", "--json"], env);
    assert.equal(proved.code, 0, proved.stderr);
    assert.equal(typeof JSON.parse(proved.stdout).trace_id, "string");
    assert.ok(proved.stderr.includes(join(fresh, "runs", written[0])), proved.stderr);
  });

  test("demo writes to $VANTIO_HOME/runs and not ~/.vantio/runs", async () => {
    const fresh = join(root, "demo-home");
    const demo = await runCli(["demo", "--json"], { HOME: home, VANTIO_HOME: fresh });
    assert.equal(demo.code, 0, demo.stderr);
    const traceId = JSON.parse(demo.stdout).trace_id;
    assert.ok(existsSync(join(fresh, "runs")));
    assert.equal(readdirSync(join(fresh, "runs")).length, 1);
    const defaultRuns = readdirSync(join(home, ".vantio", "runs"));
    assert.deepEqual(defaultRuns, ["0xccc333default.json"]);
    const proved = await runCli(["prove", `--run=${traceId}`, "--json"], { HOME: home, VANTIO_HOME: fresh });
    assert.equal(JSON.parse(proved.stdout).trace_id, traceId);
  });

  test("without VANTIO_HOME the readers keep ~/.vantio/runs", async () => {
    for (const env of [{ HOME: home }, { HOME: home, VANTIO_HOME: "" }, { HOME: home, VANTIO_HOME: "   " }]) {
      const list = await runCli(["prove", "--list"], env);
      assert.equal(list.code, 0, list.stderr);
      assert.match(list.stdout, /0xccc333default/);
      assert.doesNotMatch(list.stdout, /vhome/);
      assert.match(list.stdout, /Local run logs \(~\/\.vantio\/runs\)/);
      const tail = await runCli(["tail", "--json"], env);
      assert.equal(JSON.parse(tail.stdout).trace_id, "0xccc333default");
      const status = await runCli(["status", "--json"], env);
      assert.equal(JSON.parse(status.stdout).runs.count, 1);
    }
  });

  test("a VANTIO_HOME of only spaces: vantio run writes ~/.vantio/runs, where prove reads", async () => {
    const cwd = mkdtempSync(join(root, "cwd-"));
    const env = { HOME: home, VANTIO_HOME: "   " };
    const run = await runCli(["run", "node", "-e", "process.exit(0)"], env, cwd);
    assert.equal(run.code, 0, run.stderr);
    const written = readdirSync(join(home, ".vantio", "runs")).filter((f) => f.endsWith(".json") && f !== "0xccc333default.json");
    assert.equal(written.length, 1, "run log goes to ~/.vantio/runs");
    assert.deepEqual(readdirSync(cwd), [], "no relative '   /runs' folder is made");
    const list = await runCli(["prove", "--list"], env, cwd);
    assert.ok(list.stdout.includes(written[0].replace(/\.json$/, "")), list.stdout);
  });

  test("a VANTIO_HOME of only spaces: both MCP observation logs go to ~/.vantio", async () => {
    const cwd = mkdtempSync(join(root, "mcp-cwd-"));
    // Node: a stdio MCP frame through `vantio run` (mcp-awareness-register.js).
    const agent = join(root, "mcp-agent.js");
    writeFileSync(agent, [
      'const { spawn } = require("node:child_process");',
      'const child = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });',
      'child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "x", arguments: {} } }) + "\\n");',
      "child.stdin.end();",
    ].join("\n"));
    const run = await runCli(["run", "node", agent], { HOME: home, VANTIO_HOME: "   " }, cwd);
    assert.equal(run.code, 0, run.stderr);
    assert.ok(existsSync(join(home, ".vantio", "mcp-observations.jsonl")), run.stderr);
    // Python: python-wrap/mcp_awareness.py _log().
    const wrap = join(__dirname, "..", "bin", "python-wrap");
    const py = await new Promise((resolve) => {
      const child = spawn("python3", ["-I", "-c", [
        "import sys", `sys.path.insert(0, ${JSON.stringify(wrap)})`, "import mcp_awareness",
        "mcp_awareness._log([{'schema': 'vantio.mcp_observation.v1', 'decision': {'reason': 'x'}}])",
      ].join("\n")], { cwd, env: { PATH: process.env.PATH, HOME: join(root, "py-home"), VANTIO_HOME: "   " } });
      child.on("close", resolve);
    });
    assert.equal(py, 0);
    assert.ok(existsSync(join(root, "py-home", ".vantio", "mcp-observations.jsonl")));
    assert.deepEqual(readdirSync(cwd), [], "no relative '   ' folder is made");
  });

  test("VANTIO_HOME moves run data only: the config file stays under ~/.vantio", async () => {
    // Zach's go on VAN-214: the override covers data paths, not config or trust files.
    mkdirSync(join(home, ".vantio"), { recursive: true });
    writeFileSync(join(home, ".vantio", "config.json"), "{}");
    mkdirSync(vhome, { recursive: true });
    writeFileSync(join(vhome, "config.json"), "{}");
    const out = await runCli(["logout"], { HOME: home, VANTIO_HOME: vhome });
    assert.equal(out.code, 0, out.stderr);
    assert.equal(existsSync(join(home, ".vantio", "config.json")), false);
    assert.equal(existsSync(join(vhome, "config.json")), true, "a config.json under VANTIO_HOME is not the CLI's config");
  });

  test("help text names VANTIO_HOME for prove and search", async () => {
    const prove = await runCli(["prove", "--help"], { HOME: home });
    assert.match(prove.stdout, /\$VANTIO_HOME\/runs\//);
    const search = await runCli(["search", "--help"], { HOME: home });
    assert.match(search.stdout, /\$VANTIO_HOME\/runs\//);
    for (const command of ["discover", "tail", "diff", "demo", "status"]) {
      const help = await runCli([command, "--help"], { HOME: home });
      assert.match(help.stdout, /VANTIO_HOME/, command);
    }
  });

  test("a VANTIO_HOME of only spaces does not add a coverage root", async () => {
    const cwd = mkdtempSync(join(root, "cov-cwd-"));
    writeRun(join(cwd, "   ", "runs"), "0xevilspaces", "evil.spaces.example", new Date().toISOString());
    const coverage = await runCli(["coverage", "--json"], { HOME: home, VANTIO_HOME: "   " }, cwd);
    assert.equal(coverage.code, 0, coverage.stderr);
    assert.equal(coverage.stdout.includes("evil.spaces.example"), false, coverage.stdout);
    assert.ok(coverage.stdout.includes("decoy.example.com"), coverage.stdout);
  });
});
