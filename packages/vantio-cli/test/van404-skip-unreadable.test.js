// VAN-404 (owner decision, option 3): one run record that is cut short or is
// not valid JSON is skipped with one stderr line, the reader still reads the
// other runs, and the command exits 2. Nothing skipped is exit 0. A run the
// user named (--run, or the two runs of diff) that cannot be read is exit 1.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const STACK = /node:util|ERR_PARSE_ARGS|\n    at /;
const GOOD = "0xgood0000000001";
const BROKEN = "0xbroken00000001";

function runCli(args, home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// A home with one good run and one run record cut short mid-write. The
// broken file is the newest, so "the latest run" would pick it by mtime.
function homeWithBrokenRecord() {
  const home = mkdtempSync(join(tmpdir(), "vantio-van404-"));
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const now = new Date().toISOString();
  const good = {
    vantio_run_log: "1",
    trace_id: GOOD,
    origin: "real",
    cli_version: "0.3.26",
    started_at: now,
    generated_at: now,
    calls: [{ hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/chat/completions", action: "OBSERVED", status: 200, ok: true, bytes: 8, ts: now }],
    summary: { total_calls: 1, total_bytes: 8, hosts: ["api.openai.com"] },
  };
  const goodPath = join(runs, `${GOOD}.json`);
  writeFileSync(goodPath, JSON.stringify(good));
  const old = new Date(Date.now() - 60_000);
  utimesSync(goodPath, old, old);
  const text = JSON.stringify({ ...good, trace_id: BROKEN });
  writeFileSync(join(runs, `${BROKEN}.json`), text.slice(0, Math.floor(text.length / 2)));
  return home;
}

function skipLines(stderr, cmd) {
  return stderr.split("\n").filter((line) => line.startsWith(`vantio ${cmd}: skipped `));
}

describe("VAN-404: readers skip an unreadable run record", () => {
  test("list, search, discover, tail and the latest prove read the other runs and exit 2", async () => {
    const home = homeWithBrokenRecord();
    try {
      for (const [cmd, args] of [
        ["prove", ["prove", "--list"]],
        ["search", ["search", "openai"]],
        ["discover", ["discover"]],
        ["tail", ["tail"]],
        ["prove", ["prove", "--format=md"]],
      ]) {
        const result = await runCli(args, home);
        assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
        assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, STACK);
        const lines = skipLines(result.stderr, cmd);
        assert.equal(lines.length, 1, `${args.join(" ")} names the broken file once: ${result.stderr}`);
        assert.match(lines[0], new RegExp(`${BROKEN}\\.json: could not read the file \\(`));
        assert.match(result.stdout, /api\.openai\.com|0xgood/, `${args.join(" ")} still shows the good run`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--json exits 2, counts skipped_records, and keeps the warning on stderr only", async () => {
    const home = homeWithBrokenRecord();
    try {
      for (const [cmd, args] of [
        ["prove", ["prove", "--list", "--json"]],
        ["prove", ["prove", "--json"]],
        ["tail", ["tail", "--json"]],
        ["search", ["search", "openai", "--json"]],
        ["discover", ["discover", "--json"]],
        ["coverage", ["coverage", "--json"]],
        ["destinations", ["destinations", "--json"]],
      ]) {
        const result = await runCli(args, home);
        assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
        const body = JSON.parse(result.stdout);
        assert.equal(body.skipped_records, 1, `${args.join(" ")} skipped_records`);
        assert.doesNotMatch(result.stdout, /skipped |could not read/, `${args.join(" ")} warning stays off stdout`);
        assert.equal(skipLines(result.stderr, cmd).length, 1, `${args.join(" ")} stderr line`);
      }
      const latest = JSON.parse((await runCli(["prove", "--json"], home)).stdout);
      assert.equal(latest.trace_id, GOOD, "the latest readable run is shown");
      const list = JSON.parse((await runCli(["prove", "--list", "--json"], home)).stdout);
      assert.deepEqual(list.runs.map((run) => run.trace_id), [GOOD]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a cut-short MCP observation line is skipped and counted, exit 2", async () => {
    const home = homeWithBrokenRecord();
    try {
      writeFileSync(
        join(home, ".vantio", "mcp-observations.jsonl"),
        `${JSON.stringify({ schema: "vantio.mcp_observation.v1", tool_name: "tools/read", method: "tools/call" })}\n{"schema":"vantio.mcp_obs`,
      );
      const result = await runCli(["coverage", "--json"], home);
      assert.equal(result.code, 2, result.stderr);
      assert.equal(JSON.parse(result.stdout).skipped_records, 2);
      assert.match(result.stderr, /mcp-observations\.jsonl:2: could not read the line/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a schema-invalid record is skipped the same way: exit 2, one line, good run shown, --json parseable", async () => {
    const home = homeWithBrokenRecord();
    try {
      const runs = join(home, ".vantio", "runs");
      rmSync(join(runs, `${BROKEN}.json`));
      // A run record that says schema v3 but has no calls array (VAN-593).
      const now = new Date().toISOString();
      writeFileSync(join(runs, "0xinvalid3.json"), JSON.stringify({
        vantio_run_log: "1", schema_version: 3, plane: "optics", data_note: "Metadata only.", trace_id: "0xinvalid3",
        program: "agent.js", system_hostname: "host", started_at: now, generated_at: now, duration_ms: 1, cli_version: "0.3.27",
        summary: { total_calls: 0, total_bytes: 0, calls_without_host: 0, hosts: [] },
      }));
      for (const [cmd, args, json] of [
        ["prove", ["prove", "--list"], false],
        ["prove", ["prove", "--list", "--json"], true],
        ["prove", ["prove", "--json"], true],
        ["tail", ["tail", "--json"], true],
        ["search", ["search", "openai"], false],
        ["search", ["search", "openai", "--json"], true],
        ["discover", ["discover", "--json"], true],
        ["coverage", ["coverage", "--json"], true],
        ["destinations", ["destinations", "--json"], true],
      ]) {
        const result = await runCli(args, home);
        assert.equal(result.code, 2, `${args.join(" ")}: ${result.stderr}`);
        const lines = skipLines(result.stderr, cmd);
        assert.equal(lines.length, 1, `${args.join(" ")} one warning: ${result.stderr}`);
        assert.match(lines[0], /0xinvalid3\.json: does not match run-record schema v3/);
        if (json) {
          const body = JSON.parse(result.stdout);
          assert.equal(body.skipped_records, 1, `${args.join(" ")} skipped_records`);
          assert.doesNotMatch(result.stdout, /skipped |does not match/, `${args.join(" ")} warning stays off stdout`);
        }
        if (cmd !== "coverage" && cmd !== "destinations") {
          assert.match(result.stdout, /api\.openai\.com|0xgood/, `${args.join(" ")} shows the good run`);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("every reader's help names exit 2 for skipped run files", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van404-help-"));
    try {
      for (const cmd of ["prove", "tail", "search", "discover", "coverage", "destinations", "export"]) {
        const result = await runCli([cmd, "--help"], home);
        assert.equal(result.code, 0, cmd);
        assert.match(result.stdout, /Exit status:.* 2 [^.]*run files could not be read or parsed and were skipped/, cmd);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: a run the user named that cannot be read is still exit 1", async () => {
    const home = homeWithBrokenRecord();
    try {
      for (const args of [
        ["prove", `--run=${BROKEN}`],
        ["search", "openai", `--run=${BROKEN}`],
        ["tail", `--run=${BROKEN}`],
        ["diff", GOOD, BROKEN],
      ]) {
        const result = await runCli(args, home);
        assert.equal(result.code, 1, `${args.join(" ")}: ${result.stderr}`);
        assert.match(result.stderr, /could not read /);
        assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, STACK);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: a clean runs folder exits 0, prints no skip line and counts 0", async () => {
    const home = homeWithBrokenRecord();
    try {
      rmSync(join(home, ".vantio", "runs", `${BROKEN}.json`));
      for (const [cmd, args] of [
        ["prove", ["prove", "--list", "--json"]],
        ["prove", ["prove", "--json"]],
        ["tail", ["tail", "--json"]],
        ["search", ["search", "openai", "--json"]],
        ["discover", ["discover", "--json"]],
        ["coverage", ["coverage", "--json"]],
        ["destinations", ["destinations", "--json"]],
      ]) {
        const result = await runCli(args, home);
        assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
        assert.equal(JSON.parse(result.stdout).skipped_records, 0, args.join(" "));
        assert.equal(skipLines(result.stderr, cmd).length, 0, args.join(" "));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
