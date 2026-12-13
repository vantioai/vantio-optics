// VAN-584: a destination this process has already recorded takes no seen lock
// and does not write seen-destinations.json; a busy lock never holds up a
// call; `vantio destinations` takes the same lock, so no update is lost.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FEATURES = join(__dirname, "..", "bin", "optics-features.cjs");
const VANTIO = join(__dirname, "..", "bin", "vantio.js");

function runNode(args, env, { timeoutMs = 60000 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      env: { PATH: process.env.PATH, HOME: env.VANTIO_HOME, ...env },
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

function lastJson(stdout) {
  return JSON.parse(stdout.trim().split("\n").filter((l) => l.startsWith("{")).pop());
}

// Counts synchronous fs writes. Installed before the module loads, because it
// takes its fs functions at require time.
const FS_SPY = `
const fs = require("node:fs");
const counts = {};
for (const name of ["writeFileSync", "renameSync", "mkdirSync", "appendFileSync", "rmSync", "rmdirSync", "openSync"]) {
  const real = fs[name];
  fs[name] = function (...args) { counts[name] = (counts[name] || 0) + 1; return real.apply(this, args); };
}
const features = require(process.env.FEATURES);
const total = () => Object.values(counts).reduce((a, b) => a + b, 0);
const reset = () => { for (const k of Object.keys(counts)) delete counts[k]; };
`;

test("a known destination takes no lock and does no synchronous write", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584-known-"));
  const script = `${FS_SPY}
const { statSync } = fs;
const seen = require("node:path").join(process.env.VANTIO_HOME, "seen-destinations.json");
const meta = { program: "agent.js", trace_id: "0xvan584", pid: process.pid };
const first = features.noteLiveCall({ hostname: "api.example.test", method: "POST", path: "/v1" }, meta);
const before = statSync(seen, { bigint: true });
reset();
const flags = [];
for (let i = 0; i < 50; i++) flags.push(features.noteLiveCall({ hostname: "api.example.test", method: "POST", path: "/v1" }, meta).flag);
const knownWrites = { ...counts };
setTimeout(() => {
  const after = statSync(seen, { bigint: true });
  reset();
  const other = features.noteLiveCall({ hostname: "other.example.test", method: "POST", path: "/v1" }, meta);
  const newWrites = total();
  const afterNew = statSync(seen, { bigint: true });
  process.stdout.write(JSON.stringify({
    first: first.flag,
    flags: [...new Set(flags)],
    knownWrites,
    seenUnchanged: before.mtimeNs === after.mtimeNs && before.ino === after.ino,
    other: other.flag,
    newWrites,
    seenChangedByNew: afterNew.mtimeNs !== after.mtimeNs || afterNew.ino !== after.ino,
  }) + "\\n");
}, 100);
`;
  try {
    const { code, stdout, stderr } = await runNode(["-e", script], { VANTIO_HOME: home, FEATURES });
    assert.equal(code, 0, stderr);
    const out = lastJson(stdout);
    assert.equal(out.first, "new_destination");
    assert.deepEqual(out.flags, [null], "a known destination never flags again");
    assert.deepEqual(out.knownWrites, {}, "no sync fs call on the known path");
    assert.equal(out.seenUnchanged, true, "seen-destinations.json is not rewritten");
    // Negative case: a new destination still takes the lock and writes.
    assert.equal(out.other, "new_destination");
    assert.ok(out.newWrites > 0);
    assert.equal(out.seenChangedByNew, true);
    // The journal still gets every call: 1 + 50 + 1 lines, written after the calls.
    const journal = readFileSync(join(home, "live.jsonl"), "utf8").trim().split("\n");
    assert.equal(journal.length, 52);
    assert.deepEqual(readdirSync(home).filter((n) => n.endsWith(".tmp")), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a busy seen lock does not hold up the call; the sighting is recorded later", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584-busy-"));
  const script = `
const fs = require("node:fs");
const { join } = require("node:path");
const features = require(process.env.FEATURES);
const lock = join(process.env.VANTIO_HOME, "seen.lock");
fs.mkdirSync(lock);
const meta = { program: "agent.js", trace_id: "0xbusy", pid: process.pid };
let later = null;
const t0 = performance.now();
const first = features.noteLiveCall({ hostname: "busy.example.test" }, meta, (event, err) => { later = { flag: event && event.flag, err: err && err.message }; });
const second = features.noteLiveCall({ hostname: "busy.example.test" }, meta, () => {});
const ms = performance.now() - t0;
const seenWhileBusy = fs.existsSync(join(process.env.VANTIO_HOME, "seen-destinations.json"));
setTimeout(() => {
  fs.rmdirSync(lock);
  setTimeout(() => {
    const seen = fs.readFileSync(join(process.env.VANTIO_HOME, "seen-destinations.json"), "utf8");
    process.stdout.write(JSON.stringify({ first, second, ms, seenWhileBusy, later, recorded: seen.includes("busy.example.test") }) + "\\n");
  }, 300);
}, 200);
`;
  try {
    const { code, stdout, stderr } = await runNode(["-e", script], { VANTIO_HOME: home, FEATURES });
    assert.equal(code, 0, stderr);
    const out = lastJson(stdout);
    assert.equal(out.first.deferred, true);
    assert.equal(out.second.deferred, true);
    assert.ok(out.ms < 50, `two calls on a busy lock took ${out.ms} ms`);
    assert.equal(out.seenWhileBusy, false);
    assert.deepEqual(out.later, { flag: "new_destination", err: null }, "the alert fires once, later");
    assert.equal(out.recorded, true);
    const journal = readFileSync(join(home, "live.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(journal.map((e) => e.flag), ["new_destination", null]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a lock still held at exit: the call is never delayed and the lock is left alone", { timeout: 30000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584-held-"));
  mkdirSync(join(home, "seen.lock"));
  const script = `
const features = require(process.env.FEATURES);
const t0 = performance.now();
const r = features.noteLiveCall({ hostname: "held.example.test" }, { program: "a" }, (e, err) => process.stderr.write("later:" + (err ? err.message : e.flag) + "\\n"));
process.stdout.write(JSON.stringify({ deferred: r.deferred, ms: performance.now() - t0 }) + "\\n");
`;
  try {
    const { code, stdout, stderr } = await runNode(["-e", script], { VANTIO_HOME: home, FEATURES });
    assert.equal(code, 0, stderr);
    const out = lastJson(stdout);
    assert.equal(out.deferred, true);
    assert.ok(out.ms < 50, `${out.ms} ms`);
    assert.match(stderr, /later:seen destination file is busy/);
    assert.deepEqual(readdirSync(home).sort(), ["seen.lock"]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("vantio destinations running next to a live run loses no update", { timeout: 120000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584-race-"));
  const stop = join(home, "stop");
  // Records a new destination on every timer tick until told to stop.
  const writer = `
const fs = require("node:fs");
const features = require(process.env.FEATURES);
const meta = { program: "agent.js", trace_id: "0xrace", pid: process.pid };
let n = 0; let errors = 0;
const onLater = (_e, err) => { if (err) errors += 1; };
function step() {
  if (fs.existsSync(process.env.STOP)) {
    process.on("exit", () => process.stdout.write(JSON.stringify({ n, errors }) + "\\n"));
    return;
  }
  try { features.noteLiveCall({ hostname: "h" + n + ".example.test" }, meta, onLater); } catch { errors += 1; }
  n += 1;
  setTimeout(step, 1);
}
step();
`;
  try {
    const live = runNode(["-e", writer], { VANTIO_HOME: home, FEATURES, STOP: stop }, { timeoutMs: 100000 });
    const runs = [];
    for (let i = 0; i < 12; i++) {
      runs.push(await runNode([VANTIO, "destinations", "--json"], { VANTIO_HOME: home }));
    }
    writeFileSync(stop, "");
    const { code, stdout, stderr } = await live;
    assert.equal(code, 0, stderr);
    for (const r of runs) assert.equal(r.code, 0, r.stderr);
    const { n, errors } = lastJson(stdout);
    assert.equal(errors, 0, stderr);
    assert.ok(n > 50, `only ${n} destinations were recorded`);
    const seen = JSON.parse(readFileSync(join(home, "seen-destinations.json"), "utf8"));
    const hosts = new Set(seen.pairs.map((p) => p.destination));
    const missing = [];
    for (let i = 0; i < n; i++) if (!hosts.has(`h${i}.example.test`)) missing.push(i);
    assert.deepEqual(missing, [], `${missing.length} of ${n} pairs were lost`);
    assert.doesNotMatch(stderr, /ENOENT/);
    assert.deepEqual(readdirSync(home).filter((name) => name.endsWith(".tmp")), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The hook the interceptor calls on every in-scope call, in 8 processes that
// share one VANTIO_HOME, against 1 process. The hook is timed rather than a
// whole HTTP round trip so the number shows the shared-home cost, not CPU
// sharing on a small CI host. VANTIO_SKIP_BENCH=1 skips it.
const BENCH_CHILD = `
const features = require(process.env.FEATURES);
const meta = { program: "agent.js", trace_id: "0xbench", pid: process.pid };
const call = () => ({ hostname: "api.openai.com", method: "POST", path: "/v1/chat/completions", bytes: 120, status: 200 });
features.noteLiveCall(call(), meta, () => {});
const startAt = Number(process.env.START_AT);
// Calls are 1-2 ms apart, as calls spread out by network round trips are, so
// 8 processes overlap without all waking at once on a small host's CPUs.
const pause = () => new Promise((resolve) => setTimeout(resolve, 1 + Math.floor(Math.random() * 2)));
async function go() {
  let total = 0;
  for (let i = 0; i < 200; i++) {
    const t0 = process.hrtime.bigint();
    features.noteLiveCall(call(), meta, () => {});
    total += Number(process.hrtime.bigint() - t0) / 1000;
    await pause();
  }
  process.stdout.write(JSON.stringify({ mean_us: total / 200 }) + "\\n");
}
setTimeout(go, Math.max(0, startAt - Date.now()));
`;

async function bench(processes) {
  const home = mkdtempSync(join(tmpdir(), "van584-bench-"));
  try {
    const startAt = Date.now() + 1500;
    const results = await Promise.all(Array.from({ length: processes }, () => runNode(
      ["-e", BENCH_CHILD],
      { VANTIO_HOME: home, FEATURES, START_AT: String(startAt) },
    )));
    const means = results.map((r) => {
      assert.equal(r.code, 0, r.stderr);
      return lastJson(r.stdout).mean_us;
    });
    // The mean over processes of each process's mean per call.
    return means.reduce((a, b) => a + b, 0) / means.length;
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test("8 processes sharing one home stay within 2x of 1 process per call", {
  timeout: 120000,
  skip: process.env.VANTIO_SKIP_BENCH === "1" ? "VANTIO_SKIP_BENCH=1" : false,
}, async () => {
  // The 1-process reference has a floor of 250 µs. Lock waits cost
  // milliseconds (the old code: 2-5 ms per call alone, about 24 ms with 8);
  // below that the ratio measures CPU sharing between 8 processes on a small
  // host, not the shared home. One re-measure absorbs a noisy neighbour.
  let one = 0;
  let eight = 0;
  let ratio = Infinity;
  for (let attempt = 0; attempt < 2 && ratio > 2; attempt++) {
    one = await bench(1);
    eight = await bench(8);
    ratio = eight / Math.max(one, 250);
    process.stdout.write(`# VAN-584 bench: 1 process ${one.toFixed(1)} µs/call, 8 processes ${eight.toFixed(1)} µs/call, ratio ${ratio.toFixed(2)} (cpus ${cpus().length})\n`);
  }
  assert.ok(ratio <= 2, `8 processes: ${eight} µs/call, 1 process: ${one} µs/call`);
});

// Journal lines for known destinations are batched (VAN-584): every 250 ms,
// at 64 lines, and at exit. `vantio export --follow` must still see every
// call, in order per process, soon after the calls.
test("export --follow sees every call, in order, within one flush interval", { timeout: 60000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584-follow-"));
  const out = join(home, "out.jsonl");
  const follow = spawn(process.execPath, [VANTIO, "export", "--follow", `--jsonl=${out}`], {
    env: { PATH: process.env.PATH, HOME: home, VANTIO_HOME: home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let followErr = "";
  follow.stderr.on("data", (c) => (followErr += c));
  const caller = `
const features = require(process.env.FEATURES);
const meta = { program: "agent.js", trace_id: "0xfollow", pid: process.pid, origin: "real" };
for (let i = 0; i < 21; i++) features.noteLiveCall({ hostname: "follow.example.test", method: "POST", path: "/v1/" + i }, meta, () => {});
process.stdout.write("done\\n");
setTimeout(() => {}, 4000); // stay alive: the exit flush must not be what writes the lines
`;
  try {
    await new Promise((resolve) => {
      const check = () => (followErr.includes("Following live events") ? resolve() : setTimeout(check, 20));
      check();
    });
    const child = spawn(process.execPath, ["-e", caller], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_HOME: home, FEATURES },
      stdio: ["ignore", "pipe", "pipe"],
    });
    await new Promise((resolve) => child.stdout.on("data", (c) => { if (String(c).includes("done")) resolve(); }));
    const t0 = Date.now();
    const journal = join(home, "live.jsonl");
    const lineCount = () => {
      try { return readFileSync(journal, "utf8").trim().split("\n").length; } catch { return 0; }
    };
    while (lineCount() < 21 && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 10));
    const journalMs = Date.now() - t0;
    assert.equal(lineCount(), 21);
    // 250 ms flush interval plus scheduling slack on a loaded host.
    assert.ok(journalMs < 750, `the journal took ${journalMs} ms`);
    const read = () => {
      try { return readFileSync(out, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    };
    // VAN-710: the first call is exported as its observation plus a
    // new_destination alert, as a one-shot export does: 21 calls, 22 events.
    while (read().length < 22 && Date.now() - t0 < 10000) await new Promise((r) => setTimeout(r, 50));
    const events = read();
    const observations = events.filter((e) => e.kind === "observation");
    assert.deepEqual(observations.map((e) => e.path), Array.from({ length: 21 }, (_v, i) => `/v1/${i}`));
    const alerts = events.filter((e) => e.kind === "new_destination");
    assert.deepEqual(alerts.map((e) => e.path), ["/v1/0"]);
    assert.equal(events.length, 22);
    child.kill("SIGKILL");
  } finally {
    follow.kill("SIGINT");
    await new Promise((resolve) => follow.on("close", resolve));
    rmSync(home, { recursive: true, force: true });
  }
});

test("8 processes sharing one home lose no journal line and keep each process's order", { timeout: 60000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584-lines-"));
  // Bursts and pauses, so lines leave by the 64-line trigger, the timer and the exit flush.
  const writer = `
const features = require(process.env.FEATURES);
const meta = { program: "agent.js", trace_id: "0xlines", pid: process.pid };
let i = 0;
function burst() {
  const n = 1 + Math.floor(Math.random() * 90);
  for (let k = 0; k < n && i < 200; k++, i++) {
    features.noteLiveCall({ hostname: "lines.example.test", method: "POST", path: "/" + process.env.TAG + "/" + i }, meta, () => {});
  }
  if (i < 200) setTimeout(burst, Math.floor(Math.random() * 300));
}
burst();
`;
  try {
    const runs = await Promise.all(Array.from({ length: 8 }, (_v, n) => runNode(["-e", writer], { VANTIO_HOME: home, FEATURES, TAG: `p${n}` })));
    for (const r of runs) assert.equal(r.code, 0, r.stderr);
    const lines = readFileSync(join(home, "live.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(lines.length, 8 * 200);
    for (let n = 0; n < 8; n++) {
      const mine = lines.filter((e) => e.path.startsWith(`/p${n}/`)).map((e) => Number(e.path.split("/")[2]));
      assert.deepEqual(mine, Array.from({ length: 200 }, (_v, i) => i), `process p${n} order`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
