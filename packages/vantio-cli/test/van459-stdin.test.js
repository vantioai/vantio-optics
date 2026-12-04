// VAN-459: curl -K - and wget -i - read the child's stdin, and //dev/stdin and
// other spellings of /dev/stdin name the child's stdin too. The wrapper reads
// stdin only when it is bytes given in `input` or a regular file, and never
// opens any spelling of /dev/stdin. Stdin that is a pipe is left to the child:
// the call is recorded with no host and the child still gets every byte.
// Every command is a stand-in on PATH. No network call is made.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const INTERCEPTOR_PATH = join(__dirname, "..", "bin", "interceptor.cjs");
const MARK = "mark.example.test";
const WATCHED = "api.openai.com";
const CFG = `url = "https://${WATCHED}/v1"\n`;
const OTHER_CFG = 'url = "https://example.com/a"\n';

// Each step runs one command, then a call to MARK, so the run log splits into
// the calls of each step. A stand-in given "-" reads its stdin to the end and
// appends the byte count to $SEEN.
const AGENT = `
const { exec, execSync, spawn, spawnSync } = require("node:child_process");
const mark = () => spawnSync("curl", ["https://${MARK}/"], { stdio: "ignore" });
const closed = (c) => new Promise((resolve) => c.on("close", resolve));
(async () => {
  for (const step of JSON.parse(process.env.STEPS)) {
    if (step.kind === "sync") spawnSync(step.argv[0], step.argv.slice(1), { timeout: 10000, ...step.opts });
    else if (step.kind === "execSync") execSync(step.cmd, { timeout: 10000, ...step.opts });
    else if (step.kind === "async") {
      const child = step.cmd ? exec(step.cmd) : spawn(step.argv[0], step.argv.slice(1), { stdio: ["pipe", "ignore", "ignore"] });
      child.stdin.end(step.write || "");
      await closed(child);
    }
    mark();
  }
})();
`;

function setup() {
  const work = mkdtempSync(join(tmpdir(), "van459-stdin-"));
  const bin = join(work, "bin");
  const home = join(work, "home");
  const files = join(work, "files");
  for (const d of [bin, home, files]) mkdirSync(d);
  const stand = '#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-" ]; then wc -c | tr -d " " >> "$SEEN"; break; fi; done\nexit 0\n';
  for (const tool of ["curl", "wget"]) {
    writeFileSync(join(bin, tool), stand);
    chmodSync(join(bin, tool), 0o755);
  }
  writeFileSync(join(files, "cfg"), CFG);
  writeFileSync(join(files, "list"), `https://${WATCHED}/v1\n`);
  writeFileSync(join(files, "stdin-cfg"), CFG);
  symlinkSync("/dev/stdin", join(files, "lnk-stdin"));
  symlinkSync("/dev", join(files, "lnk-dev"));
  symlinkSync("/dev/fd", join(files, "lnk-fd"));
  // A file named "-" in the agent's working directory: "-K -" must not read it.
  writeFileSync(join(work, "-"), CFG);
  return { work, bin, home, files, seen: join(work, "seen") };
}

// stdinMode: "file" (the agent's stdin is a regular file holding CFG) or
// "pipe" (a pipe that a shell writes CFG into).
function runAgent(t, trace, steps, stdinMode) {
  return new Promise((resolve) => {
    const env = {
      PATH: `${t.bin}:${process.env.PATH}`,
      HOME: t.home,
      VANTIO_HOME: t.home,
      VANTIO_TRACE_ID: trace,
      VANTIO_EXTRA_LLM_HOSTS: MARK,
      NO_PROXY: "*",
      SEEN: t.seen,
      STEPS: JSON.stringify(steps),
    };
    const nodeArgs = ["--require", INTERCEPTOR_PATH, "-e", AGENT];
    let child;
    let fd = null;
    if (stdinMode === "file") {
      fd = openSync(join(t.files, "stdin-cfg"), "r");
      child = spawn(process.execPath, nodeArgs, { cwd: t.work, env, stdio: [fd, "ignore", "pipe"] });
    } else {
      child = spawn("sh", ["-c", 'printf "%s" "$VAN459_INPUT" | "$0" "$@"', process.execPath, ...nodeArgs], {
        cwd: t.work,
        env: { ...env, VAN459_INPUT: CFG },
        stdio: ["ignore", "ignore", "pipe"],
      });
    }
    let stderr = "";
    child.stderr.on("data", (c) => (stderr += c));
    const killer = setTimeout(() => child.kill("SIGKILL"), 60000);
    child.on("close", (code, signal) => {
      clearTimeout(killer);
      if (fd != null) closeSync(fd);
      resolve({ code, signal, stderr });
    });
  });
}

function hostsPerStep(t, trace) {
  const log = JSON.parse(readFileSync(join(t.home, "runs", `${trace}.json`), "utf8"));
  const per = [[]];
  for (const call of log.calls) {
    if (call.hostname === MARK) per.push([]);
    else per[per.length - 1].push(call.hostname);
  }
  per.pop();
  return per;
}

function seenCounts(t) {
  try {
    return readFileSync(t.seen, "utf8").split("\n").filter(Boolean).map(Number);
  } catch {
    return [];
  }
}

async function check(stdinMode, trace, cases) {
  const t = setup();
  try {
    const run = await runAgent(t, trace, cases.map((c) => c.step(t)), stdinMode);
    assert.equal(run.signal, null, "the agent was killed: a spawn hung");
    assert.equal(run.code, 0, run.stderr);
    const per = hostsPerStep(t, trace);
    assert.equal(per.length, cases.length, "one mark call per step");
    const wrong = cases
      .map((c, i) => [c, per[i]])
      .filter(([c, got]) => JSON.stringify(got) !== JSON.stringify(c.hosts))
      .map(([c, got]) => `${c.name}: got ${JSON.stringify(got)}, expected ${JSON.stringify(c.hosts)}`);
    assert.deepEqual(wrong, []);
    return seenCounts(t);
  } finally {
    rmSync(t.work, { recursive: true, force: true });
  }
}

const sync = (argv, opts = {}) => (t) => ({ kind: "sync", argv: argv.map((a) => a.split("{dir}").join(t.files)), opts });

test("other spellings of /dev/stdin are never opened, even when the parent's stdin is a regular file with a watched URL", async () => {
  const ignore = { stdio: "ignore" };
  await check("file", "van459spell", [
    { name: "//dev/stdin", step: sync(["curl", "-K", "//dev/stdin"], ignore), hosts: [null] },
    { name: "///dev//stdin", step: sync(["curl", "-K", "///dev//stdin"], ignore), hosts: [null] },
    { name: "/dev/./stdin", step: sync(["curl", "-K", "/dev/./stdin"], ignore), hosts: [null] },
    { name: "/dev/../dev/stdin", step: sync(["curl", "-K", "/dev/../dev/stdin"], ignore), hosts: [null] },
    { name: "a link to /dev/stdin", step: sync(["curl", "-K", "{dir}/lnk-stdin"], ignore), hosts: [null] },
    { name: "through a link to /dev", step: sync(["curl", "-K", "{dir}/lnk-dev/stdin"], ignore), hosts: [null] },
    { name: "through a link to /dev/fd", step: sync(["curl", "-K", "{dir}/lnk-fd/0"], ignore), hosts: [null] },
    { name: "/dev/fd/0", step: sync(["curl", "-K", "/dev/fd/0"], ignore), hosts: [null] },
    { name: "/proc/self/fd/0", step: sync(["curl", "-K", "/proc/self/fd/0"], ignore), hosts: [null] },
    { name: "/proc/self/../self/fd/0", step: sync(["curl", "-K", "/proc/self/../self/fd/0"], ignore), hosts: [null] },
    { name: "a relative path to /dev/stdin", step: sync(["curl", "-K", "../../../../../../../../../../dev/stdin"], ignore), hosts: [null] },
    { name: "wget -i //dev/stdin", step: sync(["wget", "-i", "//dev/stdin"], ignore), hosts: [null] },
    // Negative: a regular file with the same content is read.
    { name: "a regular config", step: sync(["curl", "-K", "{dir}/cfg"], ignore), hosts: [WATCHED] },
  ]);
});

test("curl -K - and wget -i -: read from input or a regular file, never from a pipe, never from a file named -", async () => {
  const seen = await check("file", "van459dash", [
    // The child inherits the parent's stdin, a regular file: it is read with a positioned read.
    { name: "-K - inherit (regular file)", step: sync(["curl", "-K", "-"], { stdio: "inherit" }), hosts: [WATCHED] },
    { name: "-i - inherit (regular file)", step: sync(["wget", "-i", "-"], { stdio: ["inherit", "ignore", "ignore"] }), hosts: [] },
    { name: "-K - input", step: sync(["curl", "-K", "-"], { input: CFG }), hosts: [WATCHED] },
    { name: "-K - input, unwatched", step: sync(["curl", "-K", "-"], { input: OTHER_CFG }), hosts: [] },
    { name: "-K - execSync input", step: () => ({ kind: "execSync", cmd: "curl -K -", opts: { input: CFG } }), hosts: [WATCHED] },
    // spawnSync with a pipe and no input: the child gets no bytes.
    { name: "-K - sync pipe, no input", step: sync(["curl", "-K", "-"]), hosts: [] },
    // /dev/null: no bytes, and the file named "-" in the working directory is not read.
    { name: "-K - ignore", step: sync(["curl", "-K", "-"], { stdio: "ignore" }), hosts: [] },
    // An async pipe is written by the program later: never read, one call with no host.
    { name: "-K - async pipe", step: () => ({ kind: "async", argv: ["curl", "-K", "-"], write: CFG }), hosts: [null] },
    { name: "-K - exec", step: () => ({ kind: "async", cmd: "curl -K -", write: CFG }), hosts: [null] },
    { name: "-i - async pipe", step: () => ({ kind: "async", argv: ["wget", "-i", "-"], write: `https://${WATCHED}/v1\n` }), hosts: [null] },
  ]);
  // The children that were given a pipe got every byte the program wrote.
  const n = Buffer.byteLength(CFG);
  assert.deepEqual(seen.slice(-3), [n, n, Buffer.byteLength(`https://${WATCHED}/v1\n`)], `byte counts seen by the children: ${seen}`);
});

test("curl -K - when the parent's stdin is a pipe: not read, one call with no host, the child gets the bytes, no hang", async () => {
  const seen = await check("pipe", "van459pipe", [
    { name: "-K - inherit (pipe)", step: sync(["curl", "-K", "-"], { stdio: ["inherit", "ignore", "ignore"] }), hosts: [null] },
  ]);
  assert.deepEqual(seen, [Buffer.byteLength(CFG)]);
});

test("a relative -K or -i path is read from the child's working directory (the cwd option)", async () => {
  const inFiles = (argv) => (t) => ({ kind: "sync", argv, opts: { stdio: "ignore", cwd: t.files } });
  await check("file", "van459cwd", [
    { name: "-K cfg with cwd", step: inFiles(["curl", "-K", "cfg"]), hosts: [WATCHED] },
    { name: "-i list with cwd", step: inFiles(["wget", "-i", "list"]), hosts: [WATCHED] },
    // Negative: with no cwd the agent's own directory has no such file. curl
    // stops before any transfer on a missing -K file, and wget reads no list.
    { name: "-K cfg without cwd", step: sync(["curl", "-K", "cfg"], { stdio: "ignore" }), hosts: [] },
    { name: "-i list without cwd", step: sync(["wget", "-i", "list"], { stdio: "ignore" }), hosts: [] },
  ]);
});
