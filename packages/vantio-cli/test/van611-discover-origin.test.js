// VAN-516 / VAN-611: discover applies the origin rule. A vantio demo run is
// left out of the local history unless --include-demo is given; a run of
// unknown origin stays in and is counted apart.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "vantio.js");

function setup() {
  const home = mkdtempSync(join(tmpdir(), "van611-discover-"));
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" };
  const demo = spawnSync(process.execPath, [CLI_PATH, "demo"], { env, encoding: "utf8" });
  assert.equal(demo.status, 0, demo.stderr);
  const now = new Date().toISOString();
  const put = (trace, host, extra) => writeFileSync(join(runs, `${trace}.json`), JSON.stringify(Object.assign({
    vantio_run_log: "1", trace_id: trace, program: "agent.js", started_at: now, generated_at: now,
    calls: [{ hostname: host, method: "POST", path: "/v1/x", status: 200, bytes: 7, ts: now, action: "OBSERVED" }],
    summary: { total_calls: 1, total_bytes: 7, calls_without_host: 0, hosts: [host] },
  }, extra)));
  put("0x611real", "api.openai.com", { origin: "real", truncated: false });
  put("0x611old", "api.anthropic.com", {});
  const cli = (args) => spawnSync(process.execPath, [CLI_PATH, ...args], { env, encoding: "utf8" });
  return { home, cli };
}

test("discover leaves the demo run out by default and says so on stderr", () => {
  const { home, cli } = setup();
  try {
    const json = JSON.parse(cli(["discover", "--json"]).stdout);
    assert.deepEqual(json.hosts.map((h) => h.host).sort(), ["api.anthropic.com", "api.openai.com"]);
    assert.equal(json.scanned_runs, 2);
    assert.equal(json.demo_runs_skipped, 1);
    assert.equal(json.unknown_origin_runs, 1);
    const text = cli(["discover"]);
    assert.equal(text.status, 0, text.stderr);
    assert.doesNotMatch(text.stdout, /optics-demo\.invalid/);
    assert.match(text.stdout, /2 total call\(s\)/);
    assert.match(text.stdout, /1 run\(s\) of unknown origin/);
    assert.match(text.stderr, /^vantio discover: left out 1 demo run\(s\) from vantio demo\. Show them with --include-demo\.$/m);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("negative: --include-demo counts the demo run and labels it", () => {
  const { home, cli } = setup();
  try {
    const json = JSON.parse(cli(["discover", "--json", "--include-demo"]).stdout);
    assert.ok(json.hosts.some((h) => h.host === "optics-demo.invalid"));
    assert.equal(json.demo_runs_skipped, 0);
    const text = cli(["discover", "--include-demo"]);
    assert.doesNotMatch(text.stderr, /left out/);
    assert.match(text.stdout, /Demo runs from vantio demo are included/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
