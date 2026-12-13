// VAN-641: what the CLI prints must match what the code does.
// - The VANTIO_API_KEY notice states only the check it performs.
// - The word "Successful" is never shown for an HTTP 4xx or 5xx response, a
//   reset connection, or a line printed before the response arrives. The
//   stored record and the JSON tokens are unchanged.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const INTERCEPTOR_PATH = join(__dirname, "..", "bin", "interceptor.cjs");
const optics = require("../bin/optics-cx.cjs");

const API_KEY_NOTICE = "[ ∅ VANTIO ] VANTIO_API_KEY is set. Optics call recording does not use or send it.";

function spawnCollect(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: process.env.PATH, VANTIO_TELEMETRY_DISABLED: "1", ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

// `vantio run node -e <script>` with a fresh home, so the run log can be read.
async function vantioRun(script, env = {}) {
  const home = mkdtempSync(join(tmpdir(), "vantio-van641-"));
  try {
    const out = await spawnCollect([CLI_PATH, "run", "node", "-e", script], {
      HOME: home,
      VANTIO_HOME: join(home, ".vantio"),
      VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
      ...env,
    });
    let calls = [];
    try {
      const runsDir = join(home, ".vantio", "runs");
      const files = readdirSync(runsDir).filter((f) => f.endsWith(".json"));
      if (files.length > 0) calls = JSON.parse(readFileSync(join(runsDir, files[0]), "utf8")).calls || [];
    } catch {
      // No run log: the assertions on calls say so.
    }
    return { ...out, calls };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const FETCH = `
fetch(process.env.TARGET_URL, { method: "POST", body: "{}" })
  .then((r) => r.text().then(() => process.stdout.write("status=" + r.status + "\\n")))
  .catch((e) => process.stdout.write("error=" + e.name + "\\n"));
`;

const HTTP_GET = `
const http = require("http");
http.get(process.env.TARGET_URL, (res) => { res.resume(); res.on("end", () => process.stdout.write("status=" + res.statusCode + "\\n")); })
  .on("error", (e) => process.stdout.write("error=" + (e.code || e.message) + "\\n"));
`;

describe("VANTIO_API_KEY notice", () => {
  test("states only that the variable is set, with no enforcement claim", async () => {
    const { code, stderr } = await spawnCollect(["--require", INTERCEPTOR_PATH, "-e", ""], {
      VANTIO_API_KEY: "vk_test_dummy",
    });
    assert.equal(code, 0);
    const lines = stderr.split("\n").filter((l) => l.includes("VANTIO_API_KEY"));
    assert.deepEqual(lines, [API_KEY_NOTICE]);
    assert.doesNotMatch(stderr, /Enforcement|Phantom Engine|blocked/i);
  });

  test("prints nothing about the key when it is not set", async () => {
    const { code, stderr } = await spawnCollect(["--require", INTERCEPTOR_PATH, "-e", ""], {});
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /VANTIO_API_KEY/);
  });

  test("the interceptor source makes no Phantom Engine enforcement claim", () => {
    const source = readFileSync(INTERCEPTOR_PATH, "utf8");
    assert.doesNotMatch(source, /Enforcement is provided by Phantom Engine/);
    assert.doesNotMatch(source, /this call is not blocked/);
  });
});

describe("Optics status label under `vantio run`", () => {
  let server;
  let base;
  before(async () => {
    server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (req.url.startsWith("/s500")) { res.writeHead(500, { "content-type": "application/json" }); res.end("{}"); return; }
        if (req.url.startsWith("/s404")) { res.writeHead(404, { "content-type": "application/json" }); res.end("{}"); return; }
        if (req.url.startsWith("/reset")) { req.socket.destroy(); return; }
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  test("fetch to HTTP 500: no 'Successful', outcome is an application error", async () => {
    const { code, stdout, stderr, calls } = await vantioRun(FETCH, { TARGET_URL: `${base}/s500` });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /status=500/);
    assert.doesNotMatch(stderr, /Successful/);
    assert.match(stderr, /Optics status: Observed/);
    assert.match(stderr, /Application outcome: Application error/);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, 500);
  });

  test("fetch to HTTP 404: no 'Successful'", async () => {
    const { code, stdout, stderr } = await vantioRun(FETCH, { TARGET_URL: `${base}/s404` });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /status=404/);
    assert.doesNotMatch(stderr, /Successful/);
    assert.match(stderr, /Optics status: Observed/);
  });

  test("fetch with a reset connection: no 'Successful'", async () => {
    const { code, stdout, stderr } = await vantioRun(FETCH, { TARGET_URL: `${base}/reset` });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /error=/);
    assert.doesNotMatch(stderr, /Successful/);
    assert.match(stderr, /Optics status: Observed/);
  });

  test("http.get to HTTP 500: the line printed before the response says Observed", async () => {
    const { code, stdout, stderr, calls } = await vantioRun(HTTP_GET, { TARGET_URL: `${base}/s500` });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /status=500/);
    assert.doesNotMatch(stderr, /Successful/);
    assert.match(stderr, /Optics status: Observed — 127\.0\.0\.1 — Node http\.request/);
    assert.equal(calls[0].status, 500);
  });

  test("fetch to HTTP 200 still shows 'Successful'", async () => {
    const { code, stdout, stderr } = await vantioRun(FETCH, { TARGET_URL: `${base}/ok` });
    assert.equal(code, 0, stderr);
    assert.match(stdout, /status=200/);
    assert.match(stderr, /Optics status: Successful/);
    assert.match(stderr, /Application outcome: Successful/);
  });

  test("JSON mode keeps the SUCCESS token on HTTP 500 (record schema unchanged)", async () => {
    const { code, stderr } = await vantioRun(FETCH, { TARGET_URL: `${base}/s500`, VANTIO_JSON: "1" });
    assert.equal(code, 0, stderr);
    const event = stderr.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))
      .find((e) => e.event === "observation");
    assert.ok(event, stderr);
    assert.equal(event.opticsStatus, "SUCCESS");
    assert.equal(event.applicationStatus, "APPLICATION_ERROR");
    assert.equal(event.httpStatus, 500);
  });
});

describe("Optics status label in readers", () => {
  test("opticsLabelFor shows 'Successful' only with a successful outcome", () => {
    assert.equal(optics.opticsLabelFor("SUCCESS", "SUCCESS"), "Successful");
    assert.equal(optics.opticsLabelFor("SUCCESS", "APPLICATION_ERROR"), "Observed");
    assert.equal(optics.opticsLabelFor("SUCCESS", "UNAVAILABLE"), "Observed");
    assert.equal(optics.opticsLabelFor("SUCCESS", "PARTIAL"), "Observed");
    assert.equal(optics.opticsLabelFor("NOT_OBSERVED", "NOT_OBSERVED"), "Not observed");
  });

  test("displayCall of an HTTP 500 call keeps the token and drops the success word", () => {
    const view = optics.displayCall({ hostname: "api.openai.com", status: 500 });
    assert.equal(view.opticsStatus, "SUCCESS");
    assert.equal(view.applicationStatus, "APPLICATION_ERROR");
    assert.notEqual(view.opticsLabel, "Successful");
    assert.equal(view.opticsLabel, "Observed");
    assert.equal(optics.displayCall({ hostname: "api.openai.com", status: 200 }).opticsLabel, "Successful");
  });

  test("prove markdown for an HTTP 500 run shows no 'Successful'", async () => {
    const home = mkdtempSync(join(tmpdir(), "vantio-van641-prove-"));
    try {
      const logPath = join(home, "run.json");
      writeFileSync(logPath, JSON.stringify({
        vantio_run_log: "1",
        trace_id: "0xvan641",
        cli_version: "0.3.27",
        calls: [{ hostname: "api.openai.com", action: "OBSERVED", status: 500, bytes: 2, ts: "2026-12-13T00:00:00.000Z" }],
        summary: { total_calls: 1, total_bytes: 2, hosts: ["api.openai.com"], calls_without_host: 0 },
      }));
      const out = join(home, "p.md");
      const { code } = await spawnCollect([CLI_PATH, "prove", "--from", logPath, "--format=md", "--out", out], { HOME: home });
      assert.equal(code, 0);
      const body = readFileSync(out, "utf8");
      assert.doesNotMatch(body, /Successful/);
      assert.match(body, /\| Optics status \| Observed \|/);
      assert.match(body, /Application error/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
