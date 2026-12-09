// VAN-590: Optics robustness.
//   1. The live journal is read in bytes, so non-ASCII text makes no bad line.
//   2. The run record holds at most VANTIO_RUN_RECORD_MAX_CALLS calls, an
//      unchanged record is not rewritten, a failed write is named once, and
//      live.jsonl is rotated at VANTIO_LIVE_JOURNAL_MAX_BYTES.
//   3. `vantio run python` runs the user's own sitecustomize after its own.
//   4. Demo runs stay out of coverage, destinations and export (rule from #58).
//
// Every test uses a throwaway HOME and VANTIO_HOME. The only network peer is a
// local stand-in server on 127.0.0.1.
import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync, spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const SDK_PY = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const features = require("../bin/optics-features.cjs");
const hasPython = spawnSync("python3", ["--version"]).status === 0;

const dirs = [];
function tempDir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}
after(() => { for (const dir of dirs) rmSync(dir, { recursive: true, force: true }); });

function withVantioHome(fn) {
  const home = tempDir("van590-live-");
  const saved = {
    VANTIO_HOME: process.env.VANTIO_HOME,
    VANTIO_LIVE_JOURNAL_MAX_BYTES: process.env.VANTIO_LIVE_JOURNAL_MAX_BYTES,
  };
  process.env.VANTIO_HOME = home;
  delete process.env.VANTIO_LIVE_JOURNAL_MAX_BYTES;
  const restore = () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v == null) delete process.env[k];
      else process.env[k] = v;
    }
  };
  let out;
  try {
    out = fn(home);
  } catch (err) {
    restore();
    throw err;
  }
  if (out && typeof out.then === "function") return out.finally(restore);
  restore();
  return out;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const liveLine = (program, destination) =>
  `${JSON.stringify({ schema: "vantio.optics.live.v1", kind: "observation", program, destination })}\n`;

describe("live journal", () => {
  test("non-ASCII program names make no bad line in the live watcher", async () => {
    await withVantioHome(async (home) => {
      const path = join(home, "live.jsonl");
      writeFileSync(path, liveLine("before", "a.com"));
      const events = [];
      const stop = features.watchLiveJournal((event) => events.push(event));
      try {
        appendFileSync(path, liveLine("agënt-日本", "a.com"));
        await sleep(500);
        appendFileSync(path, liveLine("second", "b.com"));
        await sleep(500);
        appendFileSync(path, liveLine("third", "c.com"));
        await sleep(500);
      } finally {
        stop();
      }
      assert.deepEqual(events.map((e) => (e.error ? `ERR:${e.raw}` : e.program)), ["agënt-日本", "second", "third"]);
    });
  });

  test("a partial last line waits for its newline (negative case)", () => {
    withVantioHome((home) => {
      const path = join(home, "live.jsonl");
      writeFileSync(path, liveLine("ünï", "a.com") + '{"schema":"vantio.optics.live.v1","program":"half');
      const first = features.readLiveChunk(path, 0);
      assert.deepEqual(first.events.map((e) => e.program), ["ünï"]);
      assert.equal(first.offset, Buffer.byteLength(liveLine("ünï", "a.com")));
      appendFileSync(path, '"}\n');
      const second = features.readLiveChunk(path, first.offset, first.ino);
      assert.deepEqual(second.events.map((e) => e.program), ["half"]);
      assert.equal(second.events.some((e) => e.error), false);
    });
  });

  test("a reader keeps the tail of a rotated journal", () => {
    withVantioHome((home) => {
      const path = join(home, "live.jsonl");
      writeFileSync(path, liveLine("one", "a.com"));
      const first = features.readLiveChunk(path, 0);
      appendFileSync(path, liveLine("two", "b.com"));
      renameSync(path, `${path}.1`);
      writeFileSync(path, liveLine("three", "c.com"));
      const next = features.readLiveChunk(path, first.offset, first.ino);
      assert.deepEqual(next.events.map((e) => e.program), ["two", "three"]);
      assert.equal(next.offset, statSync(path).size);
    });
  });

  test("live.jsonl is rotated at VANTIO_LIVE_JOURNAL_MAX_BYTES", () => {
    withVantioHome((home) => {
      process.env.VANTIO_LIVE_JOURNAL_MAX_BYTES = "4096";
      for (let i = 0; i < 40; i++) {
        features.noteLiveCall({ hostname: "api.openai.com", method: "POST", path: `/v1/${i}`, ts: "2026-12-08T00:00:00.000Z" },
          { program: "agent.js", trace_id: "0x590", pid: 1 });
      }
      // Known destinations' lines are batched (VAN-584); write them out.
      features.flushLiveJournal(0);
      const live = join(home, "live.jsonl");
      assert.ok(existsSync(`${live}.1`), "the full journal was kept as live.jsonl.1");
      // The size is checked before each append, so a journal passes the
      // limit by at most one line.
      const lines = [...readFileSync(`${live}.1`, "utf8").split("\n"), ...readFileSync(live, "utf8").split("\n")];
      const longest = Math.max(...lines.map((l) => Buffer.byteLength(l) + 1));
      assert.ok(statSync(`${live}.1`).size >= 4096);
      assert.ok(statSync(`${live}.1`).size < 4096 + longest);
      assert.ok(statSync(live).size < 4096 + longest);
    });
  });

  test("a small journal is not rotated (negative case)", () => {
    withVantioHome((home) => {
      for (let i = 0; i < 5; i++) {
        features.noteLiveCall({ hostname: "api.openai.com", method: "POST", path: `/v1/${i}`, ts: "2026-12-08T00:00:00.000Z" },
          { program: "agent.js", trace_id: "0x590", pid: 1 });
      }
      // Known destinations' lines are batched (VAN-584); write them out.
      features.flushLiveJournal(0);
      assert.equal(existsSync(join(home, "live.jsonl.1")), false);
      assert.equal(readFileSync(join(home, "live.jsonl"), "utf8").trim().split("\n").length, 5);
    });
  });

  test("the size and call limits read only plain positive integers", () => {
    assert.equal(features.liveJournalMaxBytes(""), 64 * 1024 * 1024);
    assert.equal(features.liveJournalMaxBytes("100"), 4096);
    assert.equal(features.liveJournalMaxBytes("1e9"), 64 * 1024 * 1024);
    assert.equal(features.runRecordMaxCalls(undefined), 100000);
    assert.equal(features.runRecordMaxCalls("250"), 250);
    for (const bad of ["0", "-1", "1.5", "abc", "١٢"]) assert.equal(features.runRecordMaxCalls(bad), 100000, bad);
  });
});

describe("run record limits", () => {
  let standIn;
  let port;
  let work;
  before(async () => {
    standIn = createServer((req, res) => { req.resume(); res.end("ok"); });
    await new Promise((resolve) => standIn.listen(0, "127.0.0.1", resolve));
    port = standIn.address().port;
    work = tempDir("van590-work-");
    writeFileSync(join(work, "calls.mjs"), `
import http from "node:http";
import { readFileSync } from "node:fs";
import { join } from "node:path";
const [port, count, mode] = process.argv.slice(2);
const call = (i) => new Promise((resolve) => {
  const req = http.request({ host: "127.0.0.1", port, path: "/v1/c" + i, method: "POST" }, (res) => { res.resume(); res.on("end", resolve); });
  req.on("error", resolve);
  req.end("{}");
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = () => {
  const id = process.env.VANTIO_TRACE_ID.replace(/[^a-zA-Z0-9_-]/g, "_");
  try { return JSON.parse(readFileSync(join(process.env.VANTIO_HOME, "runs", id + ".json"), "utf8")).generated_at; } catch { return null; }
};
for (let i = 0; i < Number(count); i++) await call(i);
if (mode === "idle") {
  await sleep(1500);
  const a = record();
  await sleep(2600);
  const b = record();
  await call(99);
  await sleep(1500);
  const c = record();
  console.log("STAMPS " + JSON.stringify({ a, b, c }));
}
`);
  });
  after(() => new Promise((resolve) => standIn.close(resolve)));

  function newHome() {
    const home = tempDir("van590-home-");
    return { home, vantioHome: join(home, ".vantio") };
  }

  function run(h, args, extra = {}) {
    return new Promise((resolve) => {
      const proc = spawn(process.execPath, [CLI_PATH, "run", ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: h.home,
          VANTIO_HOME: h.vantioHome,
          VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
          VANTIO_RUN_RECORD_INTERVAL_MS: "1000",
          ...extra,
        },
      });
      let stdout = "";
      let stderr = "";
      proc.stdout.on("data", (d) => { stdout += d; });
      proc.stderr.on("data", (d) => { stderr += d; });
      proc.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  }

  function onlyRecord(h) {
    const dir = join(h.vantioHome, "runs");
    const names = readdirSync(dir).filter((n) => n.endsWith(".json"));
    assert.equal(names.length, 1, names.join(","));
    return JSON.parse(readFileSync(join(dir, names[0]), "utf8"));
  }

  test("the record lists the limit, counts every call and says it is truncated", async () => {
    const h = newHome();
    const r = await run(h, ["node", join(work, "calls.mjs"), String(port), "8"], { VANTIO_RUN_RECORD_MAX_CALLS: "3" });
    assert.equal(r.status, 0, r.stderr);
    const rec = onlyRecord(h);
    assert.equal(rec.calls.length, 3);
    assert.equal(rec.truncated, true);
    assert.equal(rec.calls_limit, 3);
    assert.equal(rec.calls_dropped, 5);
    assert.equal(rec.summary.total_calls, 8);
    assert.equal(rec.summary.by_host["127.0.0.1"].calls, 8);
    assert.deepEqual(rec.summary.hosts, ["127.0.0.1"]);
  });

  test("a record under the limit is not truncated (negative case)", async () => {
    const h = newHome();
    const r = await run(h, ["node", join(work, "calls.mjs"), String(port), "2"], { VANTIO_RUN_RECORD_MAX_CALLS: "3" });
    assert.equal(r.status, 0, r.stderr);
    const rec = onlyRecord(h);
    assert.equal(rec.calls.length, 2);
    assert.equal(rec.truncated, false);
    assert.equal("calls_limit" in rec, false);
    assert.equal(rec.summary.total_calls, 2);
  });

  // VAN-584 + VAN-590: the run record counts first sightings that waited for
  // a busy seen lock and live journal lines that were not written.
  test("the record carries calls_deferred and journal_lines_dropped, 0 when none", async () => {
    const h = newHome();
    const r = await run(h, ["node", join(work, "calls.mjs"), String(port), "4"]);
    assert.equal(r.status, 0, r.stderr);
    const rec = onlyRecord(h);
    assert.equal(rec.calls_deferred, 0);
    assert.equal(rec.journal_lines_dropped, 0);
  });

  test("a busy seen lock counts calls_deferred; a busy journal lock counts journal_lines_dropped", async () => {
    const held = (h, name) => {
      mkdirSync(join(h.vantioHome, name), { recursive: true });
      // Held by this test process, which is alive, so it is not taken over.
      writeFileSync(join(h.vantioHome, name, "owner"), String(process.pid));
    };
    const seen = newHome();
    held(seen, "seen.lock");
    const a = await run(seen, ["node", join(work, "calls.mjs"), String(port), "4"]);
    assert.equal(a.status, 0, a.stderr);
    assert.equal(onlyRecord(seen).calls_deferred, 4);
    const journal = newHome();
    held(journal, "journal.lock");
    const b = await run(journal, ["node", join(work, "calls.mjs"), String(port), "4"]);
    assert.equal(b.status, 0, b.stderr);
    const rec = onlyRecord(journal);
    assert.equal(rec.calls_deferred, 0);
    assert.equal(rec.journal_lines_dropped, 4);
    assert.match(b.stderr, /live journal: 4 line\(s\) not written \(exit_timeout=4\)/);
  });

  test("an unchanged running record is not rewritten; a new call is", async () => {
    const h = newHome();
    const r = await run(h, ["node", join(work, "calls.mjs"), String(port), "1", "idle"]);
    assert.equal(r.status, 0, r.stderr);
    const stamps = JSON.parse(r.stdout.split("STAMPS ")[1]);
    assert.ok(stamps.a, "a running record exists");
    assert.equal(stamps.b, stamps.a, "nothing changed in 2.6 s, so no rewrite");
    assert.notEqual(stamps.c, stamps.b, "a new call is written");
  });

  test("a failed run-record write is named once on stderr", async () => {
    const h = newHome();
    mkdirSync(h.vantioHome, { recursive: true });
    writeFileSync(join(h.vantioHome, "runs"), "not a directory");
    const r = await run(h, ["node", join(work, "calls.mjs"), String(port), "3"]);
    assert.equal(r.status, 0, r.stderr);
    // The interceptor's warning. `vantio run` itself reports its own write once too.
    assert.equal(r.stderr.split("[ ∅ VANTIO ] could not write the run record").length - 1, 1, r.stderr);
  });

  test("a good write prints no write warning (negative case)", async () => {
    const h = newHome();
    const r = await run(h, ["node", join(work, "calls.mjs"), String(port), "3"]);
    assert.equal(r.status, 0, r.stderr);
    assert.doesNotMatch(r.stderr, /could not write the run record/);
    assert.equal(onlyRecord(h).calls.length, 3);
  });
});

describe("vantio run python keeps the user's sitecustomize", { skip: !hasPython && "python3 not found" }, () => {
  function runPython(userSite) {
    const home = tempDir("van590-py-");
    return spawnSync(process.execPath, [CLI_PATH, "run", "python3", "-c", "print('MAIN')"], {
      env: {
        PATH: process.env.PATH,
        HOME: home,
        VANTIO_HOME: join(home, ".vantio"),
        PYTHONPATH: [userSite, SDK_PY].filter(Boolean).join(":"),
      },
      encoding: "utf8",
    });
  }

  test("the user's sitecustomize runs after the wrapper's", () => {
    const site = tempDir("van590-site-");
    writeFileSync(join(site, "sitecustomize.py"), "print('USER_SITE', __name__)\n");
    const r = runPython(site);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /USER_SITE sitecustomize\nMAIN/);
  });

  test("an error in the user's sitecustomize is reported and the program runs (negative case)", () => {
    const site = tempDir("van590-site-");
    writeFileSync(join(site, "sitecustomize.py"), "raise RuntimeError('broken user site')\n");
    const r = runPython(site);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /MAIN/);
    assert.match(r.stderr, /Error in sitecustomize; set PYTHONVERBOSE for traceback:\nRuntimeError: broken user site/);
  });

  test("with no user sitecustomize nothing extra is printed (negative case)", () => {
    const r = runPython(null);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, "MAIN\n");
    assert.doesNotMatch(r.stderr, /sitecustomize/);
  });
});

describe("demo runs stay out of coverage, destinations and export", () => {
  function homeWithRuns() {
    const home = tempDir("van590-demo-");
    const vantioHome = join(home, ".vantio");
    const env = { PATH: process.env.PATH, HOME: home, VANTIO_HOME: vantioHome };
    const demo = spawnSync(process.execPath, [CLI_PATH, "demo"], { env, encoding: "utf8" });
    assert.equal(demo.status, 0, demo.stderr);
    const runs = join(vantioHome, "runs");
    const real = (trace, program, host) => writeFileSync(join(runs, `${trace}.json`), JSON.stringify({
      vantio_run_log: "1",
      schema_version: 2,
      trace_id: trace,
      origin: "real",
      program,
      system_hostname: "test-host",
      started_at: "2026-12-08T00:00:00.000Z",
      generated_at: "2026-12-08T00:00:01.000Z",
      calls: [{ hostname: host, method: "POST", path: "/v1/x", status: 200, ok: true, bytes: 5, ts: "2026-12-08T00:00:00.500Z", action: "OBSERVED" }],
      summary: { total_calls: 1, total_bytes: 5, calls_without_host: 0, hosts: [host] },
    }));
    real("0x5900000000000001", "agent.js", "api.openai.com");
    // Not a demo run: the demo program name with a real host (rule from #58).
    real("0x5900000000000002", "vantio-demo", "api.anthropic.com");
    return { home, env };
  }
  const cli = (env, args) => spawnSync(process.execPath, [CLI_PATH, ...args], { env, encoding: "utf8" });

  for (const [name, args] of [
    ["coverage", ["coverage", "--json"]],
    ["destinations", ["destinations", "--json", "--dry-run"]],
  ]) {
    test(`${name} leaves demo runs out unless --include-demo`, () => {
      const { env } = homeWithRuns();
      const plain = cli(env, args);
      assert.equal(plain.status, 0, plain.stderr);
      assert.doesNotMatch(plain.stdout, /optics-demo\.invalid/);
      assert.match(plain.stdout, /api\.openai\.com/);
      assert.match(plain.stdout, /api\.anthropic\.com/, "a real host under the demo program name stays");
      assert.equal(JSON.parse(plain.stdout).demo_runs_skipped, 1);
      const withDemo = cli(env, [...args, "--include-demo"]);
      assert.equal(withDemo.status, 0, withDemo.stderr);
      assert.match(withDemo.stdout, /optics-demo\.invalid/);
      assert.equal(JSON.parse(withDemo.stdout).demo_runs_skipped, 0);
    });
  }

  test("export leaves demo runs out unless --include-demo", () => {
    const { home, env } = homeWithRuns();
    const out = join(home, "events.jsonl");
    const plain = cli(env, ["export", `--jsonl=${out}`]);
    assert.equal(plain.status, 0, plain.stderr);
    const sent = readFileSync(out, "utf8");
    assert.doesNotMatch(sent, /optics-demo\.invalid/);
    assert.match(sent, /api\.openai\.com/);
    assert.match(sent, /api\.anthropic\.com/);
    const out2 = join(home, "events-demo.jsonl");
    const withDemo = cli(env, ["export", `--jsonl=${out2}`, "--include-demo"]);
    assert.equal(withDemo.status, 0, withDemo.stderr);
    assert.match(readFileSync(out2, "utf8"), /optics-demo\.invalid/);
  });

  // Plain text names the left-out demo runs once, on stderr (owner decision,
  // Dec 8). stdout is the command's own output only.
  // export (VAN-600, #109) names demo and unknown-origin runs in one line.
  const DEMO_LINE = (cmd) => (cmd === "export"
    ? /^vantio export: left out 1 demo run\(s\) and 0 run\(s\) of unknown origin\. Send them with --include-demo or --include-unknown\.$/m
    : new RegExp(`^vantio ${cmd}: left out 1 demo run\\(s\\) from vantio demo\\. Show them with --include-demo\\.$`, "m"));
  const DEMO_COUNT = (cmd) => (cmd === "export" ? "demo run(s) and" : "demo run(s) from vantio demo");

  for (const [cmd, args] of [
    ["coverage", ["coverage"]],
    ["destinations", ["destinations", "--dry-run"]],
    ["export", ["export", "--jsonl=-"]],
  ]) {
    test(`${cmd} text: one stderr line names the skipped demo runs`, () => {
      const { env } = homeWithRuns();
      const r = cli(env, args);
      assert.equal(r.status, 0, r.stderr);
      assert.match(r.stderr, DEMO_LINE(cmd));
      assert.equal(r.stderr.split(DEMO_COUNT(cmd)).length - 1, 1, r.stderr);
      assert.doesNotMatch(r.stdout, /demo run\(s\)|include-demo|optics-demo\.invalid/);
    });

    test(`${cmd} text: no demo line when no demo run was skipped (negative case)`, () => {
      const { env } = homeWithRuns();
      const r = cli(env, [...args, "--include-demo"]);
      assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stderr, /demo run\(s\)/);
    });
  }

  test("export --jsonl=- keeps stdout the same with and without demo runs on disk", () => {
    // Two homes with the same real runs. Only the first also has a demo run.
    const withDemoHome = homeWithRuns();
    const plainHome = homeWithRuns();
    const runs = join(plainHome.env.VANTIO_HOME, "runs");
    for (const name of readdirSync(runs)) {
      const log = JSON.parse(readFileSync(join(runs, name), "utf8"));
      if (log.calls.every((c) => c.hostname === "optics-demo.invalid")) rmSync(join(runs, name));
    }
    const withDemo = cli(withDemoHome.env, ["export", "--jsonl=-"]);
    const without = cli(plainHome.env, ["export", "--jsonl=-"]);
    assert.equal(withDemo.status, 0, withDemo.stderr);
    assert.equal(without.status, 0, without.stderr);
    assert.match(withDemo.stderr, DEMO_LINE("export"));
    assert.doesNotMatch(without.stderr, /demo run\(s\)/);
    const strip = (text) => text.split("\n").filter(Boolean).map((line) => {
      try { return JSON.stringify({ ...JSON.parse(line), time: null }); } catch { return line; }
    }).sort();
    assert.deepEqual(strip(withDemo.stdout), strip(without.stdout));
  });
});
