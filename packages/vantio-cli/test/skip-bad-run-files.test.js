// VAN-404: a command that reads every run file skips one it cannot read or
// parse. It writes one stderr line per skipped file, still shows every good
// run, and exits 2. A run the operator named still fails with exit 1.
import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const STACK = /node:util|ERR_PARSE_ARGS|\n    at /;
const HAS_MKFIFO = process.platform !== "win32" && spawnSync("mkfifo", ["--help"]).error == null;
const GOOD = "0xgoodrun";
const HOST = "api.openai.com";

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, HOME: env.HOME, VANTIO_TELEMETRY_DISABLED: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill("SIGKILL"), 15000);
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

function homeWithGoodRun() {
  const home = mkdtempSync(join(tmpdir(), "vantio-skip-"));
  const dir = join(home, ".vantio", "runs");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, `${GOOD}.json`), JSON.stringify({
    vantio_run_log: "1",
    trace_id: GOOD,
    cli_version: "0.3.27",
    started_at: "2026-12-01T00:00:00.000Z",
    generated_at: "2026-12-01T00:00:01.000Z",
    calls: [{
      hostname: HOST,
      provider: "openai",
      method: "POST",
      path: "/v1/chat/completions",
      action: "OBSERVED",
      status: 200,
      ok: true,
      bytes: 8,
      ts: "2026-12-01T00:00:00.500Z",
    }],
    summary: { total_calls: 1, total_bytes: 8, hosts: [HOST] },
  }));
  return { home, dir };
}

// Every command that reads the whole runs folder, and how its output shows
// the good run. Destinations and export use --dry-run so nothing is written.
function scanningCommands(home) {
  const jsonl = join(home, "out.jsonl");
  return [
    { args: ["prove", "--list"], shows: (r) => r.stdout.includes(GOOD) },
    { args: ["prove", "--format=md"], shows: (r) => r.stdout.includes(GOOD) },
    { args: ["discover"], shows: (r) => r.stdout.includes(HOST) },
    { args: ["search", "openai"], shows: (r) => r.stdout.includes(GOOD) },
    { args: ["tail"], shows: (r) => r.stdout.includes(GOOD) },
    { args: ["coverage"], shows: (r) => r.stdout.includes(HOST) },
    { args: ["destinations", "--dry-run"], shows: (r) => r.stdout.includes(HOST) },
    { args: ["export", `--jsonl=${jsonl}`, "--dry-run"], shows: (r) => /Dry run\. [1-9]\d* event/.test(r.stdout) },
  ];
}

function jsonCommands(home) {
  const jsonl = join(home, "out.jsonl");
  return [
    { args: ["prove", "--json"], shows: (j) => j.trace_id === GOOD || JSON.stringify(j).includes(GOOD) },
    { args: ["discover", "--json"], shows: (j) => j.hosts.some((h) => h.host === HOST) },
    { args: ["search", "openai", "--json"], shows: (j) => j.calls.some((c) => c.trace_id === GOOD) },
    { args: ["tail", "--json"], shows: (j) => j.trace_id === GOOD },
    { args: ["coverage", "--json"], shows: (j) => JSON.stringify(j).includes(HOST) },
    { args: ["destinations", "--dry-run", "--json"], shows: (j) => j.alerts.some((a) => a.destination === HOST) },
    { args: ["export", `--jsonl=${jsonl}`, "--dry-run", "--json"], shows: (j) => j.events > 0 },
  ];
}

function skippedLines(stderr) {
  return stderr.split("\n").filter((line) => / skipped /.test(line));
}

describe("a bad run file is skipped (VAN-404)", () => {
  test("one good and one corrupt file: the good run is shown, one warning, exit 2", async () => {
    const { home, dir } = homeWithGoodRun();
    writeFileSync(join(dir, "0xbroken.json"), "{");
    try {
      for (const { args, shows } of scanningCommands(home)) {
        const label = args.join(" ");
        const result = await runCli(args, { HOME: home });
        assert.equal(result.code, 2, `${label}: ${result.stderr}`);
        assert.ok(shows(result), `${label} did not show the good run:\n${result.stdout}`);
        const lines = skippedLines(result.stderr);
        assert.equal(lines.length, 1, `${label}: ${result.stderr}`);
        assert.match(lines[0], new RegExp(`^vantio ${args[0]}: skipped .*0xbroken\\.json: `), label);
        assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, STACK, label);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--json stays parseable on stdout and the warning goes to stderr", async () => {
    const { home, dir } = homeWithGoodRun();
    writeFileSync(join(dir, "0xbroken.json"), "not json at all");
    try {
      for (const { args, shows } of jsonCommands(home)) {
        const label = args.join(" ");
        const result = await runCli(args, { HOME: home });
        assert.equal(result.code, 2, `${label}: ${result.stderr}`);
        const body = JSON.parse(result.stdout);
        assert.ok(shows(body), `${label} did not show the good run`);
        assert.doesNotMatch(result.stdout, /skipped/, label);
        assert.equal(skippedLines(result.stderr).length, 1, `${label}: ${result.stderr}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a FIFO in the runs folder is skipped, not waited on", { skip: !HAS_MKFIFO }, async () => {
    const { home, dir } = homeWithGoodRun();
    spawnSync("mkfifo", [join(dir, "fifo.json")]);
    try {
      for (const { args, shows } of scanningCommands(home)) {
        const label = args.join(" ");
        const result = await runCli(args, { HOME: home });
        assert.equal(result.signal, null, `${label} hung`);
        assert.equal(result.code, 2, `${label}: ${result.stderr}`);
        assert.ok(shows(result), `${label} did not show the good run`);
        const lines = skippedLines(result.stderr);
        assert.equal(lines.length, 1, `${label}: ${result.stderr}`);
        assert.match(lines[0], /fifo\.json: is not a regular file$/, label);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("each skipped file is one line, with no control characters", async () => {
    const { home, dir } = homeWithGoodRun();
    writeFileSync(join(dir, "0xa\nb.json"), "{\"x\": \u001b[31m");
    writeFileSync(join(dir, "0xc.json"), "");
    try {
      const result = await runCli(["search", "openai"], { HOME: home });
      assert.equal(result.code, 2, result.stderr);
      assert.ok(result.stdout.includes(GOOD));
      assert.equal(skippedLines(result.stderr).length, 2, result.stderr);
      assert.equal(result.stderr.split("\n").filter(Boolean).length, 2, result.stderr);
      assert.doesNotMatch(result.stderr, /\u001b/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative case: all files good is exit 0 with no warning", async () => {
    const { home } = homeWithGoodRun();
    try {
      for (const { args, shows } of scanningCommands(home)) {
        const label = args.join(" ");
        const result = await runCli(args, { HOME: home });
        assert.equal(result.code, 0, `${label}: ${result.stderr}`);
        assert.ok(shows(result), `${label} did not show the good run`);
        assert.doesNotMatch(result.stderr, /skipped/, label);
      }
      for (const { args } of jsonCommands(home)) {
        const result = await runCli(args, { HOME: home });
        assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
        JSON.parse(result.stdout);
        assert.doesNotMatch(result.stderr, /skipped/, args.join(" "));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a run named with --run, or by diff, still fails with exit 1", async () => {
    const { home, dir } = homeWithGoodRun();
    writeFileSync(join(dir, "0xbroken.json"), "{");
    try {
      for (const args of [
        ["prove", "--run=0xbroken"],
        ["search", "--run=0xbroken", "openai"],
        ["tail", "--run=0xbroken"],
        ["diff", GOOD, "0xbroken"],
      ]) {
        const result = await runCli(args, { HOME: home });
        assert.equal(result.code, 1, `${args.join(" ")}: ${result.stderr}`);
        assert.match(result.stderr, /could not read .*0xbroken\.json/, args.join(" "));
        assert.doesNotMatch(result.stderr, /skipped/, args.join(" "));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
