// VAN-641: what the CLI prints must match what the code does.
// - The VANTIO_API_KEY notice states only the check it performs.
// - The word "Successful" is never shown for an HTTP 4xx or 5xx response, a
//   reset connection, or a line printed before the response arrives. The
//   stored record and the JSON tokens are unchanged.
// - The public pages fixed in the VAN-641 copy sweep make no present-tense
//   claim that Optics or Phantom Engine blocks, enforces or protects, and use
//   no retired product name.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const INTERCEPTOR_PATH = join(__dirname, "..", "bin", "interceptor.cjs");
const optics = require("../bin/optics-cx.cjs");

const API_KEY_NOTICE = "[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment.";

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
    assert.equal(event.optics_status, "SUCCESS");
    assert.equal(event.application_status, "APPLICATION_ERROR");
    assert.equal(event.http_status, 500);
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
        origin: "real",
        scope: { runtimes: ["node"], hooks: ["node_http"], proc_sampling: true },
        truncated: false,
        exit_code: 0,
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

// Public pages fixed by the VAN-641 copy sweep. This file is byte-identical in
// vantio-optics and vantio-open-core; `repo` says which tree a page is checked in.
// `allow` lists a banned phrase that is still on the page for a stated reason.
// `require` is text the page must now carry.
const REPO_ROOT = join(__dirname, "..", "..", "..");
const THIS_REPO = existsSync(join(REPO_ROOT, "docs", "governance", "MANIFEST.json")) ? "open-core" : "optics";

const BANNED = [
  /security for AI/i,
  /malicious intent/,
  /Shadow AI/,
  /Sight Loop/,
  /Vantio Gate/,
  /Enforcement is provided by Phantom Engine/,
  /Enforcement is Phantom Engine/,
  /Phantom Engine Enforce\b/,
  /\(Enforce\)/,
  /Enforce \+ Control/,
  /Observe, Enforce, and Control/,
  /covers both Enforce/,
  /Phantom Engine protects/,
  /separate product that enforces/,
  /to enforce policy/,
  /denied by policy/,
  /fired correctly/,
  /Pro live latch/,
  /enforcement tokens used when/,
];

const PAGES = [
  { repo: "both", path: "README.md" },
  { repo: "optics", path: "CONTRIBUTING.md" },
  // Line 46 is changed by the VAN-93 pull request.
  { repo: "optics", path: "docs/observe-only.md", allow: [/Phantom Engine Enforce\b/] },
  { repo: "both", path: "docs/optics-mcp.md" },
  // The guide tells assistants not to use the retired name.
  { repo: "both", path: "docs/products/optics/AI-GUIDE.md", allow: [/Sight Loop/] },
  { repo: "both", path: "docs/products/optics/KNOWN-LIMITATIONS.md", require: /Phantom Engine \(Roadmap\)/ },
  { repo: "open-core", path: "docs/products/optics/USER-MANUAL.md" },
  { repo: "optics", path: "examples/adapters/langchain-js/README.md" },
  { repo: "both", path: "examples/adapters/llamaindex-py/README.md", require: /Phantom Engine is Roadmap/ },
  // The tools table row is changed by the VAN-383 pull request.
  { repo: "optics", path: "packages/vantio-optics-mcp/README.md", allow: [/Sight Loop/] },
  { repo: "open-core", path: "docs/prove.md" },
  { repo: "open-core", path: "docs/getting-started-tier01.md" },
  { repo: "open-core", path: "docs/surfaces.md" },
  { repo: "open-core", path: "docs/webhooks.md" },
  { repo: "open-core", path: "docs/governance/canonical/status-tokens.md" },
];

describe("public copy: no present-tense enforcement claims", () => {
  for (const page of PAGES.filter((p) => p.repo === "both" || p.repo === THIS_REPO)) {
    test(page.path, () => {
      const text = readFileSync(join(REPO_ROOT, page.path), "utf8");
      for (const re of BANNED) {
        if ((page.allow || []).some((a) => a.source === re.source)) continue;
        assert.doesNotMatch(text, re, `${page.path} must not match ${re}`);
      }
      if (page.require) assert.match(text, page.require);
      for (const line of text.split("\n")) {
        if (/Phantom Engine/.test(line) && /\b(blocks|enforces|protects)\b/.test(line)) {
          assert.match(line, /Roadmap|not proven|not yet proven/, `${page.path}: ${line}`);
        }
      }
    });
  }
});
