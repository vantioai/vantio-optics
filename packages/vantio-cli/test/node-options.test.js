import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { quoteNodeOptionsArg, nodeSupportsImport, importSpecifier, buildNodeOptions } from "../bin/node-options.cjs";

// Node's NODE_OPTIONS splitter: spaces separate values, double quotes group,
// and inside quotes a backslash escapes the next character.
function splitLikeNode(s) {
  const out = [];
  let cur = "";
  let inStr = false;
  let started = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (inStr && c === "\\" && i + 1 < s.length) { cur += s[++i]; continue; }
    if (c === '"') { inStr = !inStr; started = true; continue; }
    if (!inStr && c === " ") { if (started) out.push(cur); cur = ""; started = false; continue; }
    cur += c;
    started = true;
  }
  if (started) out.push(cur);
  return out;
}

const WINDOWS_PATHS = [
  "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\@vantio\\cli\\bin\\interceptor.cjs",
  "C:\\Program Files\\nodejs\\node_modules\\@vantio\\cli\\bin\\interceptor.cjs",
  "D:\\a b\\c\\\\d\\interceptor.cjs",
  "C:\\odd \"quoted\" dir\\interceptor.cjs",
];

test("quoteNodeOptionsArg keeps Windows paths with spaces and backslashes intact", () => {
  for (const p of WINDOWS_PATHS) {
    const quoted = quoteNodeOptionsArg(p);
    assert.equal(quoted.startsWith('"'), true, p);
    assert.deepEqual(splitLikeNode(`--require ${quoted}`), ["--require", p]);
  }
});

test("quoteNodeOptionsArg leaves a plain POSIX path unquoted", () => {
  const p = "/usr/lib/node_modules/@vantio/cli/bin/interceptor.cjs";
  assert.equal(quoteNodeOptionsArg(p), p);
});

test("negative: the old quoting (quotes, no escapes) loses the backslashes", () => {
  const p = WINDOWS_PATHS[0];
  const old = `"${p}"`;
  assert.notDeepEqual(splitLikeNode(`--require ${old}`), ["--require", p]);
});

test("Node's own parser loads the interceptor from a path with a space and a backslash", () => {
  const root = mkdtempSync(join(tmpdir(), "vantio-nodeopts-"));
  try {
    // ESM cannot import a POSIX path that holds a backslash, so this case
    // checks --require only. The next test checks --import with a space.
    const binDir = join(root, "sp ace", "a\\b");
    mkdirSync(binDir, { recursive: true });
    const marker = join(root, "marker.txt");
    writeFileSync(join(binDir, "interceptor.cjs"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "require\\n");\n`);
    const { nodeOptions } = buildNodeOptions({ binDir, awarenessWanted: false, nodeVersion: process.versions.node });
    const r = spawnSync(process.execPath, ["-e", "0"], { env: { ...process.env, NODE_OPTIONS: nodeOptions }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(marker, "utf8"), "require\n");

    // Negative: the previous quoting drops the backslash and the child fails.
    const old = `--require "${join(binDir, "interceptor.cjs")}"`;
    const bad = spawnSync(process.execPath, ["-e", "0"], { env: { ...process.env, NODE_OPTIONS: old }, encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    assert.match(bad.stderr, /Cannot find module/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Node's own parser loads both hooks from a path with a space", () => {
  const root = mkdtempSync(join(tmpdir(), "vantio-nodeopts-"));
  try {
    const binDir = join(root, "Jane Doe", "bin");
    mkdirSync(binDir, { recursive: true });
    const marker = join(root, "marker.txt");
    writeFileSync(join(binDir, "interceptor.cjs"), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "require\\n");\n`);
    writeFileSync(join(binDir, "mcp-awareness-register.js"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(marker)}, "import\\n");\n`);
    const { nodeOptions, awareness } = buildNodeOptions({ binDir, awarenessWanted: true, nodeVersion: process.versions.node });
    assert.equal(awareness, true);
    const r = spawnSync(process.execPath, ["-e", "0"], { env: { ...process.env, NODE_OPTIONS: nodeOptions }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(readFileSync(marker, "utf8").trim().split("\n").sort(), ["import", "require"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("on Windows the --require path is escaped and --import is a file: URL", () => {
  const binDir = "C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\node_modules\\@vantio\\cli\\bin";
  const { nodeOptions } = buildNodeOptions({ binDir, awarenessWanted: true, nodeVersion: "20.0.0", platform: "win32" });
  assert.deepEqual(splitLikeNode(nodeOptions), [
    "--require",
    `${binDir}\\interceptor.cjs`,
    "--import",
    "file:///C:/Users/Jane%20Doe/AppData/Roaming/npm/node_modules/@vantio/cli/bin/mcp-awareness-register.js",
  ]);
  assert.equal(importSpecifier("\\\\server\\share\\a b\\r.js", "win32"), "file://server/share/a%20b/r.js");
  assert.equal(importSpecifier("C:\\x#y\\r.js", "win32"), "file:///C:/x%23y/r.js");
  // Negative: POSIX keeps the plain path.
  assert.equal(importSpecifier("/opt/vantio/bin/r.js", "linux"), "/opt/vantio/bin/r.js");
});

test("nodeSupportsImport: 18.18 and 19.0 are the first versions with --import", () => {
  for (const v of ["18.18.0", "v18.18.2", "18.20.4", "19.0.0", "20.0.0", "22.23.5"]) assert.equal(nodeSupportsImport(v), true, v);
  for (const v of ["18.3.0", "18.17.1", "v18.0.0", "16.20.2", "", "garbage", undefined]) assert.equal(nodeSupportsImport(v), false, String(v));
});

test("buildNodeOptions skips --import on Node 18.17 and keeps --require", () => {
  const old = buildNodeOptions({ binDir: "/opt/vantio/bin", awarenessWanted: true, nodeVersion: "18.17.1", platform: "linux" });
  assert.equal(old.awareness, false);
  assert.equal(old.importSupported, false);
  assert.equal(old.nodeOptions, "--require /opt/vantio/bin/interceptor.cjs");

  const cur = buildNodeOptions({ binDir: "/opt/vantio/bin", awarenessWanted: true, nodeVersion: "18.18.0", platform: "linux" });
  assert.equal(cur.awareness, true);
  assert.equal(cur.nodeOptions, "--require /opt/vantio/bin/interceptor.cjs --import /opt/vantio/bin/mcp-awareness-register.js");

  const off = buildNodeOptions({ binDir: "/opt/vantio/bin", awarenessWanted: false, nodeVersion: "22.0.0", platform: "linux" });
  assert.equal(off.awareness, false);
  assert.equal(off.nodeOptions.includes("--import"), false);
});

test("vantio run on Node 18.17 starts the child without --import and says so", () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-nodeopts-run-"));
  try {
    const fake = join(home, "fake-18.17.cjs");
    writeFileSync(fake, 'Object.defineProperty(process.versions, "node", { value: "18.17.1" });\n');
    const cli = join(import.meta.dirname, "..", "bin", "vantio.js");
    const script = "process.stdout.write([process.env.VANTIO_MCP_AWARENESS, process.env.NODE_OPTIONS].join('\\n'))";
    const env = { ...process.env, HOME: home, VANTIO_HOME: join(home, ".vantio") };
    delete env.NODE_OPTIONS;
    delete env.VANTIO_MCP_AWARENESS;
    const r = spawnSync(process.execPath, ["--require", fake, cli, "run", "node", "-e", script], { env, encoding: "utf8", timeout: 20000 });
    assert.equal(r.status, 0, r.stderr);
    const [awareness, nodeOptions] = r.stdout.split("\n");
    assert.equal(awareness, "off");
    assert.match(nodeOptions, /--require .*interceptor\.cjs/);
    assert.equal(nodeOptions.includes("--import"), false);
    assert.match(r.stderr, /MCP awareness is off because Node 18\.17\.1 has no --import/);

    // Negative: on this Node the same run keeps --import and awareness on.
    const cur = spawnSync(process.execPath, [cli, "run", "node", "-e", script], { env, encoding: "utf8", timeout: 20000 });
    assert.equal(cur.status, 0, cur.stderr);
    const [awarenessNow, nodeOptionsNow] = cur.stdout.split("\n");
    assert.equal(awarenessNow, "on");
    assert.match(nodeOptionsNow, /--import .*mcp-awareness-register\.js/);
    assert.equal(cur.stderr.includes("has no --import"), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
