// VAN-605: `vantio export --syslog=<file>` and `--syslog=-` exit 0 after the
// write. UDP and TCP targets are unchanged. A failed write or send exits 1.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import dgram from "node:dgram";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI_PATH = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "vantio.js");
const SYSLOG_LINE = /^<\d+>1 \S+ \S+ vantio \S+ (observation|new_destination) - \{/;

function homeWithRun() {
  const home = mkdtempSync(join(tmpdir(), "van605-"));
  const runs = join(home, ".vantio", "runs");
  mkdirSync(runs, { recursive: true });
  const call = { hostname: "llm.example.test", provider: "unknown", bytes: 300, action: "OBSERVED", mediation: "node_curl", method: "POST" };
  writeFileSync(join(runs, "van605run.json"), JSON.stringify({
    vantio_run_log: "1",
    trace_id: "van605run",
    program: "agent.js",
    origin: "real",
    generated_at: new Date().toISOString(),
    started_at: new Date().toISOString(),
    summary: { total_calls: 1, total_bytes: 300, hosts: ["llm.example.test"] },
    calls: [call],
  }));
  return home;
}

// A preload that records and refuses every socket the CLI tries to open.
// The file and stdout targets must open none.
const NET_SENTINEL = `
const fs = require("node:fs");
const net = require("node:net");
const dgram = require("node:dgram");
const mark = process.env.VAN605_NET_MARK;
function refuse(name) {
  return function () {
    fs.appendFileSync(mark, name + "\\n");
    throw new Error("van605 sentinel: " + name + " was called");
  };
}
net.connect = refuse("net.connect");
net.createConnection = refuse("net.createConnection");
net.Socket.prototype.connect = refuse("net.Socket.connect");
dgram.createSocket = refuse("dgram.createSocket");
`;

function sentinel(home) {
  const preload = join(home, "net-sentinel.cjs");
  writeFileSync(preload, NET_SENTINEL);
  const mark = join(home, "net-attempts.txt");
  return {
    env: { NODE_OPTIONS: `--require=${preload}`, VAN605_NET_MARK: mark },
    attempts: () => (existsSync(mark) ? readFileSync(mark, "utf8").split("\n").filter(Boolean) : []),
  };
}

// One run has one observation and one new destination: two syslog lines.
function assertOneCopy(lines) {
  assert.equal(lines.length, 2, lines.join("\n"));
  assert.equal(new Set(lines).size, lines.length, lines.join("\n"));
  for (const line of lines) assert.match(line, SYSLOG_LINE);
  assert.deepEqual(lines.map((line) => line.split(" ")[5]).sort(), ["new_destination", "observation"]);
}

function runExport(home, args, extraEnv = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, "export", ...args], {
      env: { PATH: process.env.PATH, HOME: home, ...extraEnv },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => { clearTimeout(killer); resolve({ code, stdout, stderr }); });
  });
}

const seenFile = (home) => join(home, ".vantio", "seen-destinations.json");

test("--syslog=<file>: exit 0, one copy of the lines, and no socket opened", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const net = sentinel(home);
  const out = join(home, "out", "optics.syslog");
  const got = await runExport(home, [`--syslog=${out}`], net.env);
  assert.equal(got.code, 0, got.stderr);
  assert.equal(got.stderr, "");
  assert.deepEqual(net.attempts(), []);
  const text = readFileSync(out, "utf8");
  assert.ok(text.endsWith("\n"));
  assertOneCopy(text.split("\n").filter(Boolean));
  assert.match(text, /llm\.example\.test/);
  // Nothing went to stdout but the summary line.
  assert.doesNotMatch(got.stdout, /^</m);
  assert.equal(existsSync(seenFile(home)), true);
});

test("--syslog=-: exit 0, one copy of the lines on stdout, and no socket opened", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const net = sentinel(home);
  const got = await runExport(home, ["--syslog=-"], net.env);
  assert.equal(got.code, 0, got.stderr);
  // VAN-588 (#111): with stdout as a sink, the status line goes to stderr.
  assert.equal(got.stderr, "Exported 2 event(s) to syslog.\n");
  assert.deepEqual(net.attempts(), []);
  assert.deepEqual(got.stdout.split("\n").filter(Boolean).filter((line) => !line.startsWith("<")), []);
  assertOneCopy(got.stdout.split("\n").filter((line) => line.startsWith("<")));
  assert.equal(existsSync(seenFile(home)), true);
});

test("control: the socket sentinel sees a UDP send", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const net = sentinel(home);
  const got = await runExport(home, ["--syslog=udp://127.0.0.1:9"], net.env);
  assert.equal(got.code, 1);
  assert.ok(net.attempts().length > 0, "the sentinel did not see the socket");
});

test("--syslog=udp:// is unchanged: the listener gets the lines and the command exits 0", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const udp = dgram.createSocket("udp4");
  const messages = [];
  udp.on("message", (buf) => messages.push(buf.toString("utf8")));
  await new Promise((resolve) => udp.bind(0, "127.0.0.1", resolve));
  try {
    const got = await runExport(home, [`--syslog=udp://127.0.0.1:${udp.address().port}`]);
    assert.equal(got.code, 0, got.stderr);
    const deadline = Date.now() + 2000;
    while (messages.length < 2 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(messages.length >= 2, messages.join("\n"));
    for (const message of messages) assert.match(message, SYSLOG_LINE);
  } finally {
    udp.close();
  }
});

test("--syslog=tcp:// is unchanged: the listener gets the lines and the command exits 0", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  let received = "";
  const server = createServer((socket) => socket.on("data", (c) => (received += c)));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const got = await runExport(home, [`--syslog=tcp://127.0.0.1:${server.address().port}`]);
    assert.equal(got.code, 0, got.stderr);
    const deadline = Date.now() + 2000;
    while (!received.includes("llm.example.test") && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
    const lines = received.split("\n").filter(Boolean);
    assert.ok(lines.length >= 2, received);
    for (const line of lines) assert.match(line, SYSLOG_LINE);
  } finally {
    server.close();
  }
});

test("negative: a syslog file that cannot be written exits 1 and keeps the seen file unwritten", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const blocker = join(home, "not-a-dir");
  writeFileSync(blocker, "x");
  const got = await runExport(home, [`--syslog=${join(blocker, "optics.syslog")}`]);
  assert.equal(got.code, 1);
  assert.match(got.stderr, /vantio export:/);
  assert.equal(existsSync(seenFile(home)), false);
});

test("negative: a TCP syslog target that refuses the connection exits 1 and keeps the seen file unwritten", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const got = await runExport(home, [`--syslog=tcp://127.0.0.1:${port}`]);
  assert.equal(got.code, 1);
  assert.match(got.stderr, /vantio export:/);
  assert.equal(existsSync(seenFile(home)), false);
});

test("negative: a file target that succeeds does not hide a failing second destination", { timeout: 30000 }, async () => {
  const home = homeWithRun();
  const out = join(home, "optics.syslog");
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  const got = await runExport(home, [`--syslog=${out}`, `--webhook=http://127.0.0.1:${port}/hook`]);
  assert.equal(got.code, 1);
  assert.match(got.stderr, /vantio export:/);
  assert.equal(existsSync(seenFile(home)), false);
});
