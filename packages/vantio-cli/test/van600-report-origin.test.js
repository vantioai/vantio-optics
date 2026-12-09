// VAN-600: the run report says what it is (origin, scope, completeness,
// unsigned), no record never reads as "nothing happened", and a record of
// unknown origin stays unknown and stays out of export unless asked.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const ORIGIN = require("../bin/optics-origin.cjs");
const PY_SDK_DIR = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const MCP_RUNS_PATH = join(__dirname, "..", "..", "vantio-optics-mcp", "src", "runs.js");
const HAS_PYTHON = existsSync(join(PY_SDK_DIR, "vantio", "__init__.py"))
  && spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
const WATCHED = "llm.example.test";
const plain = (text) => text.replace(/\x1b\[[0-9;]*m/g, "");

function standInBin() {
  const dir = mkdtempSync(join(tmpdir(), "van600-bin-"));
  writeFileSync(join(dir, "curl"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(dir, "curl"), 0o755);
  return dir;
}
const BIN = standInBin();

function cli(home, args, extraEnv, expectStatus = 0) {
  const run = spawnSync(process.execPath, [CLI_PATH, ...args], {
    env: {
      PATH: `${BIN}:${process.env.PATH}`,
      HOME: home,
      VANTIO_EXTRA_LLM_HOSTS: WATCHED,
      VANTIO_TELEMETRY_DISABLED: "1",
      ...(HAS_PYTHON ? { PYTHONPATH: PY_SDK_DIR } : {}),
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: 60000,
  });
  if (expectStatus != null) assert.equal(run.status, expectStatus, `vantio ${args.join(" ")}: ${run.stderr}`);
  return { stdout: run.stdout, stderr: plain(run.stderr), status: run.status };
}

function home() {
  const dir = mkdtempSync(join(tmpdir(), "van600-home-"));
  mkdirSync(join(dir, ".vantio", "runs"), { recursive: true });
  return dir;
}

const CALL = {
  hostname: WATCHED, provider: "openai", method: "POST", path: "/v1/x",
  status: 200, bytes: 10, ts: "2026-12-09T00:00:01.000Z", action: "OBSERVED",
};

function record(trace, fields) {
  return Object.assign({
    vantio_run_log: "1",
    schema_version: 2,
    plane: "optics",
    trace_id: trace,
    program: "agent",
    started_at: "2026-12-09T00:00:00.000Z",
    generated_at: new Date().toISOString(),
    calls: [CALL],
    summary: { total_calls: 1, total_bytes: 10, calls_without_host: 0, hosts: [WATCHED] },
  }, fields);
}

function write(h, log) {
  writeFileSync(join(h, ".vantio", "runs", `${log.trace_id}.json`), JSON.stringify(log));
}

const REAL = { origin: "real", scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: true }, truncated: false };

describe("VAN-600 origin, scope and completeness rules", () => {
  test("explicit origin wins; the old demo shape is demo; anything else is unknown", () => {
    assert.equal(ORIGIN.runOrigin(record("a", { origin: "real" })), "real");
    assert.equal(ORIGIN.runOrigin(record("a", { origin: "demo" })), "demo");
    const oldDemo = record("a", { program: "vantio-demo", calls: [Object.assign({}, CALL, { hostname: "optics-demo.invalid" })] });
    assert.equal(ORIGIN.runOrigin(oldDemo), "demo");
  });

  test("negative: no origin, an unrecognised origin, or a demo name with a real host is unknown, never real", () => {
    assert.equal(ORIGIN.runOrigin(record("a", {})), "unknown");
    assert.equal(ORIGIN.runOrigin(record("a", { origin: "production" })), "unknown");
    assert.equal(ORIGIN.runOrigin(record("a", { origin: true })), "unknown");
    assert.equal(ORIGIN.runOrigin(record("a", { program: "vantio-demo" })), "unknown");
    assert.equal(ORIGIN.runOrigin(null), "unknown");
  });

  test("partial when truncated, dropped or deferred; unknown when the record does not say or is still running", () => {
    // VAN-611: an unknown origin never reads complete, so these records say real.
    const at = (fields) => ORIGIN.reportCompleteness(record("a", Object.assign({ origin: "real" }, fields))).state;
    assert.equal(at({ truncated: false }), "complete");
    assert.equal(at({ truncated: true }), "partial");
    assert.equal(at({ truncated: false, calls_dropped: 3 }), "partial");
    assert.equal(at({ truncated: false, calls_deferred: 2 }), "partial");
    assert.equal(at({}), "unknown");
    assert.equal(at({ truncated: false, run_state: "running" }), "unknown");
    // Negative: zero or junk counts are not partial.
    assert.equal(at({ truncated: false, calls_dropped: 0, calls_deferred: -1 }), "complete");
    assert.equal(at({ truncated: "yes" }), "unknown");
  });

  test("scope: /proc sampling is the only source only when no runtime hook was attached", () => {
    const procOnly = ORIGIN.reportScope({ scope: { runtimes: [], hooks: [], proc_sampling: true } });
    assert.equal(procOnly.proc_sampling_only, true);
    const withNode = ORIGIN.reportScope({ scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: true } });
    assert.equal(withNode.proc_sampling_only, false);
    // Negative: a record with no scope says nothing, so every scope field is unknown (null).
    const legacy = ORIGIN.reportScope({ calls: [] });
    assert.deepEqual(legacy, { runtimes: null, hooks: null, proc_sampling: null, proc_sampling_only: null });
  });
});

describe("VAN-600 prove output says what the record is, in every format", () => {
  for (const [name, fields, origin, completeness] of [
    ["real", REAL, "real", "complete"],
    ["legacy", {}, "unknown", "unknown"],
    ["partial", Object.assign({}, REAL, { truncated: true, calls_limit: 1, calls_dropped: 4 }), "real", "partial"],
  ]) {
    test(`${name}: md, html and json state title, origin, scope, completeness and unsigned`, () => {
      const h = home();
      const trace = `0x600${name}`;
      write(h, record(trace, fields));
      const md = cli(h, ["prove", `--run=${trace}`, "--format=md"]).stdout;
      assert.match(md, /^# Optics observation report$/m);
      assert.match(md, new RegExp(`\\| Origin \\| ${origin} `));
      assert.match(md, new RegExp(`\\| Completeness \\| ${completeness}`));
      assert.match(md, /\| Runtimes attached \| /);
      assert.match(md, /\| \/proc sampling was the only source \| /);
      assert.match(md, /\| Signature \| unsigned \|/);
      const out = join(h, "r.html");
      cli(h, ["prove", `--run=${trace}`, "--format=html", `--out=${out}`]);
      const html = readFileSync(out, "utf8");
      assert.match(html, /<h1>Optics observation report<\/h1>/);
      assert.match(html, new RegExp(`<dt>Origin</dt>  <dd>${origin} `));
      assert.match(html, new RegExp(`<dt>Completeness</dt>  <dd>${completeness}`));
      assert.match(html, /<dt>Signature<\/dt>  <dd>unsigned<\/dd>/);
      const json = JSON.parse(cli(h, ["prove", `--run=${trace}`, "--json"]).stdout);
      assert.equal(json.title, "Optics observation report");
      assert.equal(json.command, "prove", "the command name is unchanged");
      assert.equal(json.origin, origin);
      assert.equal(json.completeness.state, completeness);
      assert.equal(json.signed, false);
      assert.ok("proc_sampling_only" in json.scope);
      if (name === "partial") {
        assert.equal(json.completeness.calls_dropped, 4);
        assert.match(md, /partial \(truncated: yes, dropped: 4, deferred: 0\)/);
      }
      // Negative: nothing reads an unknown record as real.
      if (origin === "unknown") {
        assert.doesNotMatch(md, /\| Origin \| real/);
        assert.doesNotMatch(html, /<dd>real /);
      }
    });
  }

  test("a demo record from vantio demo says demo", () => {
    const h = home();
    const demo = JSON.parse(cli(h, ["demo", "--json"]).stdout);
    const json = JSON.parse(cli(h, ["prove", `--run=${demo.trace_id}`, "--json"]).stdout);
    assert.equal(json.origin, "demo");
    assert.equal(json.completeness.state, "complete");
    const file = JSON.parse(readFileSync(join(h, ".vantio", "runs", `${demo.trace_id}.json`), "utf8"));
    assert.equal(file.origin, "demo");
  });
});

describe("VAN-600 no record never reads as nothing happened", () => {
  test("a zero-call record: md, html and json say no supported calls were recorded", () => {
    const h = home();
    const trace = "0x600zero";
    write(h, record(trace, Object.assign({}, REAL, { calls: [], summary: { total_calls: 0, total_bytes: 0, calls_without_host: 0, hosts: [] } })));
    const md = cli(h, ["prove", `--run=${trace}`, "--format=md"]).stdout;
    assert.match(md, /No supported calls were recorded\. A path with no record was not observed\. It was not blocked/);
    const out = join(h, "z.html");
    cli(h, ["prove", `--run=${trace}`, "--format=html", `--out=${out}`]);
    assert.match(readFileSync(out, "utf8"), /No supported calls were recorded\./);
    const json = JSON.parse(cli(h, ["prove", `--run=${trace}`, "--json"]).stdout);
    assert.equal(json.summary.note, "No supported calls were recorded.");
    const tail = cli(h, ["tail", `--run=${trace}`]).stdout;
    assert.match(tail, /No supported calls were recorded\./);
    for (const text of [md, tail]) {
      assert.doesNotMatch(text, /nothing happened|No calls recorded in this run log|No LLM calls recorded/i);
    }
  });

  test("vantio run node with no call prints the zero-call line; run --json says NOT_OBSERVED with the note", () => {
    const h = home();
    const out = cli(h, ["run", "node", "-e", "1"], { VANTIO_TRACE_ID: "van600-node-zero" });
    assert.match(out.stderr, /\[ ∅ VANTIO \] No supported calls were recorded\./);
    const json = JSON.parse(cli(h, ["run", "--json", "node", "-e", "1"], { VANTIO_TRACE_ID: "van600-node-zero-json" }).stdout);
    assert.equal(json.application_status, "NOT_OBSERVED");
    assert.equal(json.calls_recorded, 0);
    assert.equal(json.note, "No supported calls were recorded.");
    assert.equal(json.origin, "real");
  });

  test("vantio run python with no call prints the same line as Node", { skip: !HAS_PYTHON && "python3 or the SDK is missing" }, () => {
    const h = home();
    const out = cli(h, ["run", "python3", "-c", "pass"], { VANTIO_TRACE_ID: "van600-py-zero" });
    assert.match(out.stderr, /\[ ∅ VANTIO \] No supported calls were recorded\./);
    const file = JSON.parse(readFileSync(join(h, ".vantio", "runs", "van600-py-zero.json"), "utf8"));
    assert.deepEqual(file.scope.runtimes, ["python"], "the Python hook wrote a zero-call record, so scope is not /proc only");
    assert.equal(file.origin, "real");
  });

  test("Node and Python use the same zero-call sentence", () => {
    const py = readFileSync(join(PY_SDK_DIR, "vantio", "_outcome.py"), "utf8");
    const m = py.match(/^ZERO_CALLS_TEXT = "([^"]+)"$/m);
    assert.ok(m);
    assert.equal(m[1], ORIGIN.ZERO_CALLS_TEXT);
  });

  test("user-facing sources no longer carry the old wording", () => {
    const files = [
      join(__dirname, "..", "bin", "vantio.js"),
      join(__dirname, "..", "bin", "interceptor.cjs"),
      join(__dirname, "..", "bin", "optics-features.cjs"),
      MCP_RUNS_PATH,
      join(__dirname, "..", "..", "vantio-optics-mcp", "src", "server.js"),
      join(PY_SDK_DIR, "vantio", "_outcome.py"),
    ].filter((f) => existsSync(f));
    for (const f of files) {
      const text = readFileSync(f, "utf8");
      for (const bad of [/No calls recorded in this run log/, /No LLM calls recorded/, /auditor-ready/, /Run Proof/, /No supported AI call observed/, /summary\.errors \?\? 0/]) {
        assert.doesNotMatch(text, bad, `${f}: ${bad}`);
      }
    }
  });
});

describe("VAN-600 run --json reports a recorded call as recorded", () => {
  test("a recorded call reads SUCCESS with calls_recorded 1, not NOT_OBSERVED", () => {
    const h = home();
    const dir = mkdtempSync(join(tmpdir(), "van600-agent-"));
    const agent = join(dir, "agent.js");
    writeFileSync(agent, `require("node:child_process").spawnSync("curl", ["-d", "abcde", "https://${WATCHED}/v1/x"], { stdio: "ignore" });\n`);
    const json = JSON.parse(cli(h, ["run", "--json", "node", agent], { VANTIO_TRACE_ID: "van600-recorded" }).stdout);
    assert.equal(json.calls_recorded, 1);
    assert.notEqual(json.application_status, "NOT_OBSERVED");
    assert.equal(json.note, undefined);
    assert.equal(json.origin, "real");
    const file = JSON.parse(readFileSync(join(h, ".vantio", "runs", "van600-recorded.json"), "utf8"));
    assert.equal(file.origin, "real");
    assert.deepEqual(file.scope.runtimes, ["node"]);
    assert.equal(file.truncated, false);
  });

  test("negative: a program that is not Node or Python is /proc only and says so", { skip: process.platform !== "linux" && "linux only" }, () => {
    const h = home();
    cli(h, ["run", "true"], { VANTIO_TRACE_ID: "van600-proc" });
    const json = JSON.parse(cli(h, ["prove", "--run=van600-proc", "--json"]).stdout);
    assert.deepEqual(json.scope.runtimes, []);
    assert.equal(json.scope.proc_sampling_only, true);
    assert.equal(json.origin, "real");
  });
});

describe("VAN-600 export leaves demo and unknown-origin runs out by default", () => {
  function fixture() {
    const h = home();
    write(h, record("0x600real", REAL));
    write(h, record("0x600legacy", { calls: [Object.assign({}, CALL, { hostname: "legacy.example.test" })] }));
    write(h, record("0x600demo", { origin: "demo", calls: [Object.assign({}, CALL, { hostname: "optics-demo.invalid" })] }));
    return h;
  }
  const traces = (stdout) => new Set(stdout.split("\n").filter((l) => l.startsWith("{"))
    .map((l) => JSON.parse(l)).filter((e) => e.kind === "observation").map((e) => e.trace_id));

  test("default: only the real run is sent; stderr names what was left out", () => {
    const h = fixture();
    const out = cli(h, ["export", "--jsonl=-"]);
    assert.deepEqual([...traces(out.stdout)], ["0x600real"]);
    assert.match(out.stderr, /left out 1 demo run\(s\) and 1 run\(s\) of unknown origin/);
    const json = JSON.parse(cli(h, ["export", `--jsonl=${join(h, "o.jsonl")}`, "--json"]).stdout);
    assert.equal(json.demo_runs_skipped, 1);
    assert.equal(json.unknown_origin_runs_skipped, 1);
  });

  test("--include-unknown and --include-demo put them back", () => {
    const h = fixture();
    const both = traces(cli(h, ["export", "--jsonl=-", "--include-unknown", "--include-demo"]).stdout);
    assert.deepEqual([...both].sort(), ["0x600demo", "0x600legacy", "0x600real"]);
    const unknownOnly = traces(cli(h, ["export", "--jsonl=-", "--include-unknown"]).stdout);
    assert.ok(unknownOnly.has("0x600legacy"));
    assert.ok(!unknownOnly.has("0x600demo"), "negative: --include-unknown does not bring demo runs");
  });

  test("negative: local readers still list an unknown run (only outbound export filters)", () => {
    const h = fixture();
    const json = JSON.parse(cli(h, ["prove", "--run=0x600legacy", "--json"]).stdout);
    assert.equal(json.origin, "unknown");
  });
});

describe("VAN-600 MCP prove", { skip: !existsSync(MCP_RUNS_PATH) && "MCP package is not next to the CLI" }, () => {
  test("MCP rules match the CLI rules on the same cases", async () => {
    const mcp = await import(pathToFileURL(MCP_RUNS_PATH).href);
    const cases = [
      record("a", REAL), record("a", {}), record("a", { origin: "demo" }), record("a", { origin: "nope" }),
      record("a", { program: "vantio-demo", calls: [Object.assign({}, CALL, { hostname: "optics-demo.invalid" })] }),
      record("a", Object.assign({}, REAL, { calls_deferred: 2 })), record("a", { scope: { runtimes: [], proc_sampling: true }, truncated: false }),
      // VAN-611: a signal, a /proc-only real record, and a plain exit code.
      record("a", Object.assign({}, REAL, { exit_code: null, exit_signal: "SIGKILL" })),
      record("a", { origin: "real", scope: { runtimes: [], hooks: [], proc_sampling: true }, truncated: false, exit_code: 0, exit_signal: null }),
      record("a", Object.assign({}, REAL, { exit_code: 3 })),
    ];
    for (const log of cases) {
      const cliInfo = ORIGIN.describeRecord(log, Date.now());
      const mcpInfo = mcp.describeRecord(log, Date.now());
      assert.deepEqual(mcpInfo, cliInfo, JSON.stringify(log));
    }
    assert.equal(mcp.ZERO_CALLS_TEXT, ORIGIN.ZERO_CALLS_TEXT);
    assert.equal(mcp.REPORT_TITLE, ORIGIN.REPORT_TITLE);
    assert.equal(mcp.UNSIGNED_NOTE, ORIGIN.UNSIGNED_NOTE);
  });
});

describe("VAN-600 export --follow applies the same origin rule", () => {
  const live = (destination, origin) => JSON.stringify(Object.assign({
    schema: "vantio.optics.live.v1",
    kind: "observation",
    time: "2026-12-09T00:00:00.000Z",
    program: "agent",
    destination,
    trace_id: `0x600-${destination}`,
  }, origin ? { origin } : {}));

  async function follow(flags) {
    const h = home();
    const out = join(h, "follow.jsonl");
    writeFileSync(join(h, ".vantio", "live.jsonl"), "");
    const child = spawn(process.execPath, [CLI_PATH, "export", "--follow", `--jsonl=${out}`, ...flags], {
      env: { PATH: process.env.PATH, HOME: h, VANTIO_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    try {
      const ready = Date.now() + 10000;
      while (!stderr.includes("Following live events") && Date.now() < ready) await new Promise((r) => setTimeout(r, 50));
      appendFileSync(join(h, ".vantio", "live.jsonl"),
        `${live("real.example.test", "real")}\n${live("demo.example.test", "demo")}\n${live("legacy.example.test", null)}\n`);
      const deadline = Date.now() + 10000;
      const sent = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
      while (Date.now() < deadline && !(sent().includes("real.example.test") && (flags.length || stderr.includes("left out")))) {
        await new Promise((r) => setTimeout(r, 50));
      }
      return { sent: sent(), stderr };
    } finally {
      child.kill("SIGTERM");
      await new Promise((r) => child.once("close", r));
    }
  }

  test("default: only the real live event is sent; stderr names what was left out", async () => {
    const { sent, stderr } = await follow([]);
    assert.match(sent, /real\.example\.test/);
    assert.doesNotMatch(sent, /demo\.example\.test|legacy\.example\.test/);
    assert.match(stderr, /left out 1 demo event\(s\) and 1 event\(s\) of unknown origin/);
  });

  test("negative: --include-demo and --include-unknown send all three", async () => {
    const { sent } = await follow(["--include-demo", "--include-unknown"]);
    for (const host of ["real", "demo", "legacy"]) assert.match(sent, new RegExp(`${host}\\.example\\.test`));
  });
});

describe("VAN-600 report file name and list wording", () => {
  test("the default HTML file is vantio-observation-<id>.html, not vantio-proof-", () => {
    const h = home();
    write(h, record("0x600name", REAL));
    const cwd = mkdtempSync(join(tmpdir(), "van600-cwd-"));
    const run = spawnSync(process.execPath, [CLI_PATH, "prove", "--run=0x600name"], {
      cwd, env: { PATH: process.env.PATH, HOME: h }, encoding: "utf8",
    });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(existsSync(join(cwd, "vantio-observation-0x600name.html")));
    assert.ok(!existsSync(join(cwd, "vantio-proof-0x600name.html")));
    assert.match(run.stdout, /Optics observation report written to: vantio-observation-0x600name\.html/);
  });

  test("prove --list and prove help say observation report, not proof artifact", () => {
    const h = home();
    write(h, record("0x600list", REAL));
    const list = cli(h, ["prove", "--list"]).stdout;
    assert.match(list, /Optics observation report/);
    const help = cli(h, ["prove", "--help"]).stdout;
    for (const text of [list, help]) assert.doesNotMatch(text, /proof artifact|vantio-proof-/);
  });

  test("a recorded call's live line carries origin real", () => {
    const h = home();
    const dir = mkdtempSync(join(tmpdir(), "van600-agent-"));
    const agent = join(dir, "agent.js");
    writeFileSync(agent, `require("node:child_process").spawnSync("curl", ["-d", "abcde", "https://${WATCHED}/v1/x"], { stdio: "ignore" });\n`);
    cli(h, ["run", "node", agent], { VANTIO_TRACE_ID: "van600-live" });
    const lines = readFileSync(join(h, ".vantio", "live.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const mine = lines.filter((e) => e.trace_id === "van600-live");
    assert.ok(mine.length >= 1);
    assert.ok(mine.every((e) => e.origin === "real"), JSON.stringify(mine));
  });
});
