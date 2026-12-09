// VAN-588: one `--json` shape for every command. snake_case keys, `host` for
// the destination host of a call, `schema` on every document, one status
// vocabulary, and stdout that carries only JSON.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { CLI_SCHEMA, SCHEMA_STATUS, VOCABULARY } = require("../bin/optics-cx.cjs");
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "..", "bin", "vantio.js");

const TRACE_A = "0xa5885a5885a5885a";
const TRACE_B = "0xb5885b5885b5885b";
const EXPORT_SCHEMA_V2 = "vantio.optics.export.v2";

function runCli(args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function writeRun(runs, traceId, calls) {
  const now = Date.now();
  const counted = calls.filter((c) => c.hostname);
  writeFileSync(join(runs, `${traceId}.json`), JSON.stringify({
    vantio_run_log: "1",
    trace_id: traceId,
    program: "agent.js",
    origin: "real",
    system_hostname: hostname(),
    pid: 42,
    runtime: "node",
    cli_version: "0.3.27",
    started_at: new Date(now - 5000).toISOString(),
    generated_at: new Date(now).toISOString(),
    duration_ms: 5000,
    exit_code: 0,
    calls,
    summary: {
      total_calls: counted.length,
      total_bytes: counted.reduce((a, c) => a + (c.bytes || 0), 0),
      calls_without_host: calls.length - counted.length,
    },
  }));
}

function fixtureHome() {
  const home = mkdtempSync(join(tmpdir(), "vantio-van588-json-"));
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true });
  const now = Date.now();
  const calls = [
    { hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/chat/completions", bytes: 120, status: 200, ts: new Date(now - 3000).toISOString(), mediation: "node_http" },
    { hostname: "api.anthropic.com", provider: "anthropic", method: "POST", path: "/v1/messages", bytes: 80, status: 500, ts: new Date(now - 2000).toISOString(), mediation: "node_http" },
    { hostname: null, method: "POST", path: "/x", bytes: 5, status: 200, ts: new Date(now - 1000).toISOString() },
  ];
  writeRun(runs, TRACE_A, calls);
  writeRun(runs, TRACE_B, calls.slice(0, 1));
  const allowlist = join(home, "allow.json");
  writeFileSync(allowlist, JSON.stringify({ schema: "vantio.optics.allowlist.v1", destinations: ["api.openai.com"] }));
  return { home, allowlist };
}

const VOCAB = new Set(VOCABULARY);
// `schema_status` and `http_status` are not status tokens.
const NOT_TOKENS = new Set(["schema_status", "http_status"]);

// Walks one `--json` document and returns every problem found.
function shapeProblems(doc) {
  const problems = [];
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return ["not a JSON object"];
  if (doc.schema !== CLI_SCHEMA) problems.push(`schema is ${JSON.stringify(doc.schema)}`);
  if (doc.schema_status !== SCHEMA_STATUS) problems.push("schema_status missing");
  if (typeof doc.command !== "string") problems.push("command missing");
  if (Object.keys(doc)[0] !== "schema") problems.push("schema is not the first key");
  (function walk(value, path, top) {
    if (Array.isArray(value)) { value.forEach((item, i) => walk(item, `${path}[${i}]`, false)); return; }
    if (!value || typeof value !== "object") return;
    for (const [key, item] of Object.entries(value)) {
      const at = `${path}.${key}`;
      // The allowlist echo keeps the allowlist file's own keys.
      if (key === "allowlist") continue;
      if (!/^[a-z][a-z0-9_]*$/.test(key)) problems.push(`${at}: key is not snake_case`);
      if (key === "hostname" || key === "destination") problems.push(`${at}: use host or system_hostname`);
      if (key === "schema" && !top) problems.push(`${at}: nested schema`);
      if (key.endsWith("_status") && !NOT_TOKENS.has(key) && item !== null && !VOCAB.has(item)) {
        problems.push(`${at}: ${JSON.stringify(item)} is not in the status vocabulary`);
      }
      if (key === "host" && item !== null && typeof item !== "string") problems.push(`${at}: host is not a string`);
      walk(item, at, false);
    }
  })(doc, "", true);
  return problems;
}

function parseOnly(stdout) {
  // stdout must be exactly one JSON document.
  return JSON.parse(stdout);
}

describe("VAN-588: every --json command prints the one shape", () => {
  let fx;
  before(() => { fx = fixtureHome(); });
  after(() => rmSync(fx.home, { recursive: true, force: true }));

  const cases = () => [
    ["demo", "--json"],
    ["status", "--json"],
    ["discover", "--json", "--since=30d"],
    ["prove", "--json", `--run=${TRACE_A}`],
    ["search", "openai", "--json"],
    ["search", "--run", TRACE_A, "--json"],
    ["tail", "--json", `--run=${TRACE_A}`],
    ["diff", TRACE_A, TRACE_B, "--json"],
    ["coverage", "--json"],
    ["coverage", "--json", `--allowlist=${fx.allowlist}`],
    ["destinations", "--json", "--dry-run"],
    ["export", `--jsonl=${join(fx.home, "out.jsonl")}`, "--json", "--dry-run"],
    ["export", `--jsonl=${join(fx.home, "out.jsonl")}`, "--json"],
  ];

  test("each document validates", async () => {
    for (const args of cases()) {
      const { code, stdout, stderr } = await runCli(args, { HOME: fx.home });
      assert.equal(code, 0, `${args.join(" ")}: ${stderr}`);
      const doc = parseOnly(stdout);
      assert.deepEqual(shapeProblems(doc), [], args.join(" "));
      assert.equal(doc.command, args[0]);
    }
  });

  test("calls carry host, http_status, optics_status and application_status", async () => {
    for (const args of [["prove", "--json", `--run=${TRACE_A}`], ["tail", "--json", `--run=${TRACE_A}`], ["search", "--run", TRACE_A, "--json"]]) {
      const doc = parseOnly((await runCli(args, { HOME: fx.home })).stdout);
      const hosts = doc.calls.map((c) => c.host);
      assert.deepEqual(hosts, ["api.openai.com", "api.anthropic.com", null], args.join(" "));
      assert.deepEqual(doc.calls.map((c) => c.http_status), [200, 500, 200]);
      assert.deepEqual(doc.calls.map((c) => c.application_status), ["SUCCESS", "APPLICATION_ERROR", "SUCCESS"]);
      // A call with a known host is SUCCESS. A call with no known host is
      // SUCCESS or NOT_OBSERVED, depending on the VAN-394 rule in this tree.
      assert.ok(doc.calls.filter((c) => c.host).every((c) => c.optics_status === "SUCCESS"));
      assert.ok(["SUCCESS", "NOT_OBSERVED"].includes(doc.calls[2].optics_status));
      assert.equal(doc.application_status, "PARTIAL");
    }
  });

  test("coverage and destinations: host is the call host, system_hostname is the machine", async () => {
    // A fresh home: an export in another test marks destinations as seen.
    const own = fixtureHome();
    try {
      const coverage = parseOnly((await runCli(["coverage", "--json"], { HOME: own.home })).stdout);
      assert.equal(typeof coverage.system.system_hostname, "string");
      const hosts = coverage.connections.map((c) => c.host);
      assert.ok(hosts.includes("api.openai.com"));
      const dest = parseOnly((await runCli(["destinations", "--json", "--dry-run"], { HOME: own.home })).stdout);
      assert.ok(dest.alerts.length > 0);
      assert.ok(dest.alerts.every((a) => typeof a.host === "string" && !("destination" in a)));
    } finally {
      rmSync(own.home, { recursive: true, force: true });
    }
  });

  test("export --json names the event schema in event_schema", async () => {
    const doc = parseOnly((await runCli(["export", `--jsonl=${join(fx.home, "o2.jsonl")}`, "--json", "--dry-run"], { HOME: fx.home })).stdout);
    assert.equal(doc.event_schema, EXPORT_SCHEMA_V2);
  });

  test("negative: the allowlist echo keeps the allowlist file's keys", async () => {
    const doc = parseOnly((await runCli(["coverage", "--json", `--allowlist=${fx.allowlist}`], { HOME: fx.home })).stdout);
    assert.deepEqual(doc.allowlist.destinations, ["api.openai.com"]);
  });

  test("negative: text output keeps its labels", async () => {
    const tail = await runCli(["tail", `--run=${TRACE_A}`], { HOME: fx.home });
    assert.equal(tail.code, 0);
    assert.match(tail.stdout, /api\.openai\.com/);
    assert.match(tail.stdout, /Successful/);
    assert.throws(() => JSON.parse(tail.stdout));
    const search = await runCli(["search", "anthropic"], { HOME: fx.home });
    assert.match(search.stdout, /api\.anthropic\.com/);
    assert.match(search.stdout, /Application error/);
    const md = await runCli(["prove", `--run=${TRACE_A}`, "--format=md"], { HOME: fx.home });
    assert.match(md.stdout, /api\.openai\.com/);
  });

  test("negative: run files on disk keep hostname", async () => {
    const before = JSON.parse(readFileSync(join(fx.home, ".vantio", "runs", `${TRACE_A}.json`), "utf8"));
    await runCli(["prove", "--json", `--run=${TRACE_A}`], { HOME: fx.home });
    const after = JSON.parse(readFileSync(join(fx.home, ".vantio", "runs", `${TRACE_A}.json`), "utf8"));
    assert.deepEqual(after, before);
    assert.equal(after.calls[0].hostname, "api.openai.com");
    const demo = mkdtempSync(join(tmpdir(), "vantio-van588-demo-"));
    try {
      await runCli(["demo", "--json"], { HOME: demo });
      const dir = join(demo, ".vantio", "runs");
      const record = JSON.parse(readFileSync(join(dir, readdirSync(dir)[0]), "utf8"));
      assert.equal(record.calls[0].hostname, "optics-demo.invalid");
      assert.equal("host" in record.calls[0], false);
    } finally {
      rmSync(demo, { recursive: true, force: true });
    }
  });

  test("negative: the old key names are gone from every document", async () => {
    for (const args of cases()) {
      const { stdout } = await runCli(args, { HOME: fx.home });
      assert.doesNotMatch(stdout, /"(opticsStatus|applicationStatus|httpStatus|hostname|destination)"/, args.join(" "));
    }
  });
});

describe("VAN-588: export lines use export.v2", () => {
  test("jsonl lines have host and SUCCESS, not destination and OBSERVED", async () => {
    const fx = fixtureHome();
    try {
      const { code, stdout, stderr } = await runCli(["export", "--jsonl=-"], { HOME: fx.home });
      assert.equal(code, 0, stderr);
      const lines = stdout.split("\n").filter(Boolean).map((line) => JSON.parse(line));
      assert.ok(lines.length > 0);
      for (const line of lines) {
        assert.equal(line.schema, EXPORT_SCHEMA_V2);
        assert.equal("destination" in line, false);
        assert.ok("host" in line && "tool" in line);
        if (!line.no_host) {
          assert.equal(typeof line.host, "string");
          assert.equal(line.optics_status, "SUCCESS");
        }
        assert.notEqual(line.optics_status, "OBSERVED");
        for (const key of Object.keys(line)) assert.match(key, /^[a-z][a-z0-9_]*$/);
      }
      assert.ok(lines.some((line) => line.host === "api.openai.com"));
      assert.match(stderr, /Exported \d+ event\(s\) to jsonl/);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });

  test("negative: with a file sink the status line stays on stdout", async () => {
    const fx = fixtureHome();
    try {
      const out = join(fx.home, "events.jsonl");
      const { code, stdout } = await runCli(["export", `--jsonl=${out}`], { HOME: fx.home });
      assert.equal(code, 0);
      assert.match(stdout, /^Exported \d+ event\(s\) to jsonl\.\n$/);
      const first = JSON.parse(readFileSync(out, "utf8").split("\n")[0]);
      assert.equal(first.schema, EXPORT_SCHEMA_V2);
    } finally {
      rmSync(fx.home, { recursive: true, force: true });
    }
  });
});

describe("VAN-588: run --json keeps stdout for JSON only", () => {
  const NOISY = [
    "console.log('child stdout line 1');",
    "console.log('{\"looks\": \"like json\"}');",
    "process.stdout.write('no newline at the end');",
    "console.error('child stderr line');",
    "process.exitCode = 3;",
  ].join(" ");

  test("stdout parses as one JSON document with a noisy child", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van588-run-"));
    try {
      const { code, stdout, stderr } = await runCli(["run", "--json", process.execPath, "-e", NOISY], { HOME: home });
      assert.equal(code, 3);
      const doc = parseOnly(stdout);
      assert.deepEqual(shapeProblems(doc), []);
      assert.equal(doc.command, "run");
      assert.equal(doc.exit_code, 3);
      assert.match(doc.trace_id, /^0x/);
      assert.match(stderr, /child stdout line 1/);
      assert.match(stderr, /like json/);
      assert.match(stderr, /no newline at the end/);
      assert.match(stderr, /child stderr line/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("a non-Node program's stdout goes to stderr too", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van588-run-"));
    try {
      const { code, stdout, stderr } = await runCli(["run", "--json", "sh", "-c", "echo plain-shell-output"], { HOME: home });
      assert.equal(code, 0);
      assert.equal(parseOnly(stdout).command, "run");
      assert.match(stderr, /plain-shell-output/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: without --json the program's stdout stays on stdout", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van588-run-"));
    try {
      const { code, stdout, stderr } = await runCli(["run", process.execPath, "-e", NOISY], { HOME: home });
      assert.equal(code, 3);
      assert.match(stdout, /child stdout line 1/);
      assert.doesNotMatch(stderr, /child stdout line 1/);
      assert.match(stderr, /child stderr line/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("VAN-588: the shape checker itself", () => {
  test("negative: it rejects each old shape", () => {
    const base = { schema: CLI_SCHEMA, schema_status: SCHEMA_STATUS, command: "x" };
    assert.deepEqual(shapeProblems(base), []);
    assert.notDeepEqual(shapeProblems({ schema_status: SCHEMA_STATUS, command: "x" }), []);
    assert.notDeepEqual(shapeProblems({ ...base, opticsStatus: "SUCCESS" }), []);
    assert.notDeepEqual(shapeProblems({ ...base, calls: [{ hostname: "a" }] }), []);
    assert.notDeepEqual(shapeProblems({ ...base, alerts: [{ destination: "a" }] }), []);
    assert.notDeepEqual(shapeProblems({ ...base, alerts: [{ schema: "v1" }] }), []);
    assert.notDeepEqual(shapeProblems({ ...base, optics_status: "MADE_UP" }), []);
  });
});
