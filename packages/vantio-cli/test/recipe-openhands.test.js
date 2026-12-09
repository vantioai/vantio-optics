// Recipe smoke test: OpenHands (docs/products/optics/recipes/openhands.md).
// The stand-in is a Python console script in the shape pip writes. It sends
// one POST itself, then starts a child Python process with a clean
// environment, the way a process in a container starts without the wrapper,
// and that child sends one POST. Docker is not used, and the real OpenHands
// is not installed or run here.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { callsTo, cleanup, makePythonConsoleScript, makeWorkdir, PY_SDK_DIR, runVantio, startStub } from "./recipe-harness.js";

const CANARY = "CANARY_RECIPE_OPENHANDS_92af";

const ENTRY = `import json, os, subprocess, sys, urllib.request

CHILD = """
import json, os, sys, urllib.request
req = urllib.request.Request(sys.argv[1] + "/chat/completions", data=b"{}", headers={"content-type": "application/json"}, method="POST")
with urllib.request.urlopen(req, timeout=5) as res:
    res.read()
"""


def post(base):
    body = json.dumps({"messages": [{"role": "user", "content": os.environ["CANARY"]}]}).encode()
    req = urllib.request.Request(base + "/chat/completions", data=body, headers={"content-type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=5) as res:
        res.read()


def main():
    base = os.environ["LLM_BASE_URL"].rstrip("/")
    post(base)
    if os.environ.get("STANDIN_CONTAINER_CHILD") == "1":
        clean = {"PATH": os.environ.get("PATH", "")}
        subprocess.run([sys.executable, "-c", CHILD, base], env=clean, check=True)
    return 0
`;

describe("recipe: OpenHands (Python console script)", { timeout: 60000 }, () => {
  let stub;
  let dir;
  let script;
  let sitePath;

  before(async () => {
    stub = await startStub("127.0.0.1");
    dir = makeWorkdir("openhands");
    ({ script, sitePath } = makePythonConsoleScript(dir, "openhands", "standin_openhands", ENTRY));
  });

  after(async () => {
    await stub.close();
    cleanup(dir);
  });

  const env = (extra = {}) => ({
    LLM_BASE_URL: `${stub.origin}/v1`,
    VANTIO_EXTRA_LLM_HOSTS: stub.host,
    PYTHONPATH: `${PY_SDK_DIR}:${sitePath}`,
    CANARY,
    ...extra,
  });

  test("vantio run python3 <openhands script> records the call made by the wrapped process", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["python3", script], env());
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 1);
    const calls = callsTo(result.record, stub.host);
    assert.equal(calls.length, 1, JSON.stringify(result.record && result.record.calls));
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].path, "/v1/chat/completions");
    assert.equal(calls[0].status, 200);
    assert.equal(result.files.includes(CANARY), false, "prompt text reached a file");
  });

  test("negative: a child started without the wrapper environment is not recorded", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["python3", script], env({ STANDIN_CONTAINER_CHILD: "1" }));
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 2, "the parent and the unwrapped child both reached the stub");
    assert.equal(callsTo(result.record, stub.host).length, 1, JSON.stringify(result.record && result.record.calls));
  });
});
