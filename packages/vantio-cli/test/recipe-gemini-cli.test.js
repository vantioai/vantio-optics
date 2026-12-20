// Recipe smoke test: Gemini CLI (docs/products/optics/recipes/gemini-cli.md).
// The stand-in is a Node script installed the way npm installs a package bin.
// It sends three POSTs with the key in the query string, as some Gemini
// clients do, and starts one stdio MCP server.
// The real Gemini CLI is not installed or run here.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { callsTo, cleanup, makeNodeBin, makeWorkdir, NODE_STDIO_MCP_CHILD, runVantio, SHEBANG_ATTACH, startStub } from "./recipe-harness.js";

const CANARY = "CANARY_RECIPE_GEMINI_41b9";

const STAND_IN = `${NODE_STDIO_MCP_CHILD}
(async () => {
  const base = process.env.STUB_BASE_URL;
  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(base + "/v1beta/models/stub:generateContent?key=" + process.env.CANARY, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: process.env.CANARY }] }] }),
    });
    await res.text();
  }
  await startMcpServer();
})();
`;

describe("recipe: Gemini CLI (Node bin)", { timeout: 60000 }, () => {
  let stub;
  let dir;
  let bin;

  before(async () => {
    stub = await startStub("127.0.0.1");
    dir = makeWorkdir("gemini");
    bin = makeNodeBin(dir, "gemini", STAND_IN);
  });

  after(async () => {
    await stub.close();
    cleanup(dir);
  });

  test("vantio run node <gemini bin> records three calls to the stub host without the query string", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["node", bin], {
      STUB_BASE_URL: stub.origin,
      VANTIO_EXTRA_LLM_HOSTS: stub.host,
      CANARY,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 3);
    const calls = callsTo(result.record, stub.host);
    assert.equal(calls.length, 3, JSON.stringify(result.record && result.record.calls));
    for (const call of calls) {
      assert.equal(call.method, "POST");
      assert.equal(call.path, "/v1beta/models/stub:generateContent");
      assert.equal(call.status, 200);
      assert.equal(typeof call.duration_ms, "number");
    }
    assert.equal(result.record.summary.total_calls, 3);
    assert.ok(result.mcp.some((rec) => rec.transport === "stdio" && rec.method === "tools/call"), JSON.stringify(result.mcp));
    assert.equal(result.files.includes(CANARY), false, "key, prompt, or MCP argument text reached a file");
  });

  test(SHEBANG_ATTACH
    ? "vantio run gemini (by name on PATH) records three calls"
    : "without the shebang change, vantio run gemini (by name on PATH) records 0 calls to a loopback stub", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["gemini"], {
      PATH: `${dirname(bin)}:${process.env.PATH}`,
      STUB_BASE_URL: stub.origin,
      VANTIO_EXTRA_LLM_HOSTS: stub.host,
      CANARY,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 3);
    assert.equal(callsTo(result.record, stub.host).length, SHEBANG_ATTACH ? 3 : 0);
    assert.equal(result.files.includes(CANARY), false);
  });
});
