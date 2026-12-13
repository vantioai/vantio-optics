// VAN-597: `vantio run <program>` attaches the Node or Python hook when the
// program resolves on PATH to a script whose first line names node or python,
// as if the user had typed `vantio run node <script>` or
// `vantio run <python> <script>`. Native binaries, other interpreters, and a
// script whose interpreter is missing are unchanged (/proc sampling only).
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import http from "node:http";
import { createRequire } from "node:module";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const PY_SDK_DIR = join(__dirname, "..", "..", "vantio-agent-sdk-py");
// Loaded inside the unit tests, so the launch tests below also run against a
// tree that does not have this module.
const shebang = () => require("../bin/run-shebang.cjs");

function which(name) {
  const r = spawnSync("sh", ["-c", `command -v ${name}`], { encoding: "utf8" });
  return r.status === 0 ? r.stdout.trim() : null;
}
const PYTHON = which("python3");
const CURL = which("curl");
function nonLoopbackIpv4() {
  for (const list of Object.values(networkInterfaces())) {
    for (const addr of list || []) if (addr.family === "IPv4" && !addr.internal) return addr.address;
  }
  return null;
}
const IP = nonLoopbackIpv4();
const NODE_DIR = dirname(process.execPath);

describe("shebang parsing", () => {
  test("interpreter names from common first lines", () => {
    const { interpreterFromShebang } = shebang();
    assert.equal(interpreterFromShebang("/usr/bin/env node"), "node");
    assert.equal(interpreterFromShebang("/usr/bin/node"), "/usr/bin/node");
    assert.equal(interpreterFromShebang("/usr/bin/env -S node --no-warnings"), "node");
    assert.equal(interpreterFromShebang("/usr/bin/env -Snode --no-warnings"), "node");
    assert.equal(interpreterFromShebang("/usr/bin/env FOO=1 python3"), "python3");
    assert.equal(interpreterFromShebang("/opt/venv/bin/python3.12"), "/opt/venv/bin/python3.12");
    assert.equal(interpreterFromShebang("/bin/bash -e"), "/bin/bash");
    assert.equal(interpreterFromShebang("/usr/bin/env -i node"), null, "env -i clears the environment the hook needs");
    assert.equal(interpreterFromShebang(""), null);
  });

  test("only node and python names are runtimes", () => {
    const { runtimeOfName } = shebang();
    assert.equal(runtimeOfName("/usr/bin/node"), "node");
    assert.equal(runtimeOfName("nodejs"), "node");
    assert.equal(runtimeOfName("/opt/venv/bin/python"), "python");
    assert.equal(runtimeOfName("python3.12"), "python");
    assert.equal(runtimeOfName("bash"), null);
    assert.equal(runtimeOfName("bun"), null);
    assert.equal(runtimeOfName("deno"), null);
    assert.equal(runtimeOfName("tsx"), null);
  });

  test("scriptRuntime reads only regular files and never a directory or missing path", () => {
    const { scriptRuntime } = shebang();
    const dir = mkdtempSync(join(tmpdir(), "vantio-shebang-unit-"));
    try {
      const nodeScript = join(dir, "a");
      writeFileSync(nodeScript, "#!/usr/bin/env node\n");
      chmodSync(nodeScript, 0o755);
      const noNewline = join(dir, "b");
      writeFileSync(noNewline, `#!/usr/bin/env node${" ".repeat(400)}`);
      chmodSync(noNewline, 0o755);
      const notExec = join(dir, "c");
      writeFileSync(notExec, "#!/usr/bin/env node\n");
      mkdirSync(join(dir, "d"));
      const envPath = `${dir}:${NODE_DIR}:/usr/bin:/bin`;
      assert.equal(scriptRuntime("a", { envPath, cwd: dir }), "node");
      assert.equal(scriptRuntime("b", { envPath, cwd: dir }), null, "no newline in the first 256 bytes");
      assert.equal(scriptRuntime("c", { envPath, cwd: dir }), null, "not executable");
      assert.equal(scriptRuntime("d", { envPath, cwd: dir }), null);
      assert.equal(scriptRuntime("missing", { envPath, cwd: dir }), null);
      assert.equal(scriptRuntime("a", { envPath, cwd: dir, platform: "win32" }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function startStub(host = "127.0.0.1", delayMs = 0) {
  const seen = [];
  const server = http.createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      seen.push(req.url);
      setTimeout(() => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      }, delayMs);
    });
  });
  return new Promise((resolve) => server.listen(0, host, () => resolve({
    port: server.address().port,
    origin: `http://${host}:${server.address().port}`,
    seen,
    close: () => new Promise((done) => server.close(() => done())),
  })));
}

function runByName(dir, args, env) {
  const home = mkdtempSync(join(dir, "home-"));
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, "run", ...args], {
      cwd: dir,
      env: {
        HOME: home,
        VANTIO_HOME: join(home, ".vantio"),
        VANTIO_TELEMETRY_DISABLED: "1",
        VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
        ...env,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c; });
    child.stderr.on("data", (c) => { stderr += c; });
    const killer = setTimeout(() => child.kill("SIGKILL"), 20000);
    child.on("close", (code) => {
      clearTimeout(killer);
      const runs = join(home, ".vantio", "runs");
      const names = existsSync(runs) ? readdirSync(runs).filter((n) => n.endsWith(".json")) : [];
      const calls = names.flatMap((n) => JSON.parse(readFileSync(join(runs, n), "utf8")).calls || []);
      resolve({ code, stdout, stderr, allCalls: calls, calls: calls.filter((c) => c.hostname === "127.0.0.1") });
    });
  });
}

function writeExec(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  chmodSync(path, 0o755);
}

const NODE_BODY = `
console.log("NODE_OPTIONS=" + (process.env.NODE_OPTIONS || ""));
(async () => {
  for (let i = 0; i < 2; i += 1) {
    const r = await fetch(process.env.BASE + "/v1/messages", { method: "POST", body: "{}" });
    await r.text();
  }
})();
`;

describe("vantio run <name> for scripts", { timeout: 120000, skip: process.platform !== "linux" ? "Linux shebang behaviour" : false }, () => {
  let stub;
  let dir;
  let bin;
  let pathEnv;

  before(async () => {
    stub = await startStub();
    dir = mkdtempSync(join(tmpdir(), "vantio-shebang-"));
    bin = join(dir, "bin");
    mkdirSync(bin);
    pathEnv = `${bin}:${NODE_DIR}:/usr/local/bin:/usr/bin:/bin`;

    // npm-style bin: symlink on PATH to a JS file with `#!/usr/bin/env node`.
    const cli = join(dir, "lib", "node_modules", "fake-agent", "cli.js");
    writeExec(cli, `#!/usr/bin/env node\n${NODE_BODY}`);
    symlinkSync(cli, join(bin, "fake-agent"));
    // Absolute interpreter path and the env -S form with a flag.
    writeExec(join(bin, "abs-agent"), `#!${process.execPath}\n${NODE_BODY}`);
    writeExec(join(bin, "flag-agent"), `#!/usr/bin/env -S node --no-warnings\n${NODE_BODY}`);
    // pip-style console script.
    if (PYTHON) {
      const site = join(dir, "site", "fake_py_agent");
      mkdirSync(site, { recursive: true });
      writeFileSync(join(site, "__init__.py"), "");
      writeFileSync(join(site, "main.py"), [
        "import os, urllib.request",
        "def main():",
        "    print('PYTHONPATH=' + os.environ.get('PYTHONPATH', ''))",
        "    for _ in range(2):",
        "        urllib.request.urlopen(urllib.request.Request(os.environ['BASE'] + '/v1/chat', data=b'{}', method='POST')).read()",
        "    return 0",
        "",
      ].join("\n"));
      writeExec(join(bin, "fake-py-agent"), [
        `#!${PYTHON}`,
        "import re",
        "import sys",
        "from fake_py_agent.main import main",
        "if __name__ == '__main__':",
        "    sys.argv[0] = re.sub(r'(-script\\.pyw|\\.exe)?$', '', sys.argv[0])",
        "    sys.exit(main())",
        "",
      ].join("\n"));
    }
    // Other interpreters and a missing interpreter.
    writeExec(join(bin, "sh-agent"), "#!/bin/bash\necho \"NODE_OPTIONS=${NODE_OPTIONS:-} PYTHONPATH=${PYTHONPATH:-} MCP=${VANTIO_MCP_AWARENESS:-}\"\n");
    writeExec(join(bin, "ghost-agent"), `#!${join(dir, "missing", "node")}\n${NODE_BODY}`);
  });

  after(async () => {
    await stub.close();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const name of ["fake-agent", "abs-agent", "flag-agent"]) {
    test(`a node script launched by name records calls: ${name}`, async () => {
      stub.seen.length = 0;
      const r = await runByName(dir, [name], { PATH: pathEnv, BASE: stub.origin });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /NODE_OPTIONS=.*interceptor\.cjs/);
      assert.equal(stub.seen.length, 2);
      assert.equal(r.calls.length, 2, JSON.stringify(r.calls));
      for (const call of r.calls) {
        assert.equal(call.method, "POST");
        assert.equal(call.path, "/v1/messages");
        assert.equal(call.status, 200);
      }
    });
  }

  test("a pip console script launched by name records calls", { skip: PYTHON ? false : "python3 not on PATH" }, async () => {
    stub.seen.length = 0;
    const r = await runByName(dir, ["fake-py-agent"], {
      PATH: pathEnv,
      BASE: stub.origin,
      PYTHONPATH: `${PY_SDK_DIR}:${join(dir, "site")}`,
    });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /PYTHONPATH=\S*python-wrap/);
    assert.equal(stub.seen.length, 2);
    assert.equal(r.calls.length, 2, JSON.stringify(r.calls));
    assert.equal(r.calls[0].path, "/v1/chat");
  });

  test("negative: a native binary gets no hook", async () => {
    const r = await runByName(dir, ["env"], { PATH: pathEnv });
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /interceptor\.cjs/);
    assert.doesNotMatch(r.stdout, /python-wrap/);
    assert.doesNotMatch(r.stdout, /VANTIO_MCP_AWARENESS/);
  });

  test("negative: a bash script gets no hook", async () => {
    const r = await runByName(dir, ["sh-agent"], { PATH: pathEnv });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), "NODE_OPTIONS= PYTHONPATH= MCP=");
  });

  test("negative: a script whose interpreter is missing fails to start as before", async () => {
    stub.seen.length = 0;
    const r = await runByName(dir, ["ghost-agent"], { PATH: pathEnv, BASE: stub.origin });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /failed to start 'ghost-agent'/);
    assert.equal(stub.seen.length, 0);
    assert.equal(r.calls.length, 0);
  });

  const nodeInSystemDirs = existsSync("/usr/bin/node") || existsSync("/bin/node");
  test("negative: `#!/usr/bin/env node` with no node on PATH is not attached and fails as before", { skip: nodeInSystemDirs ? "node is in /usr/bin or /bin" : false }, async () => {
    const r = await runByName(dir, ["fake-agent"], { PATH: `${bin}:/usr/bin:/bin`, BASE: stub.origin });
    assert.equal(r.code, 127, r.stderr);
    assert.equal(r.calls.length, 0);
  });

  test("a node launcher found by shebang still prints the live line for a native child, and the record has one proc_socket row", {
    skip: !IP ? "no non-loopback IPv4 address" : !CURL ? "curl not on PATH" : false,
  }, async () => {
    const remote = await startStub(IP, 400);
    try {
      writeExec(join(bin, "native-launcher"), [
        "#!/usr/bin/env node",
        "const { spawnSync } = require(\"node:child_process\");",
        "spawnSync(\"curl\", [\"-s\", \"-o\", \"/dev/null\", \"-d\", \"x\", process.env.REMOTE + \"/v1/responses\"], { stdio: \"inherit\" });",
        "",
      ].join("\n"));
      const r = await runByName(dir, ["native-launcher"], { PATH: pathEnv, REMOTE: remote.origin });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout + r.stderr, /NODE_OPTIONS=|mcp awareness|interceptor/, "the hook attached");
      assert.equal(remote.seen.length, 1);
      assert.match(r.stderr, new RegExp(`New destination[\\s\\S]*Destination: ${IP.replace(/\./g, "\\.")}[\\s\\S]*Program: curl`), r.stderr);
      const rows = r.allCalls.filter((c) => c.hostname === IP);
      assert.equal(rows.length, 1, JSON.stringify(r.allCalls));
      assert.equal(rows[0].mediation, "proc_socket");
      assert.equal(rows[0].port, remote.port);
      assert.equal(rows[0].program, "curl");
    } finally {
      await remote.close();
    }
  });
});
