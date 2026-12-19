// VAN-584 + VAN-590: batched journal lines and live.jsonl rotation share one
// lock (journal.lock), in Node and in Python. No line is lost, written twice,
// or written to a file already rotated away; a reader following across
// rotations sees every line once; a dropped line is counted, never silent.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const FEATURES = join(__dirname, "..", "bin", "optics-features.cjs");
const VANTIO = join(__dirname, "..", "bin", "vantio.js");
const PY_PKG = join(__dirname, "..", "..", "vantio-agent-sdk-py");
const MAX = 4096;
const hasPython = spawnSync("python3", ["-c", "import sys; sys.exit(sys.version_info < (3, 9))"]).status === 0;

// Every child started here is tracked, so only these pids are ever killed.
const started = new Set();
function start(cmd, args, env) {
  const child = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: env.VANTIO_HOME, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  started.add(child);
  child.out = "";
  child.err = "";
  child.stdout.on("data", (c) => (child.out += c));
  child.stderr.on("data", (c) => (child.err += c));
  child.done = new Promise((resolve) => child.on("close", (code, signal) => { started.delete(child); resolve({ code, signal }); }));
  return child;
}
process.on("exit", () => { for (const child of started) try { child.kill("SIGKILL"); } catch { /* gone */ } });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) {
  const t0 = Date.now();
  while (!fn()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

// N calls to one destination, in bursts with pauses, so lines leave by the
// 64-line trigger, the timer and the exit flush. Prints "tick" every 50.
const NODE_WRITER = `
const features = require(process.env.FEATURES);
const meta = { program: "w-" + process.env.TAG, trace_id: "0xjournal", pid: process.pid, origin: "real" };
const total = Number(process.env.CALLS);
let i = 0;
function burst() {
  const n = 1 + Math.floor(Math.random() * 40);
  for (let k = 0; k < n && i < total; k++, i++) {
    features.noteLiveCall({ hostname: process.env.TAG + ".example.test", method: "POST", path: "/" + process.env.TAG + "/" + i }, meta, () => {});
    if (i % 50 === 0) process.stdout.write("tick " + i + "\\n");
  }
  if (i < total) setTimeout(burst, Math.floor(Math.random() * Number(process.env.PAUSE_MS || 8)));
}
burst();
`;

const PY_WRITER = `
import os, random, sys, time
sys.path.insert(0, os.environ["PY_PKG"])
from vantio import _http_observe as obs
tag = os.environ["TAG"]
total = int(os.environ["CALLS"])
pause = int(os.environ.get("PAUSE_MS") or 8) / 1000.0
i = 0
while i < total:
    n = 1 + random.randrange(40)
    for _ in range(n):
        if i >= total:
            break
        obs._note_live({"hostname": tag + ".example.test", "method": "POST", "path": "/" + tag + "/" + str(i), "ts": "2026-12-09T00:00:00+00:00"})
        if i % 50 == 0:
            sys.stdout.write("tick %d\\n" % i)
            sys.stdout.flush()
        i += 1
    time.sleep(random.random() * pause)
`;

function readLines(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

// For polling while a writer may still be appending: one appendFileSync can be
// seen half-written, so parse only the lines that already end with a newline.
// The assertions after the writers stop use readLines, which parses every line.
function readCompleteLines(path) {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text.slice(0, text.lastIndexOf("\n") + 1).split("\n").filter(Boolean).map((l) => JSON.parse(l));
}

test("readCompleteLines leaves out a half-written last line; readLines does not", () => {
  const dir = mkdtempSync(join(tmpdir(), "van584590-partial-"));
  try {
    const f = join(dir, "out.jsonl");
    writeFileSync(f, '{"a":1}\n{"b":');
    assert.deepEqual(readCompleteLines(f), [{ a: 1 }]);
    assert.throws(() => readLines(f), SyntaxError);
    writeFileSync(f, '{"a":1}\n{"b":2}\n');
    assert.deepEqual(readCompleteLines(f), [{ a: 1 }, { b: 2 }]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function startFollower(home) {
  const out = join(home, "follow.jsonl");
  const follow = start(process.execPath, [VANTIO, "export", "--follow", `--jsonl=${out}`], { VANTIO_HOME: home });
  return { follow, out };
}

async function stopFollower({ follow }) {
  follow.kill("SIGINT");
  return follow.done;
}

// { tag -> [call index, ...] } for lines with a /tag/i path, plus gap lines.
function byWriter(events) {
  const out = new Map();
  const gaps = [];
  for (const e of events) {
    if (e.kind === "journal_gap") { gaps.push(e); continue; }
    const [, tag, i] = String(e.path || "").split("/");
    if (!out.has(tag)) out.set(tag, []);
    const list = out.get(tag);
    // VAN-710: --follow exports a first call as its observation and then a
    // new_destination alert for the same call. Count the call once.
    if (e.kind === "new_destination" && list.length && list[list.length - 1] === Number(i)) continue;
    list.push(Number(i));
  }
  return { out, gaps };
}

const range = (n) => Array.from({ length: n }, (_v, i) => i);

test("4 Node + 4 Python writers x 500 calls, 4096-byte rotation, export --follow throughout: every call once, in order", { timeout: 240000, skip: hasPython ? false : "python3 not found" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584590-mix-"));
  const env = { VANTIO_HOME: home, FEATURES, PY_PKG, CALLS: "500", VANTIO_LIVE_JOURNAL_MAX_BYTES: String(MAX) };
  const follower = startFollower(home);
  try {
    await until(() => follower.follow.err.includes("Following live events"), 30000, "the follower");
    const writers = [];
    for (let k = 0; k < 4; k++) writers.push(start(process.execPath, ["-e", NODE_WRITER], { ...env, TAG: `n${k}` }));
    for (let k = 0; k < 4; k++) writers.push(start("python3", ["-c", PY_WRITER], { ...env, TAG: `p${k}` }));
    const rotations = new Set();
    let running = true;
    const watch = (async () => {
      while (running) {
        try { rotations.add(statSync(join(home, "live.jsonl.1"), { bigint: true }).ino); } catch { /* not rotated yet */ }
        await sleep(5);
      }
    })();
    const results = await Promise.all(writers.map((w) => w.done));
    running = false;
    await watch;
    results.forEach((r, n) => assert.equal(r.code, 0, writers[n].err));
    for (const w of writers) assert.doesNotMatch(w.err, /not written|could not record/, w.err);

    const files = [...readLines(join(home, "live.jsonl.1")), ...readLines(join(home, "live.jsonl"))];
    const tags = [0, 1, 2, 3].flatMap((k) => [`n${k}`, `p${k}`]);
    // The follower has everything once the files are quiet.
    // VAN-710: each writer's first call also exports one new_destination alert.
    await until(() => readCompleteLines(follower.out).length >= 8 * 500 + 8, 60000, `the follower (${readCompleteLines(follower.out).length} lines)`);
    await sleep(500);
    await stopFollower(follower);
    const followed = byWriter(readLines(follower.out));
    assert.deepEqual(followed.gaps, [], "no line was dropped");
    for (const tag of tags) assert.deepEqual(followed.out.get(tag), range(500), `follower: ${tag} every call once, in order`);
    assert.equal(readLines(follower.out).length, 8 * 500 + 8, "the follower sent no line twice (8 alerts)");

    // The kept files hold a suffix of each writer's calls, in order, no repeats.
    const kept = byWriter(files);
    assert.deepEqual(kept.gaps, []);
    for (const [tag, list] of kept.out) assert.deepEqual(list, list.length ? range(500).slice(500 - list.length) : [], `files: ${tag} tail in order`);
    // Every call is in the files or was emitted by the follower, exactly once
    // in each, and the union is every call.
    const union = new Set();
    for (const e of [...readLines(follower.out), ...files]) union.add(e.path);
    assert.equal(union.size, 8 * 500);
    // The journal was rotated while the follower read it (sampled every 5 ms).
    assert.ok(rotations.size >= 1, "the journal was rotated");
  } finally {
    if (started.has(follower.follow)) await stopFollower(follower);
    rmSync(home, { recursive: true, force: true });
  }
});

test("kill -9 of a writer mid-run: no other writer loses a line, and the killed writer's lines are an ordered prefix", { timeout: 240000, skip: hasPython ? false : "python3 not found" }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584590-kill-"));
  const env = { VANTIO_HOME: home, FEATURES, PY_PKG, CALLS: "400", PAUSE_MS: "20", VANTIO_LIVE_JOURNAL_MAX_BYTES: String(MAX) };
  const follower = startFollower(home);
  try {
    await until(() => follower.follow.err.includes("Following live events"), 30000, "the follower");
    const victim = start(process.execPath, ["-e", NODE_WRITER], { ...env, TAG: "k0" });
    const others = [
      start(process.execPath, ["-e", NODE_WRITER], { ...env, TAG: "n1" }),
      start(process.execPath, ["-e", NODE_WRITER], { ...env, TAG: "n2" }),
      start("python3", ["-c", PY_WRITER], { ...env, TAG: "p1" }),
      start("python3", ["-c", PY_WRITER], { ...env, TAG: "p2" }),
    ];
    await until(() => /tick 150/.test(victim.out), 60000, "the writer to be mid-run");
    victim.kill("SIGKILL");
    const killed = await victim.done;
    assert.equal(killed.signal, "SIGKILL");
    const results = await Promise.all(others.map((w) => w.done));
    results.forEach((r, n) => assert.equal(r.code, 0, others[n].err));
    await until(() => byWriter(readCompleteLines(follower.out)).out.get("p2")?.length === 400
      && ["n1", "n2", "p1"].every((t) => byWriter(readCompleteLines(follower.out)).out.get(t)?.length === 400), 60000, "the follower");
    await sleep(500);
    await stopFollower(follower);
    const followed = byWriter(readLines(follower.out));
    for (const tag of ["n1", "n2", "p1", "p2"]) assert.deepEqual(followed.out.get(tag), range(400), `${tag}: every call once, in order`);
    const mine = followed.out.get("k0") || [];
    // Its lines still queued in memory (at most one batch interval) died with it.
    assert.ok(mine.length > 0, "the killed writer had written lines");
    assert.deepEqual(mine, range(mine.length), "the killed writer's lines are an ordered prefix");
    assert.deepEqual(followed.gaps, []);
    // The killed writer did not leave a lock that holds the others up.
    assert.equal(existsSync(join(home, "journal.lock")), false);
  } finally {
    if (started.has(follower.follow)) await stopFollower(follower);
    rmSync(home, { recursive: true, force: true });
  }
});

test("a full queue drops lines with a count: journal lines plus the journal_gap count equal the calls", { timeout: 60000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584590-full-"));
  const script = `
const fs = require("node:fs");
const { join } = require("node:path");
const features = require(process.env.FEATURES);
const meta = { program: "agent.js", pid: process.pid };
features.noteLiveCall({ hostname: "full.example.test", path: "/0" }, meta);
const lock = join(process.env.VANTIO_HOME, "journal.lock");
fs.mkdirSync(lock);
fs.writeFileSync(join(lock, "owner"), String(process.pid));
for (let i = 1; i <= 10050; i++) features.noteLiveCall({ hostname: "full.example.test", path: "/" + i }, meta);
fs.rmSync(lock, { recursive: true });
features.flushLiveJournal(0);
process.stdout.write(JSON.stringify(features.liveJournalStats()) + "\\n");
`;
  try {
    const child = start(process.execPath, ["-e", script], { VANTIO_HOME: home, FEATURES });
    const { code } = await child.done;
    assert.equal(code, 0, child.err);
    const stats = JSON.parse(child.out.trim().split("\n").pop());
    assert.equal(stats.dropped.queue_full, 50);
    const lines = readLines(join(home, "live.jsonl"));
    const gaps = lines.filter((e) => e.kind === "journal_gap");
    assert.equal(gaps.length, 1);
    assert.equal(gaps[0].reason, "queue_full");
    assert.equal(lines.length - gaps.length + gaps[0].lines_dropped, 10051);
    assert.match(child.err, /live journal: 50 line\(s\) not written \(queue_full=50\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a journal lock still held at exit: the lines are counted and reported, not silently lost", { timeout: 60000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584590-exit-"));
  const lock = join(home, "journal.lock");
  mkdirSync(lock);
  // Held by this test process: alive, so it is not taken over.
  writeFileSync(join(lock, "owner"), String(process.pid));
  const script = `
const features = require(process.env.FEATURES);
for (let i = 0; i < 11; i++) features.noteLiveCall({ hostname: "exit.example.test", path: "/" + i }, { program: "agent.js" });
`;
  try {
    const t0 = Date.now();
    const child = start(process.execPath, ["-e", script], { VANTIO_HOME: home, FEATURES });
    const { code } = await child.done;
    assert.equal(code, 0, child.err);
    assert.match(child.err, /live journal: 11 line\(s\) not written \(exit_timeout=11\)/);
    assert.equal(existsSync(join(home, "live.jsonl")), false);
    assert.ok(Date.now() - t0 < 20000);
    // Negative case: with the lock free, nothing is reported and all lines land.
    rmSync(lock, { recursive: true });
    const again = start(process.execPath, ["-e", script], { VANTIO_HOME: home, FEATURES });
    assert.equal((await again.done).code, 0);
    assert.doesNotMatch(again.err, /not written/);
    assert.equal(readLines(join(home, "live.jsonl")).length, 11);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a lock left by a killed holder is taken over at once; a live holder's lock is left alone", { timeout: 60000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584590-dead-"));
  const lock = join(home, "journal.lock");
  try {
    const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), dead.stdout.trim());
    const script = `
const features = require(process.env.FEATURES);
features.noteLiveCall({ hostname: "dead.example.test", path: "/0" }, { program: "agent.js" });
process.stdout.write(String(require("node:fs").existsSync(process.env.VANTIO_HOME + "/live.jsonl")) + "\\n");
`;
    const child = start(process.execPath, ["-e", script], { VANTIO_HOME: home, FEATURES });
    assert.equal((await child.done).code, 0, child.err);
    assert.equal(child.out.trim(), "true", "written at once, not after the 10 s age rule");
    assert.equal(existsSync(lock), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a reader that has not finished live.jsonl.1 holds the rotation; past the hold size (4 MiB here) it is forced and the missed lines are counted", { timeout: 120000 }, async () => {
  const home = mkdtempSync(join(tmpdir(), "van584590-hold-"));
  const script = `
const fs = require("node:fs");
const { join } = require("node:path");
const features = require(process.env.FEATURES);
const home = process.env.VANTIO_HOME;
const live = join(home, "live.jsonl");
const meta = { program: "agent.js", pid: process.pid };
let i = 0;
const batch = (n) => { for (let k = 0; k < n; k++, i++) features.noteLiveCall({ hostname: "hold.example.test", path: "/" + i }, meta); features.flushLiveJournal(0); };
while (!fs.existsSync(live + ".1")) batch(1);
const firstIno = fs.statSync(live + ".1", { bigint: true }).ino.toString();
// A reader (this process: alive) that is at the start of live.jsonl.1.
fs.mkdirSync(join(home, "live.readers"), { recursive: true });
fs.writeFileSync(join(home, "live.readers", process.pid + ".json"), JSON.stringify({ pid: process.pid, ino: firstIno, offset: 0 }));
const unread = fs.readFileSync(live + ".1", "utf8").split("\\n").filter(Boolean).length;
while (fs.statSync(live).size < 3 * 1024 * 1024) batch(2000);
const held = fs.statSync(live + ".1", { bigint: true }).ino.toString() === firstIno;
while (fs.statSync(live + ".1", { bigint: true }).ino.toString() === firstIno) batch(2000);
const gap = JSON.parse(fs.readFileSync(live, "utf8").split("\\n")[0]);
process.stdout.write(JSON.stringify({ held, unread, gap, size: fs.statSync(live + ".1").size }) + "\\n");
`;
  try {
    const child = start(process.execPath, ["-e", script], { VANTIO_HOME: home, FEATURES, VANTIO_LIVE_JOURNAL_MAX_BYTES: String(MAX) });
    assert.equal((await child.done).code, 0, child.err);
    const r = JSON.parse(child.out.trim().split("\n").pop());
    assert.equal(r.held, true, "live.jsonl.1 was kept while the reader had not finished it");
    assert.equal(r.gap.kind, "journal_gap");
    assert.equal(r.gap.reason, "rotation_forced");
    assert.equal(r.gap.lines_dropped, r.unread);
    assert.ok(r.size >= 4 * 1024 * 1024, `${r.size}`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
