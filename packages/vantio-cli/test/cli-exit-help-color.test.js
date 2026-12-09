// VAN-588: exit codes for a run that does not exist, --help on every command,
// "did you mean", a quiet EPIPE, NO_COLOR, and prove --list --json.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const cx = require("../bin/optics-cx.cjs");
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI = join(__dirname, "..", "bin", "vantio.js");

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

const TRACE_A = "0xa588a588a588a588";
const TRACE_B = "0xb588b588b588b588";

function writeRun(runs, traceId, callCount) {
  const now = Date.now();
  const calls = [];
  for (let i = 0; i < callCount; i++) {
    calls.push({
      hostname: "api.openai.com",
      method: "POST",
      path: "/v1/chat/completions",
      bytes: 100,
      status: 200,
      ts: new Date(now - 1000).toISOString(),
    });
  }
  writeFileSync(join(runs, `${traceId}.json`), JSON.stringify({
    vantio_run_log: "1",
    trace_id: traceId,
    program: "agent.js",
    origin: "real",
    system_hostname: hostname(),
    pid: 42,
    runtime: "node",
    started_at: new Date(now - 2000).toISOString(),
    generated_at: new Date(now).toISOString(),
    exit_code: 0,
    calls,
  }));
}

function makeHome(runSpecs) {
  const home = mkdtempSync(join(tmpdir(), "vantio-van588-"));
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true });
  for (const [traceId, count] of runSpecs) writeRun(runs, traceId, count);
  return home;
}

const NO_STACK = /node:internal|node:events|\n\s+at |Unhandled 'error'|ERR_PARSE_ARGS/;

describe("VAN-588: a run that matches no run log", () => {
  let home;
  before(() => { home = makeHome([[TRACE_A, 2], [TRACE_B, 3]]); });
  after(() => rmSync(home, { recursive: true, force: true }));

  const cases = [
    ["prove", "--run=0xnope"],
    ["tail", "--run=0xnope"],
    ["search", "--run=0xnope"],
    ["diff", "0xabc", "0xdef"],
    ["diff", TRACE_A, "0xdef"],
  ];
  for (const args of cases) {
    test(`${args.join(" ")} exits 1 with one stderr line`, async () => {
      const { code, stdout, stderr } = await runCli(args, { HOME: home });
      assert.equal(code, 1);
      assert.equal(stdout, "");
      assert.match(stderr, new RegExp(`^vantio ${args[0]}: no run log matched '`));
      assert.equal(stderr.trim().split("\n").length, 1);
      assert.doesNotMatch(stderr, NO_STACK);
    });
  }

  test("diff names only the run that is missing", async () => {
    const { stderr } = await runCli(["diff", TRACE_A, "0xdef"], { HOME: home });
    assert.match(stderr, /'0xdef'/);
    assert.doesNotMatch(stderr, new RegExp(TRACE_A));
  });

  test("negative: runs that exist still exit 0", async () => {
    for (const args of [
      ["prove", `--run=${TRACE_A}`, "--format=md"],
      ["tail", `--run=${TRACE_A}`],
      ["search", `--run=${TRACE_A}`],
      ["diff", TRACE_A, TRACE_B],
      ["diff", TRACE_A, TRACE_B, "--json"],
    ]) {
      const { code, stderr } = await runCli(args, { HOME: home });
      assert.equal(code, 0, `${args.join(" ")}: ${stderr}`);
      assert.doesNotMatch(stderr, /no run log matched/);
    }
  });

  test("negative: tail with no run at all is an empty result, exit 0", async () => {
    const empty = makeHome([]);
    try {
      const { code, stdout } = await runCli(["tail"], { HOME: empty });
      assert.equal(code, 0);
      assert.match(stdout, /No run log matched the local run directory/);
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("VAN-588: every command answers --help and -h", () => {
  const commands = ["run", "demo", "status", "discover", "prove", "search", "tail", "diff", "coverage", "destinations", "export", "logout"];
  for (const cmd of commands) {
    for (const flag of ["--help", "-h"]) {
      test(`${cmd} ${flag} prints help and exits 0`, async () => {
        const home = makeHome([]);
        try {
          const { code, stdout, stderr } = await runCli([cmd, flag], { HOME: home });
          assert.equal(code, 0, stderr);
          assert.equal(stderr, "");
          assert.match(stdout, new RegExp(`vantio ${cmd}`));
        } finally {
          rmSync(home, { recursive: true, force: true });
        }
      });
    }
  }

  test("run --help shows the run options, not 'Unknown option'", async () => {
    const { code, stdout, stderr } = await runCli(["run", "--help"]);
    assert.equal(code, 0);
    assert.doesNotMatch(stderr, /Unknown option/);
    assert.match(stdout, /--summary/);
    assert.match(stdout, /Exit status/);
    assert.doesNotMatch(stdout, /--audit/);
  });

  test("a --help after the program goes to the program, not to vantio", async () => {
    const { code, stdout } = await runCli(["run", process.execPath, "-e", "console.log(process.argv.slice(1).join(' '))", "--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /--help/);
    assert.doesNotMatch(stdout, /vantio run — /);
  });

  test("logout --help deletes nothing", async () => {
    const home = makeHome([]);
    const config = join(home, ".vantio", "config.json");
    writeFileSync(config, "{}\n");
    try {
      const { code } = await runCli(["logout", "--help"], { HOME: home });
      assert.equal(code, 0);
      assert.equal(existsSync(config), true);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: run with no program still exits 1", async () => {
    const { code, stderr } = await runCli(["run"]);
    assert.equal(code, 1);
    assert.match(stderr, /no program specified/);
  });
});

describe("VAN-588: did you mean", () => {
  test("a near command name is suggested", async () => {
    const { code, stderr } = await runCli(["statsu"]);
    assert.equal(code, 1);
    assert.match(stderr, /unknown command 'statsu'\. Did you mean 'status'\?/);
  });

  test("negative: a far command name gets no suggestion, and logout is never offered", async () => {
    for (const cmd of ["frobnicate", "logot"]) {
      const { code, stderr } = await runCli([cmd]);
      assert.equal(code, 1);
      assert.match(stderr, new RegExp(`unknown command '${cmd}'`));
      assert.doesNotMatch(stderr, /Did you mean/);
    }
  });

  test("a near flag is suggested from that command's own options", async () => {
    const cases = [
      [["run", "--sumary", "node", "x.js"], "run", "--summary"],
      [["tail", "--lnes=3"], "tail", "--lines"],
      [["coverage", "--jsn"], "coverage", "--json"],
      [["export", "--jsnl=-"], "export", "--jsonl"],
    ];
    for (const [args, cmd, want] of cases) {
      const { code, stdout, stderr } = await runCli(args);
      assert.equal(code, 1, args.join(" "));
      assert.equal(stdout, "");
      assert.match(stderr, new RegExp(`^vantio ${cmd}: Unknown option '[^']+'\\. Did you mean '${want}'\\? See 'vantio ${cmd} --help'\\.\\n$`));
      assert.doesNotMatch(stderr, NO_STACK);
    }
  });

  test("negative: a far flag or a one-letter flag gets no suggestion", async () => {
    for (const args of [["prove", "--bogus"], ["tail", "-x"]]) {
      const { code, stderr } = await runCli(args);
      assert.equal(code, 1);
      assert.doesNotMatch(stderr, /Did you mean/);
      assert.match(stderr, /See 'vantio (prove|tail) --help'/);
    }
  });

  test("closestName and editDistance", () => {
    assert.equal(cx.editDistance("status", "statsu"), 1);
    assert.equal(cx.editDistance("", "abc"), 3);
    assert.equal(cx.closestName("statsu", ["status", "search"]), "status");
    assert.equal(cx.closestName("rn", ["run", "diff"]), "run");
    assert.equal(cx.closestName("frobnicate", ["run", "status"]), null);
    assert.equal(cx.closestName("status", ["status"]), null);
    assert.equal(cx.closestName("", ["run"]), null);
  });
});

describe("VAN-588: a reader that closes early", () => {
  let home;
  before(() => { home = makeHome([[TRACE_A, 5000]]); });
  after(() => rmSync(home, { recursive: true, force: true }));

  test("export --jsonl=- exits 0 with no stack trace when stdout closes", async () => {
    const result = await new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, "export", "--jsonl=-"], {
        env: { PATH: process.env.PATH, HOME: home },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      let first = "";
      child.stderr.on("data", (chunk) => { stderr += chunk; });
      child.stdout.once("data", (chunk) => {
        first = String(chunk);
        child.stdout.destroy();
      });
      child.on("close", (code, signal) => resolve({ code, signal, stderr, first }));
    });
    assert.match(result.first, /^\{/);
    assert.equal(result.signal, null);
    assert.equal(result.code, 0);
    assert.doesNotMatch(result.stderr, /EPIPE/);
    assert.doesNotMatch(result.stderr, NO_STACK);
  });

  test("negative: a reader that reads everything gets every line, exit 0", async () => {
    const { code, stdout, stderr } = await runCli(["export", "--jsonl=-"], { HOME: home });
    assert.equal(code, 0, stderr);
    const lines = stdout.split("\n").filter((line) => line.startsWith("{"));
    assert.ok(lines.length >= 5000, `got ${lines.length}`);
  });
});

describe("VAN-588: NO_COLOR and a terminal", () => {
  const tty = { isTTY: true };
  const pipe = { isTTY: false };

  test("useColor", () => {
    assert.equal(cx.useColor(tty, {}, tty), true);
    assert.equal(cx.useColor(tty, { NO_COLOR: "" }, tty), true);
    assert.equal(cx.useColor(tty, { NO_COLOR: "1" }, tty), false);
    assert.equal(cx.useColor(tty, { NO_COLOR: "0" }, tty), false);
    assert.equal(cx.useColor(tty, { NO_COLOR: "false" }, tty), false);
    assert.equal(cx.useColor(tty, {}, pipe), false);
    assert.equal(cx.useColor(pipe, {}, tty), false);
  });

  const hasScript = spawnSync("script", ["--version"], { stdio: "ignore" }).status === 0;
  let server;
  let port;
  let home;
  let agent;
  before(async () => {
    home = makeHome([]);
    agent = join(home, "agent.cjs");
    server = http.createServer((req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{\"ok\":true}");
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = server.address().port;
    writeFileSync(agent,
      `fetch("http://127.0.0.1:${port}/v1/chat/completions", { method: "POST", body: "{}" })` +
      ".then((r) => r.text()).then(() => console.log(\"child ok\"));\n");
  });
  after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(home, { recursive: true, force: true });
  });

  // `script` gives the wrapped run a terminal for stdout and stderr.
  function underTerminal(extraEnv, pipeStdout = false) {
    const quote = (value) => `'${String(value).replace(/'/g, "'\\''")}'`;
    const cmd = `${quote(process.execPath)} ${quote(CLI)} run ${quote(process.execPath)} ${quote(agent)}${pipeStdout ? " | cat" : ""}`;
    const env = { PATH: process.env.PATH, HOME: home, VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1", TERM: "dumb", ...extraEnv };
    return new Promise((resolve) => {
      const child = spawn("script", ["-qec", cmd, "/dev/null"], { env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { out += chunk; });
      child.on("close", (code) => resolve({ code, out }));
    });
  }
  const ESC = /\x1b\[[0-9;]*m/;

  test("negative: a terminal and no NO_COLOR keeps colour", { skip: !hasScript && "script is not installed" }, async () => {
    const { code, out } = await underTerminal({});
    assert.equal(code, 0);
    assert.match(out, /child ok/);
    assert.match(out, ESC);
  });

  test("negative: an empty NO_COLOR keeps colour", { skip: !hasScript && "script is not installed" }, async () => {
    const { out } = await underTerminal({ NO_COLOR: "" });
    assert.match(out, ESC);
  });

  test("NO_COLOR=1 turns colour off on a terminal", { skip: !hasScript && "script is not installed" }, async () => {
    const { code, out } = await underTerminal({ NO_COLOR: "1" });
    assert.equal(code, 0);
    assert.match(out, /child ok/);
    assert.match(out, /Optics status/);
    assert.doesNotMatch(out, ESC);
  });

  test("a stdout that is not a terminal turns colour off", { skip: !hasScript && "script is not installed" }, async () => {
    const { out } = await underTerminal({}, true);
    assert.match(out, /Optics status/);
    assert.doesNotMatch(out, ESC);
  });
});

describe("VAN-588: prove --list --json", () => {
  test("prints JSON with every run", async () => {
    const home = makeHome([[TRACE_A, 2], [TRACE_B, 3]]);
    try {
      const { code, stdout, stderr } = await runCli(["prove", "--list", "--json"], { HOME: home });
      assert.equal(code, 0, stderr);
      const body = JSON.parse(stdout);
      assert.equal(body.schema_status, "unstable-pre-1.0");
      assert.equal(body.command, "prove");
      assert.equal(body.list, true);
      assert.equal(body.count, 2);
      const byId = Object.fromEntries(body.runs.map((run) => [run.trace_id, run]));
      assert.equal(byId[TRACE_A].total_calls, 2);
      assert.equal(byId[TRACE_B].total_calls, 3);
      assert.equal(typeof byId[TRACE_A].run_state, "string");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("an empty runs folder is an empty list, exit 0", async () => {
    const home = makeHome([]);
    try {
      const { code, stdout } = await runCli(["prove", "--list", "--json"], { HOME: home });
      assert.equal(code, 0);
      const body = JSON.parse(stdout);
      assert.equal(body.count, 0);
      assert.deepEqual(body.runs, []);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("negative: without --json the text table is unchanged", async () => {
    const home = makeHome([[TRACE_A, 2]]);
    try {
      const { code, stdout } = await runCli(["prove", "--list"], { HOME: home });
      assert.equal(code, 0);
      assert.match(stdout, /Local run logs/);
      assert.match(stdout, /TRACE ID/);
      assert.throws(() => JSON.parse(stdout));
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
