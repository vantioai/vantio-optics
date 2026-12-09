// VAN-589: `vantio run python` prints the same live block and Run Summary as
// Node, its record carries bytes, cli_version and duration, `prove` and `diff`
// read missing fields as unknown, and `vantio status` labels SDKs that are not
// installed and suggests the demo only before a real run.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const CLI_VERSION = require("../package.json").version;
const PY_SDK_DIR = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const HAS_PYTHON = existsSync(join(PY_SDK_DIR, "vantio", "__init__.py"))
  && spawnSync("python3", ["--version"], { encoding: "utf8" }).status === 0;

function baseEnv(home, extra = {}) {
  const env = { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" };
  return Object.assign(env, extra);
}

function runCli(args, env, cwd) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env, cwd });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

async function withServer(fn) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json", "content-length": "11" });
      res.end('{"ok":true}');
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await fn(`http://127.0.0.1:${server.address().port}`);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

function pythonAgent(dir) {
  const file = join(dir, "agent.py");
  writeFileSync(file, `import sys, urllib.request
urllib.request.urlopen(urllib.request.Request(sys.argv[1] + "/v1/chat/completions", data=b'{"m":1}'), timeout=5).read()
`);
  return file;
}

function onlyRun(home) {
  const dir = join(home, ".vantio", "runs");
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  assert.equal(files.length, 1, files.join(","));
  return JSON.parse(readFileSync(join(dir, files[0]), "utf8"));
}

function writeRun(home, name, log) {
  const dir = join(home, ".vantio", "runs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${name}.json`), JSON.stringify(log));
}

// A Python record as main wrote it before VAN-589: no bytes, no cli_version, no duration.
function legacyPythonRun(trace) {
  return {
    vantio_run_log: "1",
    schema_version: 2,
    trace_id: trace,
    runtime: "python",
    started_at: "2026-12-08T00:00:00+00:00",
    generated_at: "2026-12-08T00:00:01+00:00",
    calls: [{ hostname: "127.0.0.1", status: 200, ok: true, method: "POST", path: "/v1/x" }],
    summary: { total_calls: 1, calls_without_host: 0, hosts: ["127.0.0.1"] },
  };
}

function nodeRun(trace, bytes) {
  return {
    vantio_run_log: "1",
    schema_version: 2,
    trace_id: trace,
    pid: 4242,
    started_at: "2026-12-08T00:00:00.000Z",
    generated_at: "2026-12-08T00:00:01.000Z",
    duration_ms: 1000,
    cli_version: CLI_VERSION,
    calls: [{ hostname: "127.0.0.1", status: 200, ok: true, bytes }],
    summary: { total_calls: 1, total_bytes: bytes, hosts: ["127.0.0.1"] },
  };
}

describe("VAN-589 vantio run python", { skip: !HAS_PYTHON && "python3 or the SDK tree is missing" }, () => {
  test("prints Node's live block and Run Summary, and the record has bytes, cli_version and duration", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-py-"));
    try {
      const agent = pythonAgent(home);
      const { code, stderr } = await withServer((url) => runCli(["run", "python3", agent, url], baseEnv(home, {
        PYTHONPATH: PY_SDK_DIR,
        VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      })));
      assert.equal(code, 0, stderr);
      assert.match(stderr, /\[ ∅ VANTIO \] Optics status: Successful\n  Application outcome: Successful\n  http_status: 200\n  host:     127\.0\.0\.1/);
      assert.match(stderr, /  bytes:    11\n/);
      assert.match(stderr, /\[ ∅ VANTIO \] Run Summary\n  LLM calls:    1\n  Hosts:        127\.0\.0\.1\n  Total bytes:  11\n  Duration:     \d+\.\ds/);
      const log = onlyRun(home);
      assert.equal(log.cli_version, CLI_VERSION);
      assert.equal(typeof log.duration_ms, "number");
      assert.equal(log.calls[0].bytes, 11);
      assert.equal(log.calls[0].request_bytes, 7);
      assert.equal(log.summary.total_bytes, 11);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--json prints observation and run_summary JSON on stderr, no text block", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-pyjson-"));
    try {
      const agent = pythonAgent(home);
      const { code, stderr } = await withServer((url) => runCli(["run", "--json", "python3", agent, url], baseEnv(home, {
        PYTHONPATH: PY_SDK_DIR,
        VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      })));
      assert.equal(code, 0, stderr);
      const events = stderr.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l).event);
      assert.deepEqual(events, ["observation", "run_summary"]);
      assert.doesNotMatch(stderr, /Run Summary|Optics status:/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: a run with no in-scope call prints no live block and no summary", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-pynone-"));
    try {
      const agent = pythonAgent(home);
      const { code, stderr } = await withServer((url) => runCli(["run", "--summary", "python3", agent, url], baseEnv(home, {
        PYTHONPATH: PY_SDK_DIR,
      })));
      assert.equal(code, 0, stderr);
      assert.doesNotMatch(stderr, /Run Summary|Optics status:/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("VAN-589 prove reads missing fields as unknown", () => {
  test("a record with no cli_version, duration or bytes shows unknown, not v—", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-prove-"));
    try {
      writeRun(home, "0xpy589", legacyPythonRun("0xpy589"));
      const md = await runCli(["prove", "--run=0xpy589", "--format=md"], baseEnv(home), home);
      assert.equal(md.code, 0, md.stderr);
      assert.doesNotMatch(md.stdout, /v—/);
      assert.match(md.stdout, /^CLI unknown\.$/m);
      assert.match(md.stdout, /\| CLI version \| `@vantio\/cli unknown` \|/);
      assert.match(md.stdout, /\| Duration \| `unknown` \|/);
      assert.match(md.stdout, /\| Total bytes \| unknown \|/);
      const json = await runCli(["prove", "--run=0xpy589", "--json"], baseEnv(home), home);
      assert.equal(json.code, 0, json.stderr);
      assert.equal(JSON.parse(json.stdout).summary.total_bytes, null);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: a record that has the fields still shows them", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-prove-node-"));
    try {
      writeRun(home, "0xnode589", nodeRun("0xnode589", 44));
      const md = await runCli(["prove", "--run=0xnode589", "--format=md"], baseEnv(home), home);
      assert.equal(md.code, 0, md.stderr);
      assert.match(md.stdout, new RegExp(`\\| CLI version \\| \`@vantio/cli v${CLI_VERSION.replace(/\./g, "\\.")}\` \\|`));
      assert.match(md.stdout, /\| Duration \| `1,000 ms` \|/);
      assert.match(md.stdout, /\| Total bytes \| 44 \|/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("VAN-589 diff does not count an unknown size as a byte change", () => {
  test("a run with no byte count gives an unknown delta, not bytes -44", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-diff-"));
    try {
      writeRun(home, "0xaaa589", nodeRun("0xaaa589", 44));
      writeRun(home, "0xbbb589", legacyPythonRun("0xbbb589"));
      const text = await runCli(["diff", "0xaaa589", "0xbbb589"], baseEnv(home));
      assert.equal(text.code, 0, text.stderr);
      assert.doesNotMatch(text.stdout, /bytes -44/);
      assert.match(text.stdout, /B  0xbbb589  ·  1 call\(s\)  ·  unknown bytes/);
      assert.match(text.stdout, /Δ  calls \+0  ·  bytes unknown/);
      assert.match(text.stdout, /No host-level differences/);
      const json = JSON.parse((await runCli(["diff", "0xaaa589", "0xbbb589", "--json"], baseEnv(home))).stdout);
      assert.equal(json.delta_bytes, null);
      assert.deepEqual(json.hosts_changed, []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: two runs with known sizes still report the real delta", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-diff-known-"));
    try {
      writeRun(home, "0xaaa589", nodeRun("0xaaa589", 44));
      writeRun(home, "0xbbb589", nodeRun("0xbbb589", 10));
      const json = JSON.parse((await runCli(["diff", "0xaaa589", "0xbbb589", "--json"], baseEnv(home))).stdout);
      assert.equal(json.delta_bytes, -34);
      const text = await runCli(["diff", "0xaaa589", "0xbbb589"], baseEnv(home));
      assert.match(text.stdout, /bytes -34/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("VAN-589 vantio status", () => {
  test("an SDK that does not resolve here is 'not installed here', and a new install is told to run the demo", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-status-"));
    try {
      const res = await runCli(["status"], baseEnv(home), home);
      assert.equal(res.code, 0, res.stderr);
      assert.match(res.stdout, /^  openai  not installed here$/m);
      assert.doesNotMatch(res.stdout, /Unsupported/);
      assert.match(res.stdout, /Next: vantio demo\n$/);
      const json = JSON.parse((await runCli(["status", "--json"], baseEnv(home), home)).stdout);
      assert.equal(json.sdks.find((s) => s.name === "openai").installed, false);
      // The JSON token is unchanged for existing readers.
      assert.equal(json.sdks.find((s) => s.name === "openai").optics_status, "UNSUPPORTED");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: an SDK that resolves here keeps its status label", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-status-sdk-"));
    try {
      const pkg = join(home, "node_modules", "openai");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "openai", version: "0.0.0", main: "index.js" }));
      writeFileSync(join(pkg, "index.js"), "module.exports = {};\n");
      writeFileSync(join(home, "package.json"), "{}\n");
      const res = await runCli(["status"], baseEnv(home), home);
      assert.match(res.stdout, /^  openai  Successful$/m);
      assert.match(res.stdout, /^  cohere-ai  not installed here$/m);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("the demo hint stays after a demo, and changes once a real run exists", async () => {
    const home = mkdtempSync(join(tmpdir(), "van589-status-next-"));
    try {
      const demo = await runCli(["demo"], baseEnv(home), home);
      assert.equal(demo.code, 0, demo.stderr);
      let res = await runCli(["status"], baseEnv(home), home);
      assert.match(res.stdout, /Next: vantio demo\n$/);
      writeRun(home, "0xreal589", nodeRun("0xreal589", 44));
      res = await runCli(["status"], baseEnv(home), home);
      assert.match(res.stdout, /Next: vantio prove --list\n$/);
      assert.doesNotMatch(res.stdout, /Next: vantio demo/);
      const json = JSON.parse((await runCli(["status", "--json"], baseEnv(home), home)).stdout);
      assert.equal(json.runs.count, 2);
      assert.equal(json.runs.real_count, 1);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
