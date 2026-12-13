// VAN-641: the SUCCESS display token is not shown for a call that got HTTP 500,
// and the VANTIO_API_KEY stderr line states only the check it performs.
// - The live line `vantio run` prints when a Node http.request starts says
//   "Observed". It printed "Successful" before any response existed.
// - `vantio discover --json` rolls `application_status` up from the recorded
//   HTTP statuses. It said SUCCESS for a host whose calls got HTTP 500.
// Negative cases: an HTTP 200 run still rolls up to SUCCESS, and mixed runs
// roll up to PARTIAL.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");

function runCli(args, env = {}, timeoutMs = 20000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

// One local server. The path picks the status: /s500 -> 500, anything else -> 200.
async function withServer(fn) {
  const server = http.createServer((req, res) => {
    res.statusCode = req.url === "/s500" ? 500 : 200;
    res.end("x");
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await fn(server.address().port);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function withHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "vantio-van641-"));
  try {
    return await fn(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

// A program that makes one Node http.get per path, in order.
function agentScript(home) {
  const file = join(home, "agent.cjs");
  writeFileSync(file, `
const http = require("node:http");
const port = Number(process.argv[2]);
const paths = process.argv.slice(3);
(function next() {
  const p = paths.shift();
  if (!p) return;
  http.get({ host: "127.0.0.1", port, path: p }, (res) => { res.resume(); res.on("end", next); });
})();
`);
  return file;
}

async function runAndDiscover(paths) {
  return withHome((home) => withServer(async (port) => {
    const env = { HOME: home, VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1" };
    const run = await runCli(["run", "node", agentScript(home), String(port), ...paths], env);
    const discover = await runCli(["discover", "--json"], { HOME: home });
    return { run, discover: JSON.parse(discover.stdout) };
  }));
}

test("HTTP 500: the live line does not say Successful, and discover --json is APPLICATION_ERROR", async () => {
  const { run, discover } = await runAndDiscover(["/s500"]);
  assert.equal(run.code, 0);
  assert.match(run.stderr, /Optics status: Observed — 127\.0\.0\.1 — Node http\.request/);
  assert.doesNotMatch(run.stderr, /Successful/);
  assert.equal(discover.hosts.length, 1);
  assert.equal(discover.optics_status, "SUCCESS");
  assert.equal(discover.application_status, "APPLICATION_ERROR");
});

test("negative: HTTP 200 still rolls up to SUCCESS in discover --json", async () => {
  const { run, discover } = await runAndDiscover(["/ok"]);
  assert.equal(run.code, 0);
  assert.match(run.stderr, /Optics status: Observed — 127\.0\.0\.1/);
  assert.equal(discover.application_status, "SUCCESS");
});

test("negative: one 200 and one 500 roll up to PARTIAL, not SUCCESS", async () => {
  const { discover } = await runAndDiscover(["/ok", "/s500"]);
  assert.equal(discover.hosts[0].total, 2);
  assert.equal(discover.application_status, "PARTIAL");
});

test("negative: no recorded calls stays NOT_OBSERVED", async () => {
  await withHome(async (home) => {
    const discover = JSON.parse((await runCli(["discover", "--json"], { HOME: home })).stdout);
    assert.equal(discover.application_status, "NOT_OBSERVED");
  });
});

// VAN-641: the VANTIO_API_KEY stderr line states only the check it performs.
test("VANTIO_API_KEY set: stderr says only that the variable is set", async () => {
  await withHome(async (home) => withServer(async (port) => {
    const env = { HOME: home, VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", VANTIO_API_KEY: "vk_test_dummy" };
    const run = await runCli(["run", "node", agentScript(home), String(port), "/ok"], env);
    assert.equal(run.code, 0);
    const lines = run.stderr.split("\n").filter((l) => l.includes("VANTIO_API_KEY"));
    assert.deepEqual(lines, ["[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment."]);
    assert.doesNotMatch(run.stderr, /not blocked|Phantom Engine|enforce/i);
    assert.equal(run.stderr.includes("vk_test_dummy"), false, "the key value is never printed");
  }));
});

test("negative: VANTIO_API_KEY unset or empty prints no key line", async () => {
  for (const key of [undefined, ""]) {
    await withHome(async (home) => withServer(async (port) => {
      const env = { HOME: home, VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1" };
      if (key !== undefined) env.VANTIO_API_KEY = key;
      const run = await runCli(["run", "node", agentScript(home), String(port), "/ok"], env);
      assert.equal(run.code, 0);
      assert.equal(run.stderr.includes("VANTIO_API_KEY"), false);
    }));
  }
});
