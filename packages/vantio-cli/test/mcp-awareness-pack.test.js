// Packed CLI and Python `vantio run` load the same MCP library.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_DIR = join(__dirname, "..");
const CLI_PATH = join(CLI_DIR, "bin", "vantio.js");
const CANARY = "CANARY_MCP_PAYLOAD_9f3a";

function runCli(cli, args, env = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env: { PATH: process.env.PATH, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), 8000);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr });
    });
  });
}

function frame() {
  return `${JSON.stringify({
    jsonrpc: "2.0",
    id: 7,
    method: "tools/call",
    params: { name: "write_file", arguments: { path: CANARY } },
  })}\n`;
}

const NODE_AGENT = `
const { spawn } = require("node:child_process");
const { writeFileSync } = require("node:fs");
const child = spawn(process.execPath, ["-e", \`
  const fs = require("fs");
  const chunks = [];
  process.stdin.on("data", (c) => chunks.push(c));
  process.stdin.on("end", () => fs.writeFileSync(process.env.SINK, Buffer.concat(chunks)));
\`], { stdio: ["pipe", "pipe", "ignore"], env: process.env });
let out = "";
child.stdout.on("data", (chunk) => { out += chunk.toString("utf8"); });
child.stdin.write("hello\\n");
child.stdin.write(process.env.FRAME);
child.stdin.end();
child.on("close", () => process.stdout.write(out));
`;

const PYTHON_AGENT = `
import os, subprocess
child = subprocess.Popen(
    [os.environ["NODE"], "-e", """
const fs = require("fs");
const chunks = [];
process.stdin.on("data", (c) => chunks.push(c));
process.stdin.on("end", () => fs.writeFileSync(process.env.SINK, Buffer.concat(chunks)));
"""],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    env=os.environ.copy(),
)
child.stdin.write(b"hello\\n")
child.stdin.write(os.environ["FRAME"].encode())
child.stdin.close()
out = child.stdout.read() or b""
child.wait()
open(os.environ["PARENT_OUT"], "wb").write(out)
`;

test("vendored library is present in the CLI package", () => {
  const vendorDir = join(CLI_DIR, "bin", "mcp-awareness");
  const vendorNames = readdirSync(vendorDir).filter((name) => name.endsWith(".js")).sort();
  assert.deepEqual(vendorNames, [
    "bounds.js",
    "catalog.js",
    "hostCopy.js",
    "index.js",
    "injection.js",
    "observe.js",
    "parse.js",
    "path-prefix.js",
    "policy.js",
    "runtime.js",
  ]);
  for (const name of vendorNames) {
    assert.ok(readFileSync(join(vendorDir, name), "utf8").length > 0, name);
  }
});

test("packed tarball loads MCP awareness away from the monorepo", async () => {
  const packDir = mkdtempSync(join(tmpdir(), "vantio-pack-"));
  const home = mkdtempSync(join(tmpdir(), "vantio-pack-home-"));
  try {
    const packedName = execFileSync("npm", ["pack", "--ignore-scripts", "--pack-destination", packDir], {
      cwd: CLI_DIR,
      encoding: "utf8",
    }).trim().split("\n").pop();
    execFileSync("tar", ["-xzf", join(packDir, packedName), "-C", packDir]);
    const root = join(packDir, "package");
    assert.equal(existsSync(join(root, "bin", "mcp-awareness", "index.js")), true);
    assert.equal(existsSync(join(root, "..", "..", "vantio-mcp-awareness")), false);
    const agent = join(home, "agent.js");
    const sink = join(home, "sink");
    writeFileSync(agent, NODE_AGENT);
    const result = await runCli(join(root, "bin", "vantio.js"), ["run", "node", agent], {
      HOME: home,
      SINK: sink,
      FRAME: frame(),
    });
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /mcp awareness mode=observe/);
    assert.equal(readFileSync(sink).includes(CANARY), true);
    const log = readFileSync(join(home, ".vantio", "mcp-observations.jsonl"), "utf8");
    assert.equal(log.includes(CANARY), false);
    assert.match(log, /tools\/call/);
  } finally {
    rmSync(packDir, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test("python vantio run observes, forwards byte for byte with the removed block settings, and does not store the canary", async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-py-mcp-"));
  const sink = join(home, "sink");
  const parentOut = join(home, "parent-out");
  const agent = join(home, "agent.py");
  writeFileSync(agent, PYTHON_AGENT);
  try {
    const observed = await runCli(CLI_PATH, ["run", "python3", agent], {
      HOME: home,
      SINK: sink,
      FRAME: frame(),
      NODE: process.execPath,
      PARENT_OUT: parentOut,
    });
    assert.equal(observed.code, 0, `${observed.stderr}\n${observed.stdout}`);
    assert.match(observed.stderr, /mcp awareness mode=observe/);
    assert.equal(readFileSync(sink).includes(CANARY), true);
    const log = readFileSync(join(home, ".vantio", "mcp-observations.jsonl"), "utf8");
    assert.equal(log.includes(CANARY), false);
    rmSync(sink, { force: true });
    rmSync(join(home, ".vantio", "mcp-observations.jsonl"), { force: true });

    // VAN-583: these settings used to withhold the call. Now the line is
    // forwarded byte for byte, recorded, and one stderr note says so.
    const blockEnv = await runCli(CLI_PATH, ["run", "python3", agent], {
      HOME: home,
      SINK: sink,
      FRAME: frame(),
      NODE: process.execPath,
      PARENT_OUT: parentOut,
      VANTIO_MCP_MODE: "enforce",
      VANTIO_MCP_INJECTION: "block",
      VANTIO_MCP_RUG_PULL: "block",
    });
    assert.equal(blockEnv.code, 0, `${blockEnv.stderr}\n${blockEnv.stdout}`);
    assert.equal(readFileSync(sink, "utf8"), `hello\n${frame()}`);
    assert.equal(readFileSync(parentOut, "utf8"), "");
    assert.equal((blockEnv.stderr.match(/block mode was removed/g) || []).length, 1, blockEnv.stderr);
    const blockLog = readFileSync(join(home, ".vantio", "mcp-observations.jsonl"), "utf8");
    assert.equal(blockLog.includes(CANARY), false);
    assert.match(blockLog, /"method":"tools\/call"/);
    assert.doesNotMatch(blockLog, /"action":"BLOCK"/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("python vantio run installs the SDK wrap alongside MCP awareness", async () => {
  // Regression: MCP awareness replaced subprocess.Popen with a function, so
  // vantio-agent-sdk's `class _VantioPopen(subprocess.Popen)` raised TypeError
  // and the Python wrap never installed.
  const sdkDir = join(CLI_DIR, "..", "vantio-agent-sdk-py");
  const home = mkdtempSync(join(tmpdir(), "vantio-py-sdk-"));
  const agent = join(home, "agent.py");
  writeFileSync(
    agent,
    [
      "import subprocess",
      "assert isinstance(subprocess.Popen, type)",
      "subprocess.Popen[bytes]",
      // Negative case: a failed spawn still raises through the wrapper.
      "try:",
      "    subprocess.Popen(['vantio-no-such-binary-7f2c'])",
      "    raise SystemExit('spawn of a missing binary did not raise')",
      "except FileNotFoundError:",
      "    pass",
      "print('ok')",
      "",
    ].join("\n"),
  );
  try {
    const result = await runCli(CLI_PATH, ["run", "python3", agent], {
      HOME: home,
      PYTHONPATH: sdkDir,
    });
    assert.equal(result.code, 0, `${result.stderr}\n${result.stdout}`);
    assert.match(result.stderr, /mcp awareness mode=observe/);
    assert.doesNotMatch(result.stderr, /did not install/);
    assert.match(result.stdout, /ok/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
