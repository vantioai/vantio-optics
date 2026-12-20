// Recipe smoke test: Aider (docs/products/optics/recipes/aider.md).
// The stand-in is a Python console script in the shape pip writes, with an
// entry point that sends three POSTs through urllib.
// The real Aider is not installed or run here.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { callsTo, cleanup, makePythonConsoleScript, makeWorkdir, PY_SDK_DIR, runVantio, SHEBANG_ATTACH, startStub } from "./recipe-harness.js";

const CANARY = "CANARY_RECIPE_AIDER_5e62";

// The negative case needs an interpreter that cannot import vantio on its own.
const SDK_INSTALLED = spawnSync("python3", ["-c", "import vantio"], { env: { PATH: process.env.PATH }, stdio: "ignore" }).status === 0;

const ENTRY = `import json, os, urllib.request


def main():
    base = os.environ["OPENAI_API_BASE"].rstrip("/")
    for _ in range(3):
        body = json.dumps({"messages": [{"role": "user", "content": os.environ["CANARY"]}]}).encode()
        req = urllib.request.Request(base + "/chat/completions", data=body, headers={"content-type": "application/json"}, method="POST")
        with urllib.request.urlopen(req, timeout=5) as res:
            res.read()
    return 0
`;

describe("recipe: Aider (Python console script)", { timeout: 60000 }, () => {
  let stub;
  let dir;
  let script;
  let sitePath;

  before(async () => {
    stub = await startStub("127.0.0.1");
    dir = makeWorkdir("aider");
    ({ script, sitePath } = makePythonConsoleScript(dir, "aider", "standin_aider", ENTRY));
  });

  after(async () => {
    await stub.close();
    cleanup(dir);
  });

  const env = () => ({
    OPENAI_API_BASE: `${stub.origin}/v1`,
    VANTIO_EXTRA_LLM_HOSTS: stub.host,
    PYTHONPATH: `${PY_SDK_DIR}:${sitePath}`,
    CANARY,
  });

  // The recipe runs the interpreter named on the script's first line.
  const interpreter = () => readFileSync(script, "utf8").split("\n")[0].slice(2);

  test("vantio run <interpreter from #!> <aider script> records three calls to the stub host", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, [interpreter(), script], env());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 3);
    const calls = callsTo(result.record, stub.host);
    assert.equal(calls.length, 3, JSON.stringify(result.record && result.record.calls));
    for (const call of calls) {
      assert.equal(call.method, "POST");
      assert.equal(call.path, "/v1/chat/completions");
      assert.equal(call.status, 200);
      assert.equal(typeof call.duration_ms, "number");
    }
    assert.equal(result.files.includes(CANARY), false, "prompt text reached a file");
  });

  test(SHEBANG_ATTACH
    ? "vantio run aider (by name on PATH) records three calls"
    : "without the shebang change, vantio run aider (by name on PATH) records 0 calls to a loopback stub", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["aider"], { ...env(), PATH: `${dirname(script)}:${process.env.PATH}` });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 3);
    assert.equal(callsTo(result.record, stub.host).length, SHEBANG_ATTACH ? 3 : 0);
  });

  test("negative: without vantio-agent-sdk on that interpreter, the wrap warns and records 0 calls", { skip: SDK_INSTALLED ? "vantio-agent-sdk is installed on python3" : false }, async () => {
    stub.seen.length = 0;
    const bare = await runVantio(dir, [interpreter(), script], { ...env(), PYTHONPATH: sitePath });
    assert.equal(bare.code, 0, bare.stderr);
    assert.equal(stub.seen.length, 3);
    assert.match(bare.stderr, /needs vantio-agent-sdk/);
    assert.equal(callsTo(bare.record, stub.host).length, 0);
  });
});
