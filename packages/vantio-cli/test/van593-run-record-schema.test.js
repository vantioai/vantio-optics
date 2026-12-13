// VAN-593: one frozen, versioned run-record schema (schemas/run-record.v3.json)
// for the Node and Python writers. Both write schema_version 3 and match it.
// Every reader skips a record that does not match, or is from a newer schema,
// with one stderr line (and a skipped_records count with --json), and the
// command exits 2 (VAN-404). A record with
// no schema_version, or a version below 3, is read as before.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const PKG = join(__dirname, "..");
const CLI_PATH = join(PKG, "bin", "vantio.js");
const CLI_VERSION = require("../package.json").version;
const SCHEMA_PATH = join(PKG, "schemas", "run-record.v3.json");
const MCP_DIR = join(PKG, "..", "vantio-optics-mcp");
const PY_SDK_DIR = join(PKG, "..", "vantio-agent-sdk-py");
const HAS_PYTHON = existsSync(join(PY_SDK_DIR, "vantio", "__init__.py"))
  && spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;
const SCRIPT = JSON.parse(readFileSync(join(__dirname, "fixtures", "van593-scripted-calls.json"), "utf8"));

const rr = require("../bin/run-record.cjs");

function baseEnv(home, extra = {}) {
  return Object.assign({ PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" }, extra);
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function withStub(fn) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const step = SCRIPT.calls.find((c) => c.path === req.url) || { status: 404, response: "" };
      res.writeHead(step.status, { "content-type": "application/json", "content-length": String(Buffer.byteLength(step.response)) });
      res.end(step.response);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

// The same scripted calls, one agent per runtime.
function nodeAgent(dir) {
  const file = join(dir, "agent.cjs");
  writeFileSync(file, `const http = require("node:http");
const script = ${JSON.stringify(SCRIPT.calls)};
const base = new URL(process.argv[2]);
(async () => {
  for (const step of script) {
    await new Promise((resolve) => {
      const req = http.request({ host: base.hostname, port: base.port, method: step.method, path: step.path }, (res) => { res.resume(); res.on("end", resolve); });
      req.on("error", resolve);
      req.end(step.body || undefined);
    });
  }
})();
`);
  return file;
}

function pythonAgent(dir) {
  const file = join(dir, "agent.py");
  writeFileSync(file, `import json, sys, urllib.request, urllib.error
script = json.loads(${JSON.stringify(JSON.stringify(SCRIPT.calls))})
for step in script:
    body = step["body"].encode() if step.get("body") else None
    req = urllib.request.Request(sys.argv[1] + step["path"], data=body, method=step["method"])
    try:
        urllib.request.urlopen(req, timeout=5).read()
    except urllib.error.HTTPError as exc:
        exc.read()
`);
  return file;
}

function onlyRun(home) {
  const dir = join(home, ".vantio", "runs");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1, files.join(","));
  return JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
}

function requiredKeys(schema) {
  return {
    envelope: [...schema.required].sort(),
    call: [...schema.$defs.call.required].sort(),
    summary: [...schema.$defs.summary.required].sort(),
  };
}

function presentRequired(record, schema) {
  const req = requiredKeys(schema);
  return {
    envelope: req.envelope.filter((k) => k in record),
    call: req.call.filter((k) => record.calls.every((c) => k in c)),
    summary: req.summary.filter((k) => k in record.summary),
  };
}

function undocumented(record, schema) {
  const out = new Set();
  for (const k of Object.keys(record)) if (!(k in schema.properties)) out.add(k);
  for (const c of record.calls) for (const k of Object.keys(c)) if (!(k in schema.$defs.call.properties)) out.add(`calls[].${k}`);
  for (const k of Object.keys(record.summary)) if (!(k in schema.$defs.summary.properties)) out.add(`summary.${k}`);
  return [...out];
}

async function recordFor(runtime, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), `van593-${runtime}-`));
  try {
    const agent = runtime === "node" ? nodeAgent(home) : pythonAgent(home);
    const cmd = runtime === "node" ? "node" : "python3";
    const res = await withStub((url) => runCli(["run", cmd, agent, url], baseEnv(home, {
      PYTHONPATH: PY_SDK_DIR,
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      ...extraEnv,
    })));
    assert.equal(res.code, 0, res.stderr);
    return onlyRun(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// A record that matches schema v3.
function v3Record(trace, extra = {}) {
  return Object.assign({
    vantio_run_log: "1",
    schema_version: 3,
    plane: "optics",
    data_note: "Metadata only. Prompts and completions are never stored.",
    trace_id: trace,
    program: "agent.js",
    system_hostname: "host",
    started_at: "2026-12-08T00:00:00.000Z",
    generated_at: "2026-12-08T00:00:01.000Z",
    duration_ms: 1000,
    cli_version: CLI_VERSION,
    calls: [{ hostname: "api.openai.com", provider: "openai", action: "OBSERVED", mediation: null, ts: "2026-12-08T00:00:00.500Z", method: "POST", path: "/v1/chat/completions", status: 200, ok: true, bytes: 42 }],
    summary: { total_calls: 1, total_bytes: 42, calls_without_host: 0, hosts: ["api.openai.com"] },
    residual: { note: "Metadata only." },
  }, extra);
}

describe("VAN-593 schema file and validator", () => {
  const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));

  test("draft 2020-12, schema_version 3, shipped in the CLI package, and the same bytes in optics-mcp and the Python package", () => {
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.deepEqual(schema.properties.schema_version, { const: 3, description: schema.properties.schema_version.description });
    assert.ok(schema.required.includes("schema_version"));
    assert.ok(require("../package.json").files.includes("schemas/*.json"));
    const bytes = readFileSync(SCHEMA_PATH);
    assert.deepEqual(readFileSync(join(MCP_DIR, "schemas", "run-record.v3.json")), bytes);
    assert.deepEqual(readFileSync(join(PY_SDK_DIR, "vantio", "schemas", "run-record.v3.json")), bytes);
  });

  test("classifies valid, legacy, invalid and newer records; optics-mcp's copy agrees", async () => {
    const mcp = await import(pathToFileURL(join(MCP_DIR, "src", "run-record.js")).href);
    const noVersion = v3Record("0xlegacy0");
    delete noVersion.schema_version;
    delete noVersion.residual;
    const missingTrace = v3Record("0xbad");
    delete missingTrace.trace_id;
    const cases = [
      [v3Record("0xok"), "valid"],
      [v3Record("0xrunning", { run_state: "running", update_interval_ms: 5000 }), "valid"],
      [v3Record("0xextra", { future_field: { any: "thing" } }), "valid"],
      [noVersion, "legacy"],
      [{ vantio_run_log: "1", schema_version: 2, calls: [] }, "legacy"],
      [missingTrace, "invalid"],
      [v3Record("0xbadtype", { duration_ms: "1s" }), "invalid"],
      [v3Record("0xbadcall", { calls: [{ hostname: "h", provider: "p", action: "OBSERVED", mediation: null, ts: null, bytes: -1 }] }), "invalid"],
      [v3Record("0xbadsum", { summary: { total_calls: 1, hosts: [] } }), "invalid"],
      [v3Record("0xstr", { schema_version: "3" }), "invalid"],
      [v3Record("0xnew", { schema_version: 4 }), "newer"],
      [{ hello: "world" }, "other"],
      [[1, 2], "other"],
    ];
    for (const [record, kind] of cases) {
      assert.equal(rr.classifyRunRecord(record).kind, kind, JSON.stringify(record).slice(0, 120));
      assert.equal(mcp.classifyRunRecord(record).kind, kind, `mcp: ${JSON.stringify(record).slice(0, 120)}`);
    }
    assert.match(rr.classifyRunRecord(missingTrace).reason, /\$\.trace_id: missing/);
    assert.match(rr.classifyRunRecord(v3Record("0xnew", { schema_version: 4 })).reason, /schema_version 4 is newer than this reader \(3\)/);
  });
});

describe("VAN-593 shared fixture: Node and Python write the same schema", { skip: !HAS_PYTHON && "python3 or the SDK tree is missing" }, () => {
  test("the same scripted calls through both runtimes give records that match schema v3 with the same required fields", async () => {
    const schema = rr.RUN_RECORD_SCHEMA;
    const node = await recordFor("node");
    const py = await recordFor("python");
    for (const [name, rec] of [["node", node], ["python", py]]) {
      assert.equal(rec.schema_version, 3, name);
      assert.equal(rr.validateRunRecord(rec), null, `${name}: ${rr.validateRunRecord(rec)}`);
      assert.deepEqual(rr.classifyRunRecord(rec), { kind: "valid", version: 3 }, name);
      // Every field a writer writes is documented in the schema.
      assert.deepEqual(undocumented(rec, schema), [], name);
      assert.deepEqual(presentRequired(rec, schema), requiredKeys(schema), name);
      // The same calls, in the same order.
      assert.deepEqual(rec.calls.map((c) => [c.method, c.path, c.status]), SCRIPT.calls.map((c) => [c.method, c.path, c.status]), name);
      assert.equal(rec.summary.total_calls, SCRIPT.calls.length, name);
      assert.equal(rec.cli_version, CLI_VERSION, name);
    }
  });
});

// VAN-611: the keys #109 (origin, scope, truncated), #114 (calls_deferred,
// journal_lines_dropped) and VAN-590 (calls_limit, calls_dropped) added are in
// the schema, for every writer and for a truncated record too.
describe("VAN-611 schema v3 minor 1 lists every key the writers write", () => {
  const schema = rr.RUN_RECORD_SCHEMA;
  const MINOR_1 = ["origin", "scope", "truncated", "calls_limit", "calls_dropped", "calls_deferred", "journal_lines_dropped"];

  test("the schema names the minor 1 keys and says minor 1", () => {
    assert.ok(schema["x-vantio-schema-minor"] >= 1, "minor 1 or later");
    for (const key of MINOR_1) assert.ok(key in schema.properties, key);
    for (const key of MINOR_1) assert.ok(!schema.required.includes(key), `${key} stays optional`);
  });

  test("a truncated Node and Python record is documented and valid", { skip: !HAS_PYTHON && "python3 or the SDK tree is missing" }, async () => {
    for (const runtime of ["node", "python"]) {
      const rec = await recordFor(runtime, { VANTIO_RUN_RECORD_MAX_CALLS: "1" });
      assert.equal(rec.truncated, true, runtime);
      assert.equal(rec.calls_limit, 1, runtime);
      assert.ok(rec.calls_dropped > 0, runtime);
      assert.equal(rec.origin, "real", runtime);
      assert.equal(rr.validateRunRecord(rec), null, `${runtime}: ${rr.validateRunRecord(rec)}`);
      assert.deepEqual(undocumented(rec, schema), [], runtime);
    }
  });

  test("the vantio demo record and a /proc-only vantio run record are documented and valid", async () => {
    const home = mkdtempSync(join(tmpdir(), "van611-writers-"));
    try {
      const demo = await runCli(["demo"], baseEnv(home));
      assert.equal(demo.code, 0, demo.stderr);
      const proc = await runCli(["run", "sh", "-c", "exit 0"], baseEnv(home, { VANTIO_TRACE_ID: "van611proc" }));
      assert.equal(proc.code, 0, proc.stderr);
      const dir = join(home, ".vantio", "runs");
      const recs = readdirSync(dir).filter((f) => f.endsWith(".json")).map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")));
      assert.deepEqual(recs.map((r) => r.origin).sort(), ["demo", "real"]);
      for (const rec of recs) {
        assert.equal(rr.validateRunRecord(rec), null, `${rec.origin}: ${rr.validateRunRecord(rec)}`);
        assert.deepEqual(undocumented(rec, schema), [], rec.origin);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: a key no writer writes is reported as undocumented", () => {
    assert.deepEqual(undocumented(v3Record("0xneg", { origin: "real", not_in_schema: 1 }), schema), ["not_in_schema"]);
  });
});

describe("VAN-593 readers", () => {
  function setup() {
    const home = mkdtempSync(join(tmpdir(), "van593-read-"));
    const dir = join(home, ".vantio", "runs");
    mkdirSync(dir, { recursive: true });
    const now = Date.now();
    const at = (ms) => new Date(now - ms).toISOString();
    const put = (name, rec) => writeFileSync(join(dir, `${name}.json`), JSON.stringify(rec));
    put("0xvalid3", v3Record("0xvalid3", { started_at: at(60000), generated_at: at(50000) }));
    const legacy = v3Record("0xlegacy0", { started_at: at(40000), generated_at: at(30000) });
    delete legacy.schema_version;
    delete legacy.residual;
    delete legacy.cli_version;
    put("0xlegacy0", legacy);
    // Newest two: one that does not match v3, one from a newer schema.
    const bad = v3Record("0xinvalid3", { started_at: at(20000), generated_at: at(10000) });
    delete bad.summary;
    put("0xinvalid3", bad);
    put("0xnewer4", v3Record("0xnewer4", { schema_version: 4, started_at: at(5000), generated_at: at(1000) }));
    return { home, dir };
  }
  const skippedLines = (stderr) => stderr.split("\n").filter((l) => / skipped .*\.json: /.test(l));

  test("prove --list, discover, search, coverage and export read valid and legacy records and skip the rest with one line each", async () => {
    const { home } = setup();
    try {
      const env = baseEnv(home);
      const list = await runCli(["prove", "--list"], env);
      // VAN-404 (Zach, Dec 3): anything skipped is exit 2.
      assert.equal(list.code, 2, list.stderr);
      assert.match(list.stdout, /0xvalid3/);
      assert.match(list.stdout, /0xlegacy0/);
      assert.doesNotMatch(list.stdout, /0xinvalid3|0xnewer4/);
      assert.match(list.stdout, /2 run log\(s\)/);
      const lines = skippedLines(list.stderr);
      assert.equal(lines.length, 2, list.stderr);
      assert.ok(lines.some((l) => /^vantio prove: skipped .*0xinvalid3\.json: does not match run-record schema v3: \$\.summary: missing$/.test(l)), list.stderr);
      assert.ok(lines.some((l) => /^vantio prove: skipped .*0xnewer4\.json: schema_version 4 is newer than this reader \(3\); update @vantio\/cli$/.test(l)), list.stderr);

      const disc = await runCli(["discover"], env);
      assert.equal(disc.code, 2, disc.stderr);
      assert.match(disc.stdout, /Scanned 2 run log\(s\)/);
      assert.equal(skippedLines(disc.stderr).length, 2, disc.stderr);
      const discJson = await runCli(["discover", "--json"], env);
      assert.equal(discJson.code, 2, discJson.stderr);
      const dj = JSON.parse(discJson.stdout);
      assert.equal(dj.scanned_runs, 2);
      assert.equal(dj.skipped_records, 2);
      // VAN-404: the line goes to stderr with --json too.
      assert.equal(skippedLines(discJson.stderr).length, 2);

      const search = await runCli(["search", "openai", "--json"], env);
      assert.equal(search.code, 2, search.stderr);
      const sj = JSON.parse(search.stdout);
      assert.equal(sj.matches, 2);
      assert.equal(sj.skipped_records, 2);
      const searchText = await runCli(["search", "openai"], env);
      assert.equal(skippedLines(searchText.stderr).length, 2, searchText.stderr);

      const cov = await runCli(["coverage", "--json"], env);
      assert.equal(cov.code, 2, cov.stderr);
      assert.equal(JSON.parse(cov.stdout).skipped_records, 2);
      const covText = await runCli(["coverage"], env);
      assert.equal(covText.code, 2, covText.stderr);
      assert.equal(skippedLines(covText.stderr).length, 2, covText.stderr);

      const exp = await runCli(["export", `--jsonl=${join(home, "out.jsonl")}`, "--dry-run", "--json"], env);
      assert.equal(exp.code, 2, exp.stderr);
      assert.equal(JSON.parse(exp.stdout).skipped_records, 2);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("prove, tail and diff with no run picked use the newest readable record", async () => {
    const { home } = setup();
    try {
      const env = baseEnv(home);
      const prove = await runCli(["prove", "--format=md"], env);
      assert.equal(prove.code, 2, prove.stderr);
      assert.match(prove.stderr, /Using most recent run log: .*0xlegacy0\.json/);
      assert.equal(skippedLines(prove.stderr).length, 2, prove.stderr);
      const tail = await runCli(["tail", "--json"], env);
      assert.equal(tail.code, 2, tail.stderr);
      assert.equal(JSON.parse(tail.stdout).trace_id, "0xlegacy0");
      const diff = await runCli(["diff", "0xvalid3", "0xlegacy0", "--json"], env);
      assert.equal(diff.code, 0, diff.stderr);
      assert.equal(JSON.parse(diff.stdout).delta_calls, 0);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a record picked by id that does not match, or is newer, exits 1 with one line and no stack trace", async () => {
    const { home } = setup();
    try {
      const env = baseEnv(home);
      for (const args of [
        ["prove", "--run=0xinvalid3", "--format=md"],
        ["prove", "--run=0xnewer4", "--json"],
        ["tail", "--run=0xinvalid3"],
        ["search", "x", "--run=0xnewer4"],
        ["diff", "0xvalid3", "0xinvalid3"],
      ]) {
        const res = await runCli(args, env);
        assert.equal(res.code, 1, `${args.join(" ")}: ${res.stderr}`);
        assert.equal(res.stderr.trim().split("\n").length, 1, `${args.join(" ")}: ${res.stderr}`);
        assert.match(res.stderr, new RegExp(`^vantio ${args[0]}: skipped .*\\.json: `), args.join(" "));
        assert.doesNotMatch(res.stderr, /\n\s+at /);
        assert.equal(res.stdout, "", args.join(" "));
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a demo record and a `vantio run` record of a program with no runtime hook match schema v3", async () => {
    const home = mkdtempSync(join(tmpdir(), "van593-demo-"));
    try {
      const demo = await runCli(["demo"], baseEnv(home));
      assert.equal(demo.code, 0, demo.stderr);
      const wrapped = await runCli(["run", "sh", "-c", "true"], baseEnv(home));
      assert.equal(wrapped.code, 0, wrapped.stderr);
      const dir = join(home, ".vantio", "runs");
      const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
      assert.equal(files.length, 2, files.join(","));
      for (const f of files) {
        const rec = JSON.parse(readFileSync(join(dir, f), "utf8"));
        assert.deepEqual(rr.classifyRunRecord(rec), { kind: "valid", version: 3 }, `${f}: ${rr.validateRunRecord(rec)}`);
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a legacy record that `vantio run` finishes keeps its version", async () => {
    const { recordWrappedRun } = require("../bin/optics-features.cjs");
    const home = mkdtempSync(join(tmpdir(), "van593-merge-"));
    const saved = { HOME: process.env.HOME, VANTIO_HOME: process.env.VANTIO_HOME };
    try {
      process.env.HOME = home;
      process.env.VANTIO_HOME = join(home, ".vantio");
      const dir = join(home, ".vantio", "runs");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "0xpy2.json"), JSON.stringify({ vantio_run_log: "1", schema_version: 2, trace_id: "0xpy2", runtime: "python", calls: [], summary: { total_calls: 0, hosts: [] } }));
      const { log } = recordWrappedRun({ traceId: "0xpy2", pid: 1, ppid: 0, program: "python3", processes: [], connections: [], exitCode: 0 });
      assert.equal(log.schema_version, 2);
      assert.equal(rr.classifyRunRecord(log).kind, "legacy");
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      rmSync(home, { recursive: true, force: true });
    }
  });
});

// VAN-594: the W3C ids the writers add for OTLP export are minor 2.
describe("VAN-594 schema v3 minor 2 names the W3C ids", () => {
  const schema = rr.RUN_RECORD_SCHEMA;
  test("otel, calls[].span_id and calls[].otel_parent are optional minor 2 fields", () => {
    assert.equal(schema["x-vantio-schema-minor"], 2);
    assert.ok("otel" in schema.properties);
    assert.ok(!schema.required.includes("otel"));
    for (const key of ["span_id", "otel_parent"]) {
      assert.ok(key in schema.$defs.call.properties, key);
      assert.ok(!schema.$defs.call.required.includes(key), key);
    }
    // A 3.1 record without them still matches.
    assert.equal(rr.validateRunRecord(v3Record("0xminor1")), null);
  });
});
