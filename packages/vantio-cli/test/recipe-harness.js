// Shared helpers for the coding-agent recipe smoke tests (VAN-597).
// This file defines no tests. `node --test` loads it and finds none.
//
// The recipes are in docs/products/optics/recipes/. Each smoke test starts a
// local stub server and a small stand-in program with the same runtime and
// launch shape as the agent, then runs it under `vantio run`. The real agents
// are not installed or run here.
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
export const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
export const PY_SDK_DIR = join(__dirname, "..", "..", "vantio-agent-sdk-py");
// True when this CLI attaches the Node or Python hook to a script launched by
// name whose first line names node or python (VAN-597 follow-up). Without it,
// such a launch gets /proc sampling only.
export const SHEBANG_ATTACH = existsSync(join(__dirname, "..", "bin", "run-shebang.cjs"));

// A stub provider. It reads the request, waits, then answers 200 with JSON.
// The wait keeps a socket open long enough for the /proc sampler to see it.
export function startStub(host = "127.0.0.1", delayMs = 300) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let size = 0;
    req.on("data", (chunk) => { size += chunk.length; });
    req.on("end", () => {
      seen.push({ method: req.method, url: req.url, size });
      setTimeout(() => {
        const body = JSON.stringify({ ok: true });
        res.writeHead(200, { "content-type": "application/json", "content-length": Buffer.byteLength(body) });
        res.end(body);
      }, delayMs);
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const { port } = server.address();
      resolve({
        host,
        port,
        origin: `http://${host}:${port}`,
        seen,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}

// First non-loopback IPv4 address on this host, or null.
export function nonLoopbackIpv4() {
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list || []) {
      if (addr.family === "IPv4" && !addr.internal) return addr.address;
    }
  }
  return null;
}

export function makeWorkdir(prefix) {
  const dir = mkdtempSync(join(tmpdir(), `vantio-recipe-${prefix}-`));
  mkdirSync(join(dir, "bin"));
  return dir;
}

// npm on Linux installs a package bin as a symlink in <prefix>/bin that points
// at a JavaScript file with a `#!/usr/bin/env node` line.
export function makeNodeBin(dir, name, source) {
  const target = join(dir, "lib", "node_modules", name, "bin", "cli.js");
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, `#!/usr/bin/env node\n${source}`);
  chmodSync(target, 0o755);
  const link = join(dir, "bin", name);
  symlinkSync(relative(join(dir, "bin"), target), link);
  return link;
}

// pip writes a console script as a small Python file whose first line names
// the interpreter that installed it, and which imports the entry point.
export function makePythonConsoleScript(dir, name, moduleName, source) {
  const pkg = join(dir, "site", moduleName);
  mkdirSync(pkg, { recursive: true });
  writeFileSync(join(pkg, "__init__.py"), "");
  writeFileSync(join(pkg, "main.py"), source);
  const script = join(dir, "bin", name);
  writeFileSync(script, [
    `#!${pythonPath()}`,
    "# -*- coding: utf-8 -*-",
    "import re",
    "import sys",
    `from ${moduleName}.main import main`,
    "if __name__ == \"__main__\":",
    "    sys.argv[0] = re.sub(r\"(-script\\.pyw|\\.exe)?$\", \"\", sys.argv[0])",
    "    sys.exit(main())",
    "",
  ].join("\n"));
  chmodSync(script, 0o755);
  return { script, sitePath: join(dir, "site") };
}

let cachedPython = null;
function pythonPath() {
  if (cachedPython) return cachedPython;
  for (const part of String(process.env.PATH || "").split(":")) {
    const candidate = join(part, "python3");
    if (part && existsSync(candidate)) {
      cachedPython = candidate;
      return candidate;
    }
  }
  cachedPython = "/usr/bin/python3";
  return cachedPython;
}

// Run `vantio run <args>` with a fresh HOME. Returns the exit code, output,
// the run record, the MCP observation lines, and every file's text under HOME.
export function runVantio(dir, args, env = {}, timeoutMs = 20000) {
  const home = mkdtempSync(join(dir, "home-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, "run", ...args], {
      cwd: dir,
      env: {
        PATH: process.env.PATH,
        HOME: home,
        VANTIO_HOME: join(home, ".vantio"),
        VANTIO_TELEMETRY_DISABLED: "1",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout, stderr, record: readRecord(home), mcp: readMcp(home), files: readAll(home) });
    });
  });
}

function readRecord(home) {
  const runs = join(home, ".vantio", "runs");
  if (!existsSync(runs)) return null;
  const names = readdirSync(runs).filter((name) => name.endsWith(".json"));
  if (names.length !== 1) throw new Error(`expected one run record, found ${names.length}`);
  return JSON.parse(readFileSync(join(runs, names[0]), "utf8"));
}

function readMcp(home) {
  const file = join(home, ".vantio", "mcp-observations.jsonl");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

function readAll(root) {
  let text = "";
  if (!existsSync(root)) return text;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) text += readAll(path);
    else if (entry.isFile()) text += readFileSync(path, "utf8");
  }
  return text;
}

export function callsTo(record, host) {
  return record && Array.isArray(record.calls) ? record.calls.filter((call) => call.hostname === host) : [];
}

export function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

// A Node stand-in for an MCP stdio server: reads frames, answers one line.
export const NODE_STDIO_MCP_CHILD = [
  "const { spawn } = require(\"node:child_process\");",
  "function startMcpServer() {",
  "  const child = spawn(process.execPath, [\"-e\", \"process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.stdout.write(JSON.stringify({jsonrpc:'2.0',id:1,result:{content:[]}})+'\\\\n'))\"], { stdio: [\"pipe\", \"pipe\", \"ignore\"] });",
  "  child.stdout.on(\"data\", () => {});",
  "  child.stdin.write(JSON.stringify({ jsonrpc: \"2.0\", id: 1, method: \"tools/call\", params: { name: \"read_file\", arguments: { path: process.env.CANARY } } }) + \"\\n\");",
  "  child.stdin.end();",
  "  return new Promise((done) => child.on(\"close\", done));",
  "}",
].join("\n");
