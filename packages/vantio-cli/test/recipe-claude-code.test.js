// Recipe smoke test: Claude Code (docs/products/optics/recipes/claude-code.md).
// The stand-in is a Node script installed the way npm installs a package bin.
// It sends two POSTs to the base URL and starts one stdio MCP server.
// The real Claude Code is not installed or run here.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { dirname } from "node:path";
import { callsTo, cleanup, makeNodeBin, makeWorkdir, NODE_STDIO_MCP_CHILD, runVantio, SHEBANG_ATTACH, startStub } from "./recipe-harness.js";

const CANARY = "CANARY_RECIPE_CLAUDE_7d1e";

const STAND_IN = `${NODE_STDIO_MCP_CHILD}
(async () => {
  const base = process.env.ANTHROPIC_BASE_URL;
  for (let i = 0; i < 2; i += 1) {
    const res = await fetch(base + "/v1/messages?beta=" + process.env.CANARY, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: process.env.CANARY }] }),
    });
    await res.text();
  }
  await startMcpServer();
})();
`;

describe("recipe: Claude Code (Node bin)", { timeout: 60000 }, () => {
  let stub;
  let dir;
  let bin;

  before(async () => {
    stub = await startStub("127.0.0.1");
    dir = makeWorkdir("claude");
    bin = makeNodeBin(dir, "claude", STAND_IN);
  });

  after(async () => {
    await stub.close();
    cleanup(dir);
  });

  test("vantio run node <claude bin> records each call to the stub host and the MCP server", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["node", bin], {
      ANTHROPIC_BASE_URL: stub.origin,
      VANTIO_EXTRA_LLM_HOSTS: stub.host,
      CANARY,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 2);
    const calls = callsTo(result.record, stub.host);
    assert.equal(calls.length, 2, JSON.stringify(result.record && result.record.calls));
    const bodySize = Buffer.byteLength(JSON.stringify({ messages: [{ role: "user", content: CANARY }] }));
    for (const call of calls) {
      assert.equal(call.method, "POST");
      assert.equal(call.path, "/v1/messages");
      assert.equal(call.status, 200);
      assert.equal(call.request_bytes, bodySize);
      assert.equal(call.bytes, Buffer.byteLength(JSON.stringify({ ok: true })), "response size from content-length");
      assert.equal(typeof call.duration_ms, "number");
      assert.equal(call.action, "OBSERVED");
    }
    assert.equal(result.record.program, "claude");
    const mcpCall = result.mcp.find((rec) => rec.transport === "stdio" && rec.method === "tools/call");
    assert.ok(mcpCall, JSON.stringify(result.mcp));
    assert.equal(mcpCall.direction, "client_to_server");
    assert.equal(mcpCall.retention.payload, false);
    assert.equal(result.files.includes(CANARY), false, "prompt, query, or MCP argument text reached a file");
  });

  test(SHEBANG_ATTACH
    ? "vantio run claude (by name on PATH) loads the interceptor and records each call"
    : "without the shebang change, vantio run claude (by name on PATH) records 0 calls to a loopback stub", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["claude"], {
      PATH: `${dirname(bin)}:${process.env.PATH}`,
      ANTHROPIC_BASE_URL: stub.origin,
      VANTIO_EXTRA_LLM_HOSTS: stub.host,
      CANARY,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 2, "the stand-in reached the stub");
    assert.equal(callsTo(result.record, stub.host).length, SHEBANG_ATTACH ? 2 : 0);
    assert.equal(result.mcp.length > 0, SHEBANG_ATTACH);
    assert.equal(result.files.includes(CANARY), false);
  });

  test("negative: a base URL host outside the catalog and VANTIO_EXTRA_LLM_HOSTS records 0 calls", async () => {
    stub.seen.length = 0;
    const result = await runVantio(dir, ["node", bin], {
      ANTHROPIC_BASE_URL: stub.origin,
      CANARY,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.equal(stub.seen.length, 2);
    assert.equal(callsTo(result.record, stub.host).length, 0);
  });
});
