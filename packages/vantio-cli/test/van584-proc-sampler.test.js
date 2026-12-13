// VAN-584: the 20 ms /proc sampler reads only the wrapped tree, and reads the
// TCP tables only for sockets it has not resolved yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const proc = require("../bin/optics-proc.cjs");

const TCP_HEADER = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n";
// 203.0.113.50:443, established.
const tcpRow = (inode) => `   0: 0100007F:3039 327100CB:01BB 01 00000000:00000000 00:00000000 00000000     0        0 ${inode} 1 0000000000000000 100 0 0 10 0\n`;

function addProc(root, pid, ppid, argv, { children, sockets = [] } = {}) {
  mkdirSync(join(root, String(pid), "fd"), { recursive: true });
  writeFileSync(join(root, String(pid), "stat"), `${pid} (${argv[0]}) S ${ppid} 0 0\n`);
  writeFileSync(join(root, String(pid), "cmdline"), argv.join("\0") + "\0");
  if (children) {
    mkdirSync(join(root, String(pid), "task", String(pid)), { recursive: true });
    writeFileSync(join(root, String(pid), "task", String(pid), "children"), children.map((c) => `${c} `).join(""));
  }
  sockets.forEach((inode, i) => symlinkSync(`socket:[${inode}]`, join(root, String(pid), "fd", String(10 + i))));
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "vantio-van584-proc-"));
  mkdirSync(join(root, "net"), { recursive: true });
  writeFileSync(join(root, "hosts"), "203.0.113.50 example.test\n");
  return root;
}

test("children files: the tree is walked from the root, other processes are not read", () => {
  const root = fixture();
  try {
    addProc(root, 11, 1, ["sh", "-c", "agent"], { children: [12] });
    addProc(root, 12, 11, ["node", "agent.js"], { children: [], sockets: [4242] });
    // Its stat says parent 11, but 11's children file does not list it: only
    // the processes the children files name are read.
    addProc(root, 13, 11, ["curl"], { children: [] });
    writeFileSync(join(root, "net", "tcp"), TCP_HEADER + tcpRow(4242));
    const snap = proc.sampleWrappedTree(root, 11, "203.0.113.50 example.test\n");
    assert.deepEqual(snap.processes.map((p) => `${p.pid}:${p.ppid}:${p.program}`).sort(), ["11:1:sh", "12:11:node"]);
    assert.deepEqual(snap.connections, [{ pid: 12, ppid: 11, program: "node", destination: "example.test", ip: "203.0.113.50", port: 443 }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("no children files: falls back to the full process table (negative case)", () => {
  const root = fixture();
  try {
    addProc(root, 11, 1, ["bash"]);
    addProc(root, 12, 11, ["curl"], { sockets: [4242] });
    addProc(root, 99, 1, ["other"], { sockets: [4243] });
    writeFileSync(join(root, "net", "tcp"), TCP_HEADER + tcpRow(4242) + tcpRow(4243));
    const snap = proc.sampleWrappedTree(root, 11, "");
    assert.deepEqual(snap.processes.map((p) => p.program).sort(), ["bash", "curl"]);
    assert.deepEqual(snap.connections.map((c) => `${c.pid}:${c.destination}`), ["12:203.0.113.50"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a resolved socket is not looked up again; an unresolved one is rechecked", () => {
  const root = fixture();
  try {
    addProc(root, 11, 1, ["node", "agent.js"], { children: [], sockets: [4242, 5000] });
    writeFileSync(join(root, "net", "tcp"), TCP_HEADER + tcpRow(4242));
    const sampler = proc.createWrapSampler({ procRoot: root, rootPid: 11, hostsPath: join(root, "hosts"), intervalMs: 0 });
    assert.deepEqual(sampler.snapshot().connections.map((c) => c.destination), ["example.test"]);
    // A table that no longer lists 4242 does not drop it: its remote address
    // is kept. Socket 5000 was not in the table (a unix socket, or a TCP
    // socket not connected yet); snapshot() checks it again and finds it.
    writeFileSync(join(root, "net", "tcp"), TCP_HEADER + tcpRow(5000).replace("01BB", "0050"));
    const after = sampler.stop().connections.map((c) => `${c.destination}:${c.port}`).sort();
    assert.deepEqual(after, ["example.test:443", "example.test:80"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// VAN-584: the wrapper reads /proc every 20 ms for every program by default.
// 250 ms is opt-in through VANTIO_PROC_SAMPLE_INTERVAL_MS. The wrapper alone is
// traced (no -f): each sample opens /proc/<child>/task once.
const STRACE = ["/usr/bin/strace", "/bin/strace"].find((p) => existsSync(p));
const VANTIO = fileURLToPath(new URL("../bin/vantio.js", import.meta.url));

function sampleCount(args, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "vantio-van584-strace-"));
  try {
    const out = join(dir, "trace.txt");
    const res = spawnSync(STRACE, ["-o", out, "-e", "trace=openat", process.execPath, VANTIO, "run", ...args], {
      env: { PATH: process.env.PATH, HOME: dir, VANTIO_HOME: join(dir, ".vantio"), VANTIO_TELEMETRY_DISABLED: "1", ...extraEnv },
      encoding: "utf8",
      timeout: 60000,
    });
    assert.equal(res.status, 0, res.stderr);
    return readFileSync(out, "utf8").split("\n").filter((l) => /openat\(.*"\/proc\/\d+\/task"/.test(l)).length;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test("a Node program is sampled every 20 ms by default, and every 250 ms when the variable says 250", {
  skip: process.platform !== "linux" ? "needs Linux /proc" : (STRACE ? false : "needs strace"),
  timeout: 120000,
}, () => {
  // About 2 s each: about 100 samples at 20 ms, 8-9 at 250 ms.
  const nodeArgs = [process.execPath, "-e", "setTimeout(() => {}, 2000)"];
  const byDefault = sampleCount(nodeArgs);
  const optIn = sampleCount(nodeArgs, { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250" });
  assert.ok(byDefault >= 40, `node run, default: ${byDefault} samples in 2 s`);
  assert.ok(optIn >= 3 && optIn <= 25, `node run, 250 ms: ${optIn} samples in 2 s`);
});

// VAN-584 + VAN-709: the interval goes through procSampleIntervalMs, so the
// record writes sampler_interval_ms and, above 20 ms, the "sampling interval
// <n>ms" partial rule applies.
function runRecord(trace, args, extraEnv = {}) {
  const home = mkdtempSync(join(tmpdir(), "vantio-van584-rec-"));
  try {
    const env = { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1", VANTIO_TRACE_ID: trace, ...extraEnv };
    const run = spawnSync(process.execPath, [VANTIO, "run", ...args], { env, encoding: "utf8", timeout: 60000 });
    assert.equal(run.status, 0, run.stderr);
    const record = JSON.parse(readFileSync(join(home, ".vantio", "runs", `${trace}.json`), "utf8"));
    const prove = spawnSync(process.execPath, [VANTIO, "prove", `--run=${trace}`, "--json"], { env, encoding: "utf8", timeout: 60000 });
    assert.equal(prove.status, 0, prove.stderr);
    return { record, completeness: JSON.parse(prove.stdout).completeness };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const NODE_NATIVE_CHILD = "require('node:child_process').spawn('sleep', ['1.2'], { stdio: 'ignore' }); setTimeout(() => {}, 1500)";
const linuxOnly = { skip: process.platform !== "linux" && "needs Linux /proc", timeout: 120000 };

test("a Node program with a native child at the default samples at 20 ms and stays complete", linuxOnly, () => {
  const { record, completeness } = runRecord("van584s20nodenative", [process.execPath, "-e", NODE_NATIVE_CHILD]);
  assert.equal(record.sampler_interval_ms, 20);
  assert.equal(record.sampling_gap, null);
  assert.equal(completeness.state, "complete", JSON.stringify(completeness));
});

test("VANTIO_PROC_SAMPLE_INTERVAL_MS=250 with a native child reads partial: sampling interval 250ms", linuxOnly, () => {
  const { record, completeness } = runRecord("van584s250nodenative", [process.execPath, "-e", NODE_NATIVE_CHILD], { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250" });
  assert.equal(record.sampler_interval_ms, 250);
  assert.equal(record.sampling_gap, "native_child");
  assert.equal(completeness.state, "partial", JSON.stringify(completeness));
  assert.equal(completeness.reason, "sampling interval 250ms");
});

test("negative: VANTIO_PROC_SAMPLE_INTERVAL_MS=250 with a pure Node program stays complete", linuxOnly, () => {
  const { record, completeness } = runRecord("van584s250nodepure", [process.execPath, "-e", "setTimeout(() => {}, 1200)"], { VANTIO_PROC_SAMPLE_INTERVAL_MS: "250" });
  assert.equal(record.sampler_interval_ms, 250);
  assert.equal(record.sampling_gap, null);
  assert.equal(completeness.state, "complete", JSON.stringify(completeness));
});

test("negative: a native program samples at 20 ms with no sampling gap", linuxOnly, () => {
  const { record, completeness } = runRecord("van584s20native", ["sleep", "1"]);
  assert.equal(record.sampler_interval_ms, 20);
  assert.equal(record.sampling_gap, null);
  assert.doesNotMatch(String(completeness.reason), /sampling interval/, JSON.stringify(completeness));
});
