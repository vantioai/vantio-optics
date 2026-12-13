// VAN-600 (full product test, run 2): views that roll a run up never read
// SUCCESS for a run whose record is partial or unknown, for example a program
// ended by SIGKILL. The prove Summary row reads Partial with prove's
// completeness wording, discover counts those runs, and `vantio run` in human
// mode prints one final line. A normal complete run is unchanged.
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
const KILLED_REASON = "program ended by SIGKILL; calls made after the hook's last write are not in the record";

function record(trace, fields) {
  return Object.assign({
    vantio_run_log: "1",
    trace_id: trace,
    program: "agent",
    started_at: "2026-12-12T00:00:00.000Z",
    generated_at: new Date().toISOString(),
    calls: [{ hostname: "llm.example.test", status: 200, bytes: 1, action: "OBSERVED", ts: "2026-12-12T00:00:00.500Z" }],
    summary: { total_calls: 1, total_bytes: 1, calls_without_host: 0, hosts: ["llm.example.test"] },
  }, REAL, fields);
}

function home(records) {
  const dir = mkdtempSync(join(tmpdir(), "van600-agg-"));
  mkdirSync(join(dir, ".vantio", "runs"), { recursive: true });
  for (const r of records) writeFileSync(join(dir, ".vantio", "runs", `${r.trace_id}.json`), JSON.stringify(r));
  return dir;
}

function env(h, extra = {}) {
  return Object.assign({ PATH: process.env.PATH, HOME: h, VANTIO_TELEMETRY_DISABLED: "1" }, extra);
}

function cli(h, args) {
  const r = spawnSync(process.execPath, [CLI_PATH, ...args], { env: env(h), encoding: "utf8", timeout: 60000 });
  assert.equal(r.status, 0, `vantio ${args.join(" ")}: ${r.stderr}`);
  return r;
}

const killed = () => record("0x600killed", { exit_code: null, exit_signal: "SIGKILL" });
const clean = () => record("0x600clean", { exit_code: 0, exit_signal: null });

describe("VAN-600 summary status rule", () => {
  test("SUCCESS becomes PARTIAL unless the record is complete; other tokens are kept", () => {
    assert.equal(ORIGIN.summaryOpticsStatus("SUCCESS", { state: "complete" }), "SUCCESS");
    assert.equal(ORIGIN.summaryOpticsStatus("SUCCESS", { state: "unknown", reason: KILLED_REASON }), "PARTIAL");
    assert.equal(ORIGIN.summaryOpticsStatus("SUCCESS", { state: "partial" }), "PARTIAL");
    assert.equal(ORIGIN.summaryOpticsStatus("NOT_OBSERVED", { state: "unknown" }), "NOT_OBSERVED");
    assert.equal(ORIGIN.completenessLine({ state: "complete" }), null);
    assert.equal(ORIGIN.completenessLine({ state: "unknown", reason: KILLED_REASON }), `Completeness: unknown (${KILLED_REASON})`);
  });
});

describe("VAN-600 prove Summary row", () => {
  test("a SIGKILL run reads Partial with the completeness wording, never Successful", () => {
    const h = home([killed()]);
    try {
      const md = cli(h, ["prove", "--run=0x600killed", "--format=md"]).stdout;
      const row = md.split("\n").find((l) => l.startsWith("| Optics status |"));
      assert.equal(row, `| Optics status | Partial: completeness unknown (${KILLED_REASON}) |`);
      assert.doesNotMatch(md, /\| Optics status \| Successful/);
      const out = join(h, "r.html");
      cli(h, ["prove", "--run=0x600killed", "--format=html", `--out=${out}`]);
      const html = readFileSync(out, "utf8");
      assert.match(html, /<div class="metric-value">Partial<\/div><div class="metric-label">Optics status<\/div>/);
      const json = JSON.parse(cli(h, ["prove", "--run=0x600killed", "--json"]).stdout);
      assert.equal(json.optics_status, "PARTIAL");
      assert.equal(json.summary.optics_status, "PARTIAL");
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("negative: a complete run still reads Successful", () => {
    const h = home([clean()]);
    try {
      const md = cli(h, ["prove", "--run=0x600clean", "--format=md"]).stdout;
      assert.match(md, /\n\| Optics status \| Successful \|\n/);
      const out = join(h, "r.html");
      cli(h, ["prove", "--run=0x600clean", "--format=html", `--out=${out}`]);
      assert.match(readFileSync(out, "utf8"), /<div class="metric-value">Successful<\/div><div class="metric-label">Optics status<\/div>/);
      const json = JSON.parse(cli(h, ["prove", "--run=0x600clean", "--json"]).stdout);
      assert.equal(json.optics_status, "SUCCESS");
      assert.equal(json.summary.optics_status, "SUCCESS");
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });
});

describe("VAN-600 discover counts runs that are not complete", () => {
  test("--json counts the SIGKILL run and reads PARTIAL; text prints one count line", () => {
    const h = home([clean(), killed()]);
    try {
      const json = JSON.parse(cli(h, ["discover", "--json"]).stdout);
      assert.equal(json.scanned_runs, 2);
      assert.equal(json.partial_runs, 0);
      assert.equal(json.completeness_unknown_runs, 1);
      assert.equal(json.signal_ended_runs, 1);
      assert.equal(json.optics_status, "PARTIAL");
      const text = cli(h, ["discover"]).stdout;
      assert.match(text, /1 run\(s\) with completeness partial \(0\) or unknown \(1\), 1 ended by a signal\. .*Optics status: Partial\./);
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("a record with calls left out counts as partial", () => {
    const h = home([record("0x600trunc", { exit_code: 0, truncated: true, calls_dropped: 3 })]);
    try {
      const json = JSON.parse(cli(h, ["discover", "--json"]).stdout);
      assert.equal(json.partial_runs, 1);
      assert.equal(json.signal_ended_runs, 0);
      assert.equal(json.optics_status, "PARTIAL");
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("negative: complete runs only read SUCCESS with zero counts and no extra line", () => {
    const h = home([clean(), record("0x600clean2", { exit_code: 3 })]);
    try {
      const json = JSON.parse(cli(h, ["discover", "--json"]).stdout);
      assert.equal(json.partial_runs, 0);
      assert.equal(json.completeness_unknown_runs, 0);
      assert.equal(json.signal_ended_runs, 0);
      assert.equal(json.optics_status, "SUCCESS");
      assert.doesNotMatch(cli(h, ["discover"]).stdout, /completeness/);
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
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

function startHumanRun(h, port, total) {
  const agent = join(h, "agent.mjs");
  writeFileSync(agent, AGENT);
  const pidFile = join(h, "pid");
  const child = spawn(process.execPath, [CLI_PATH, "run", "node", agent, String(port), pidFile, String(total)], {
    env: env(h, { VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", VANTIO_RUN_RECORD_INTERVAL_MS: "200" }),
  });
  let stderr = "";
  child.stdout.resume();
  child.stderr.on("data", (d) => { stderr += d; });
  const done = new Promise((resolve) => child.on("close", (code, signal) => resolve({ code, signal, stderr })));
  return { pidFile, done };
}

async function waitFor(check, ms) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 25));
  }
}

const plain = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

describe("VAN-600 vantio run human mode: one final line", { skip: process.platform === "win32" && "POSIX signals" }, () => {
  test("a program ended by SIGKILL ends with the completeness line", { timeout: 90000 }, async () => {
    const h = mkdtempSync(join(tmpdir(), "van600-run-kill-"));
    mkdirSync(join(h, ".vantio"), { recursive: true });
    try {
      await withStub(async (port, hits) => {
        const run = startHumanRun(h, port, 1000);
        await waitFor(() => existsSync(run.pidFile) && hits() >= 20, 30000);
        await new Promise((r) => setTimeout(r, 300));
        process.kill(Number(readFileSync(run.pidFile, "utf8")), "SIGKILL");
        const ended = await run.done;
        assert.equal(ended.signal, "SIGKILL");
        const lines = plain(ended.stderr).trim().split("\n");
        assert.equal(lines.at(-1), `[ ∅ VANTIO ] Completeness: unknown (${KILLED_REASON}). Optics status: Partial.`);
        assert.equal(lines.filter((l) => l.includes("Completeness:")).length, 1, "one line, once");
      });
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });

  test("negative: a program that finishes prints no completeness line", { timeout: 90000 }, async () => {
    const h = mkdtempSync(join(tmpdir(), "van600-run-clean-"));
    mkdirSync(join(h, ".vantio"), { recursive: true });
    try {
      await withStub(async (port) => {
        const ended = await startHumanRun(h, port, 3).done;
        assert.equal(ended.code, 0);
        assert.doesNotMatch(plain(ended.stderr), /Completeness:/);
      });
    } finally {
      rmSync(h, { recursive: true, force: true });
    }
  });
});
