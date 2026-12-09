// VAN-584: the 20 ms /proc sampler reads only the wrapped tree, and reads the
// TCP tables only for sockets it has not resolved yet.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
    assert.deepEqual(snap.connections, [{ pid: 12, ppid: 11, program: "node", destination: "example.test", port: 443 }]);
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
