// VAN-237: a run whose run log cannot be written must not look recorded.
// The interceptor leaves the program's exit code alone, prints a warning and
// no Run Summary or `vantio prove` hint. `vantio run` keeps a non-zero code
// from the program and turns a clean exit into 1. `vantio status` follows the
// VAN-404 rule for a bad run file: report printed, one stderr line, exit 2.
//
// The write is made to fail with a regular file where the runs folder should
// be, so mkdir fails for every user, root included.
import { test, describe, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const INTERCEPTOR_PATH = join(__dirname, "..", "bin", "interceptor.cjs");

// One observed call to the local target, then exit with AGENT_EXIT.
const AGENT = `
(async () => {
  const res = await fetch(process.env.TARGET_URL, { method: "POST", body: "{}" });
  await res.text();
  process.stdout.write("agent-output-ok\\n");
  process.exitCode = Number(process.env.AGENT_EXIT || 0);
})();
`;

function spawnCollect(argv, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, argv, {
      env: { PATH: process.env.PATH, VANTIO_TELEMETRY_DISABLED: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 30000);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

const runCli = (args, env) => spawnCollect([CLI_PATH, ...args], env);
const runHooked = (env) => spawnCollect(["--require", INTERCEPTOR_PATH, "-e", AGENT], env);

function jsonLines(text) {
  return text.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l));
}

describe("a failed run-log write", () => {
  let server;
  let targetUrl;
  let root;
  let home;

  before(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end("{}"));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    targetUrl = `http://127.0.0.1:${server.address().port}/v1/chat`;
  });

  after(async () => {
    if (typeof server.closeAllConnections === "function") server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "vantio-van237-"));
    home = join(root, "home");
    mkdirSync(home);
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function brokenHome() {
    const vhome = join(root, "broken");
    mkdirSync(vhome);
    writeFileSync(join(vhome, "runs"), "not a folder");
    return vhome;
  }

  function agentEnv(vhome, extra = {}) {
    return {
      HOME: home, VANTIO_HOME: vhome, TARGET_URL: targetUrl,
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", ...extra,
    };
  }

  describe("interceptor", () => {
    test("keeps the program's exit code, warns, and prints no summary or prove hint", async () => {
      for (const code of ["0", "3"]) {
        const out = await runHooked(agentEnv(brokenHome(), { VANTIO_SUMMARY: "1", AGENT_EXIT: code }));
        assert.match(out.stdout, /agent-output-ok/);
        assert.equal(out.code, Number(code), out.stderr);
        assert.doesNotMatch(out.stderr, /Run Summary/);
        assert.doesNotMatch(out.stderr, /vantio prove` to export/);
        assert.match(out.stderr, /Warning: the run log was NOT written to .*broken[\\/]runs/);
        assert.match(out.stderr, /`vantio prove` will not find it/);
        rmSync(join(root, "broken"), { recursive: true, force: true });
      }
    });

    test("--json mode: run_log_error event, no run_summary event", async () => {
      const out = await runHooked(agentEnv(brokenHome(), { VANTIO_JSON: "1" }));
      assert.equal(out.code, 0, out.stderr);
      const events = jsonLines(out.stderr);
      assert.ok(events.some((e) => e.event === "run_log_error" && e.opticsStatus === "OPTICS_ERROR"), out.stderr);
      assert.ok(!events.some((e) => e.event === "run_summary"), out.stderr);
    });

    test("negative: a good write prints the summary and the prove hint", async () => {
      const vhome = join(root, "good");
      const out = await runHooked(agentEnv(vhome, { VANTIO_SUMMARY: "1" }));
      assert.equal(out.code, 0, out.stderr);
      assert.match(out.stderr, /Run Summary/);
      assert.match(out.stderr, /vantio prove` to export/);
      assert.doesNotMatch(out.stderr, /NOT written/);
      assert.equal(readdirSync(join(vhome, "runs")).filter((f) => f.endsWith(".json")).length, 1);
    });
  });

  describe("vantio run", () => {
    test("Node program: no summary, a warning, and a clean exit becomes 1", async () => {
      const out = await runCli(["run", "--summary", "node", "-e", AGENT], agentEnv(brokenHome()));
      assert.match(out.stdout, /agent-output-ok/, "the program itself still ran");
      assert.doesNotMatch(out.stderr, /Run Summary/);
      assert.doesNotMatch(out.stderr, /vantio prove` to export/);
      assert.match(out.stderr, /vantio run: could not write the run record/);
      assert.equal(out.code, 1);
    });

    test("non-Node program: a clean exit becomes 1, a failure code is kept", async () => {
      const zero = await runCli(["run", "sh", "-c", "echo shell-ok"], agentEnv(brokenHome()));
      assert.match(zero.stdout, /shell-ok/);
      assert.match(zero.stderr, /vantio run: could not write the run record/);
      assert.match(zero.stderr, /`vantio prove` will not find it/);
      assert.equal(zero.code, 1);
      const three = await runCli(["run", "sh", "-c", "exit 3"], agentEnv(join(root, "broken")));
      assert.equal(three.code, 3);
    });

    test("the program's own failure code is kept", async () => {
      const out = await runCli(["run", "node", "-e", AGENT], agentEnv(brokenHome(), { AGENT_EXIT: "3" }));
      assert.match(out.stdout, /agent-output-ok/);
      assert.equal(out.code, 3);
    });

    test("--json reports OPTICS_ERROR and keeps exit_code as the program's code", async () => {
      const out = await runCli(["run", "--json", "node", "-e", AGENT], agentEnv(brokenHome()));
      assert.equal(out.code, 1);
      const result = JSON.parse(out.stdout.trim().split("\n").pop());
      assert.equal(result.command, "run");
      assert.equal(result.exit_code, 0);
      assert.equal(result.opticsStatus, "OPTICS_ERROR");
      assert.ok(!jsonLines(out.stderr).some((e) => e.event === "run_summary"), out.stderr);
    });

    test("negative: a good write prints the summary and exits 0", async () => {
      const vhome = join(root, "good");
      const out = await runCli(["run", "--summary", "node", "-e", AGENT], agentEnv(vhome));
      assert.equal(out.code, 0, out.stderr);
      assert.match(out.stderr, /Run Summary/);
      assert.match(out.stderr, /vantio prove/);
      assert.doesNotMatch(out.stderr, /NOT written|could not write/);
      const json = await runCli(["run", "--json", "sh", "-c", "true"], agentEnv(vhome));
      assert.equal(json.code, 0, json.stderr);
      assert.equal(JSON.parse(json.stdout.trim().split("\n").pop()).opticsStatus, "SUCCESS");
    });
  });
});

describe("vantio status exit code", () => {
  let root;

  beforeEach(() => { root = mkdtempSync(join(tmpdir(), "vantio-van237-status-")); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  function goodRun(runs, id) {
    writeFileSync(join(runs, `${id}.json`), JSON.stringify({
      vantio_run_log: "1", trace_id: id, started_at: "2026-12-01T00:00:00.000Z", calls: [],
    }));
  }

  test("a corrupt run file: report printed, one skipped line, exit 2", async () => {
    const runs = join(root, "home", ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    goodRun(runs, "0xgood");
    writeFileSync(join(runs, "0xbad.json"), "{ not json");
    const env = { HOME: join(root, "home") };

    const json = await runCli(["status", "--json"], env);
    assert.equal(json.code, 2, json.stderr);
    const body = JSON.parse(json.stdout);
    assert.equal(body.runs.opticsStatus, "OPTICS_ERROR");
    assert.equal(body.runs.count, 1, "the good run is still counted");
    const skipped = json.stderr.split("\n").filter((l) => l.startsWith("vantio status: skipped "));
    assert.equal(skipped.length, 1, json.stderr);
    assert.match(skipped[0], /0xbad\.json: /);

    const text = await runCli(["status"], env);
    assert.equal(text.code, 2, text.stderr);
    assert.match(text.stdout, /Run logs:/);
  });

  test("a run file name with control characters stays on one line", async () => {
    const runs = join(root, "home", ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    writeFileSync(join(runs, "a\u001b[2Jb.json"), "{ not json");
    const out = await runCli(["status"], { HOME: join(root, "home") });
    assert.equal(out.code, 2, out.stderr);
    assert.ok(!out.stderr.includes("\u001b"), JSON.stringify(out.stderr));
    assert.match(out.stderr, /skipped .*a\?\[2Jb\.json/);
  });

  test("negative: readable runs, or no data yet, exit 0 with no warning", async () => {
    const env = { HOME: join(root, "home") };
    const empty = await runCli(["status", "--json"], env);
    assert.equal(empty.code, 0, empty.stderr);
    const runs = join(root, "home", ".vantio", "runs");
    mkdirSync(runs, { recursive: true });
    goodRun(runs, "0xgood");
    const good = await runCli(["status", "--json"], env);
    assert.equal(good.code, 0, good.stderr);
    assert.equal(JSON.parse(good.stdout).runs.opticsStatus, "SUCCESS");
    assert.doesNotMatch(good.stderr, /skipped/);
  });

  test("help documents exit 2", async () => {
    const help = await runCli(["status", "--help"], {});
    assert.equal(help.code, 0);
    assert.match(help.stdout, /Exit status: 0 completed\. 1 bad arguments\. 2 the report was printed/);
  });
});
