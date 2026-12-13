// VAN-581: a `vantio run` that records 0 calls says so once on stderr at exit,
// with the VANTIO_EXTRA_LLM_HOSTS hint. A run with calls, and a --json run, do not.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const SDK_PY = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const HINT = /0 calls recorded\. Only known AI hosts are recorded by default\. To add hosts, set VANTIO_EXTRA_LLM_HOSTS=/g;
const HAS_PYTHON = spawnSync("python3", ["-c", "pass"]).status === 0;

let server;
let base;
let work;

function runCli(args, env = {}) {
  const home = mkdtempSync(join(work, "home-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      cwd: work,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        VANTIO_HOME: join(home, ".vantio"),
        VANTIO_TELEMETRY_DISABLED: "1",
        TARGET_URL: `${base}/v1/chat/completions`,
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function hintCount(text) {
  return (text.match(HINT) || []).length;
}

before(async () => {
  work = mkdtempSync(join(tmpdir(), "vantio-van581-"));
  writeFileSync(join(work, "agent.mjs"),
    "const r = await fetch(process.env.TARGET_URL, { method: 'POST', body: '{}' });\n" +
    "console.log('status', r.status);\n");
  // A launcher that makes no call itself, like npx or tsx: the call happens in
  // a child Node process that does not own the run record.
  writeFileSync(join(work, "launcher.mjs"),
    "import { spawnSync } from 'node:child_process';\n" +
    "const r = spawnSync(process.execPath, ['agent.mjs'], { stdio: 'inherit' });\n" +
    "process.exit(r.status ?? 1);\n");
  writeFileSync(join(work, "agent.py"),
    "import os, urllib.request\n" +
    "req = urllib.request.Request(os.environ['TARGET_URL'], data=b'{}')\n" +
    "print('status', urllib.request.urlopen(req, timeout=5).status)\n");
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  rmSync(work, { recursive: true, force: true });
});

describe("VAN-581 zero-call hint, Node", () => {
  test("a zero-call Node run prints the hint once on stderr", async () => {
    const { code, stdout, stderr } = await runCli(["run", "node", "agent.mjs"]);
    assert.equal(code, 0);
    assert.match(stdout, /status 200/);
    assert.equal(hintCount(stderr), 1, stderr);
    assert.equal(hintCount(stdout), 0);
  });

  test("negative: a Node run with a recorded call prints no hint", async () => {
    const { code, stderr } = await runCli(["run", "node", "agent.mjs"], { VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1" });
    assert.equal(code, 0);
    assert.match(stderr, /Run Summary/);
    assert.equal(hintCount(stderr), 0, stderr);
  });

  test("negative: a call recorded only in a child Node process prints no hint", async () => {
    const { code, stderr } = await runCli(["run", "node", "launcher.mjs"], { VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1" });
    assert.equal(code, 0);
    assert.match(stderr, /Run Summary/);
    assert.equal(hintCount(stderr), 0, stderr);
  });

  test("negative: --json prints no hint on a zero-call Node run", async () => {
    const { code, stdout, stderr } = await runCli(["run", "--json", "node", "agent.mjs"]);
    assert.equal(code, 0);
    assert.equal(hintCount(stderr), 0, stderr);
    assert.equal(hintCount(stdout), 0);
  });
});

describe("VAN-581 zero-call hint, Python", { skip: !HAS_PYTHON && "python3 not on PATH" }, () => {
  test("a zero-call Python run prints the hint once on stderr", async () => {
    const { code, stdout, stderr } = await runCli(["run", "python3", "agent.py"], { PYTHONPATH: SDK_PY });
    assert.equal(code, 0);
    assert.match(stdout, /status 200/);
    assert.equal(hintCount(stderr), 1, stderr);
  });

  test("negative: a Python run with a recorded call prints no hint", async () => {
    const { code, stderr } = await runCli(["run", "python3", "agent.py"], {
      PYTHONPATH: SDK_PY,
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
    });
    assert.equal(code, 0);
    assert.equal(hintCount(stderr), 0, stderr);
  });

  test("negative: --json prints no hint on a zero-call Python run", async () => {
    const { code, stderr } = await runCli(["run", "--json", "python3", "agent.py"], { PYTHONPATH: SDK_PY });
    assert.equal(code, 0);
    assert.equal(hintCount(stderr), 0, stderr);
  });

  test("negative: without the SDK only the install warning prints, not the hint", async () => {
    const { code, stderr } = await runCli(["run", "python3", "agent.py"]);
    assert.equal(code, 0);
    assert.match(stderr, /needs vantio-agent-sdk/);
    assert.equal(hintCount(stderr), 0, stderr);
  });
});

describe("VAN-581 VANTIO_EXTRA_LLM_HOSTS in help", () => {
  test("vantio run --help documents VANTIO_EXTRA_LLM_HOSTS and exits 0", async () => {
    const { code, stdout } = await runCli(["run", "--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /VANTIO_EXTRA_LLM_HOSTS=host1,host2/);
    assert.doesNotMatch(stdout, /--audit/);
  });

  test("vantio --help documents VANTIO_EXTRA_LLM_HOSTS", async () => {
    const { code, stdout } = await runCli(["--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /VANTIO_EXTRA_LLM_HOSTS/);
  });
});
