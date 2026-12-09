// VAN-611 (VAN-600 follow-up): a report never reads "complete" when Optics
// could not see the whole run: the program was ended by a signal, the record's
// origin is unknown, or /proc sampling was the only source. The signal is shown
// in every report format and in prove --json and run --json.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const ORIGIN = require("../bin/optics-origin.cjs");

const REAL = { origin: "real", scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: true }, truncated: false };

function record(fields) {
  return Object.assign({
    vantio_run_log: "1",
    trace_id: "0x611",
    program: "agent",
    started_at: "2026-12-09T00:00:00.000Z",
    generated_at: "2026-12-09T00:00:01.000Z",
    calls: [{ hostname: "llm.example.test", status: 200, bytes: 1, action: "OBSERVED" }],
    summary: { total_calls: 1, total_bytes: 1, calls_without_host: 0, hosts: ["llm.example.test"] },
  }, fields);
}

function env(home, extra = {}) {
  return Object.assign({ PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" }, extra);
}

function cli(home, args, extra) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { env: env(home, extra), encoding: "utf8", timeout: 60000 });
}

describe("VAN-611 completeness rule", () => {
  const at = (fields) => ORIGIN.reportCompleteness(record(fields));

  test("a real, hooked, finished record that says nothing was left out is complete", () => {
    assert.equal(at(REAL).state, "complete");
    assert.equal(at(Object.assign({}, REAL, { exit_code: 3, exit_signal: null })).state, "complete", "a non-zero exit code is not a signal");
  });

  test("negative: a signal is never complete, and the reason names it", () => {
    for (const signal of ["SIGKILL", "SIGTERM", "SIGSEGV"]) {
      const c = at(Object.assign({}, REAL, { exit_code: null, exit_signal: signal }));
      assert.equal(c.state, "unknown", signal);
      assert.match(c.reason, new RegExp(signal));
    }
    // Calls known missing still read partial, with or without a signal.
    assert.equal(at(Object.assign({}, REAL, { exit_signal: "SIGKILL", truncated: true })).state, "partial");
  });

  test("negative: unknown origin is never complete, even when the record says truncated: false", () => {
    const c = at({ truncated: false });
    assert.equal(c.state, "unknown");
    assert.match(c.reason, /where it came from/);
    assert.equal(at(Object.assign({}, REAL, { origin: "production" })).state, "unknown");
  });

  test("negative: /proc sampling as the only source is never complete", () => {
    const c = at({ origin: "real", scope: { runtimes: [], hooks: [], proc_sampling: true }, truncated: false, exit_code: 0 });
    assert.equal(c.state, "unknown");
    assert.match(c.reason, /\/proc sampling only/);
  });

  test("the record description carries the exit and every format lists it", () => {
    const info = ORIGIN.describeRecord(record(Object.assign({}, REAL, { exit_code: null, exit_signal: "SIGKILL" })));
    assert.deepEqual(info.exit, { code: null, signal: "SIGKILL" });
    assert.deepEqual(ORIGIN.describeLines(info).find(([k]) => k === "Program exit"), ["Program exit", "ended by SIGKILL"]);
    const clean = ORIGIN.describeRecord(record(Object.assign({}, REAL, { exit_code: 0 })));
    assert.deepEqual(ORIGIN.describeLines(clean).find(([k]) => k === "Program exit"), ["Program exit", "exit code 0"]);
    assert.equal(ORIGIN.scopeLabel(ORIGIN.reportScope({ scope: { runtimes: [], proc_sampling: true } })), "/proc sampling only");
    assert.equal(ORIGIN.scopeLabel(ORIGIN.reportScope({ scope: { runtimes: ["node"], proc_sampling: true } })), "hooks: node + /proc sampling");
    assert.equal(ORIGIN.scopeLabel(ORIGIN.reportScope({})), "unknown");
  });
});

// A program that posts to a local stub every 20 ms. It writes its pid first.
const AGENT = `
import http from "node:http";
import { writeFileSync } from "node:fs";
writeFileSync(process.argv[3], String(process.pid));
const port = Number(process.argv[2]);
const total = Number(process.argv[4]);
for (let i = 0; i < total; i++) {
  await new Promise((r) => { const q = http.request({ host: "127.0.0.1", port, method: "POST", path: "/v1/chat/completions" }, (res) => { res.resume(); res.on("end", r); }); q.on("error", r); q.end("{}"); });
  await new Promise((r) => setTimeout(r, 20));
}
`;

async function withStub(fn) {
  let hits = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => { hits += 1; res.writeHead(200, { "content-type": "application/json", "content-length": "2" }); res.end("{}"); });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(server.address().port, () => hits);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function startRun(home, dir, port, total, trace) {
  const agent = join(dir, "agent.mjs");
  writeFileSync(agent, AGENT);
  const pidFile = join(dir, "pid");
  const child = spawn(process.execPath, [CLI_PATH, "run", "--json", "node", agent, String(port), pidFile, String(total)], {
    env: env(home, { VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", VANTIO_TRACE_ID: trace, VANTIO_RUN_RECORD_INTERVAL_MS: "200" }),
  });
  let stdout = "";
  child.stdout.on("data", (d) => { stdout += d; });
  child.stderr.resume();
  const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stdout })));
  return { pidFile, done };
}

async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

describe("VAN-611 kill -9 of the program mid-run", { skip: process.platform === "win32" && "POSIX signals" }, () => {
  test("the report, prove --json and run --json show SIGKILL and never say complete", { timeout: 90000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "van611-kill-"));
    mkdirSync(join(home, ".vantio"), { recursive: true });
    try {
      await withStub(async (port, hits) => {
        const run = startRun(home, home, port, 1000, "van611kill");
        await waitFor(() => existsSync(run.pidFile) && hits() >= 30, 30000);
        // Let at least one periodic record write land, then kill the program.
        await new Promise((r) => setTimeout(r, 400));
        process.kill(Number(readFileSync(run.pidFile, "utf8")), "SIGKILL");
        const ended = await run.done;
        assert.equal(ended.signal, "SIGKILL", "vantio run ends with the program's signal");
        const runJson = JSON.parse(ended.stdout.trim().split("\n").pop());
        assert.equal(runJson.signal, "SIGKILL");
        assert.notEqual(runJson.completeness, "complete");
        // The program was killed, not Optics: PARTIAL with the signal named.
        assert.equal(runJson.optics_status, "PARTIAL");
        assert.match(runJson.completeness_reason, /^program ended by SIGKILL/);
      });
      const proved = cli(home, ["prove", "--run=van611kill", "--json"]);
      assert.equal(proved.status, 0, proved.stderr);
      const json = JSON.parse(proved.stdout);
      assert.equal(json.exit_signal, "SIGKILL");
      assert.equal(json.exit_code, null);
      assert.notEqual(json.completeness.state, "complete");
      assert.match(json.completeness.reason, /SIGKILL/);
      const md = cli(home, ["prove", "--run=van611kill", "--format=md"]).stdout;
      assert.match(md, /\| Program exit \| ended by SIGKILL \|/);
      assert.doesNotMatch(md, /\| Completeness \| complete/);
      const out = join(home, "r.html");
      cli(home, ["prove", "--run=van611kill", "--format=html", `--out=${out}`]);
      const html = readFileSync(out, "utf8");
      assert.match(html, /<dt>Program exit<\/dt>\s*<dd>ended by SIGKILL/);
      assert.doesNotMatch(html, /<dt>Completeness<\/dt>\s*<dd>complete/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: the same program left to finish reads complete with exit code 0", { timeout: 90000 }, async () => {
    const home = mkdtempSync(join(tmpdir(), "van611-clean-"));
    mkdirSync(join(home, ".vantio"), { recursive: true });
    try {
      await withStub(async (port) => {
        const run = startRun(home, home, port, 5, "van611clean");
        const ended = await run.done;
        assert.equal(ended.code, 0);
        const runJson = JSON.parse(ended.stdout.trim().split("\n").pop());
        assert.equal(runJson.completeness, "complete");
        assert.equal(runJson.optics_status, "SUCCESS");
        assert.equal(runJson.scope, "hooks: node + /proc sampling");
      });
      const json = JSON.parse(cli(home, ["prove", "--run=van611clean", "--json"]).stdout);
      assert.equal(json.completeness.state, "complete");
      assert.equal(json.exit_code, 0);
      assert.equal(json.exit_signal, null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("VAN-611 run --json for a program with no hook attached", { skip: process.platform !== "linux" && "linux only" }, () => {
  test("a native program is /proc sampling only, completeness unknown, and not SUCCESS", () => {
    const home = mkdtempSync(join(tmpdir(), "van611-native-"));
    try {
      const r = cli(home, ["run", "--json", "sh", "-c", "exit 0"]);
      assert.equal(r.status, 0, r.stderr);
      const json = JSON.parse(r.stdout.trim().split("\n").pop());
      assert.equal(json.scope, "/proc sampling only");
      assert.equal(json.completeness, "unknown");
      assert.match(json.completeness_reason, /\/proc sampling only/);
      assert.equal(json.optics_status, "PARTIAL");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
