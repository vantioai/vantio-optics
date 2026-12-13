// VAN-404: one run record that is cut short or is not valid JSON is skipped
// with one stderr line, and the reader still reads the other runs. Only a run
// the user named (--run, or the two runs of diff) stops the command with exit 1.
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
  test("list, search, discover, tail and the latest prove read the other runs", async () => {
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
        assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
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

  test("--json counts the skipped record as skipped_records and keeps stdout JSON", async () => {
    const home = homeWithBrokenRecord();
    try {
      for (const [cmd, args] of [
        ["prove", ["prove", "--list", "--json"]],
        ["search", ["search", "openai", "--json"]],
        ["discover", ["discover", "--json"]],
        ["coverage", ["coverage", "--json"]],
        ["destinations", ["destinations", "--json"]],
      ]) {
        const result = await runCli(args, home);
        assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
        const body = JSON.parse(result.stdout);
        assert.equal(body.skipped_records, 1, `${args.join(" ")} skipped_records`);
        assert.equal(skipLines(result.stderr, cmd).length, 1, `${args.join(" ")} stderr line`);
      }
      const list = JSON.parse((await runCli(["prove", "--list", "--json"], home)).stdout);
      assert.deepEqual(list.runs.map((run) => run.trace_id), [GOOD]);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a cut-short MCP observation line is skipped, not an error", async () => {
    const home = homeWithBrokenRecord();
    try {
      writeFileSync(
        join(home, ".vantio", "mcp-observations.jsonl"),
        `${JSON.stringify({ schema: "vantio.mcp_observation.v1", tool_name: "tools/read", method: "tools/call" })}\n{"schema":"vantio.mcp_obs`,
      );
      const result = await runCli(["coverage", "--json"], home);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).skipped_records, 2);
      assert.match(result.stderr, /mcp-observations\.jsonl:2: could not read the line/);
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

  test("negative: a clean runs folder prints no skip line and counts 0", async () => {
    const home = homeWithBrokenRecord();
    try {
      rmSync(join(home, ".vantio", "runs", `${BROKEN}.json`));
      const result = await runCli(["search", "openai", "--json"], home);
      assert.equal(result.code, 0, result.stderr);
      assert.equal(JSON.parse(result.stdout).skipped_records, 0);
      assert.equal(skipLines(result.stderr, "search").length, 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
