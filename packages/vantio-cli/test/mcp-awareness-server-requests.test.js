// VAN-548: requests the server sends to the client have their own policy
// section, `server_requests`, with its own `default`.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const LIB = pathToFileURL(join(__dirname, "..", "bin", "mcp-awareness", "index.js")).href;
const { createRuntime } = await import(LIB);

const TOOLS = { echo: { effect: "allow" } };

function policy(server, mode = "enforce") {
  return { schema: "vantio.mcp_policy.v1", mode, injection: "log", rug_pull: "log", servers: { child: server } };
}

function frame(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`);
}

function decide(pol, direction, message, runtime = createRuntime()) {
  const out = runtime.observeBuffer(frame(message), { transport: "stdio", direction, serverId: "child", policy: pol });
  assert.equal(out.records.length, 1);
  return out.records[0].decision;
}

const fromServer = (pol, method, id = 40) => decide(pol, "server_to_client", { jsonrpc: "2.0", id, method, params: {} });
const fromClient = (pol, method, params = {}, id = 41) => decide(pol, "client_to_server", { jsonrpc: "2.0", id, method, params });

const ROOTS = "roots/list";
const SAMPLING = "sampling/createMessage";
const ELICIT = "elicitation/create";

test("tools-only policy with no default: roots/list follows server_requests", () => {
  const pol = policy({ tools: TOOLS, server_requests: { methods: { [ROOTS]: "allow" } } });
  assert.deepEqual(fromServer(pol, ROOTS), { action: "ALLOW", reason: "server_request_rule" });
  assert.deepEqual(fromServer(pol, SAMPLING), { action: "BLOCK", reason: "server_request_default" });
  assert.deepEqual(fromServer(pol, ELICIT), { action: "BLOCK", reason: "server_request_default" });
  assert.deepEqual(fromClient(pol, "tools/call", { name: "echo", arguments: {} }), { action: "ALLOW", reason: "tool_effect" });
});

test("section default allow lets roots/list through a tools-only policy", () => {
  const pol = policy({ tools: TOOLS, server_requests: { default: "allow" } });
  assert.deepEqual(fromServer(pol, ROOTS), { action: "ALLOW", reason: "server_request_default" });
  assert.deepEqual(fromServer(pol, ELICIT), { action: "ALLOW", reason: "server_request_default" });
  assert.deepEqual(fromServer(pol, "vendor/custom"), { action: "ALLOW", reason: "server_request_default" });
});

test("a deny in server_requests withholds sampling/createMessage", () => {
  const pol = policy({ default: "allow", tools: TOOLS, server_requests: { default: "allow", methods: { [SAMPLING]: "deny" } } });
  assert.deepEqual(fromServer(pol, SAMPLING), { action: "BLOCK", reason: "server_request_rule" });
  assert.deepEqual(fromServer(pol, ROOTS), { action: "ALLOW", reason: "server_request_default" });
});

test("observe mode reports the section deny as WOULD_BLOCK", () => {
  const pol = policy({ tools: TOOLS, server_requests: { methods: { [SAMPLING]: "deny" } } }, "observe");
  assert.deepEqual(fromServer(pol, SAMPLING), { action: "WOULD_BLOCK", reason: "server_request_rule" });
});

test("tool rules and the server default do not decide server requests", () => {
  const allowEverywhere = {
    default: "allow",
    tools: { [ROOTS]: { effect: "allow", class: "read" }, [SAMPLING]: { effect: "allow" } },
    class_defaults: { read: "allow" },
    argument_rules: [{ id: "r", tool: ROOTS, op: "exists", effect: "allow" }],
    server_requests: {},
  };
  assert.deepEqual(fromServer(policy(allowEverywhere), ROOTS), { action: "BLOCK", reason: "server_request_default" });
  assert.deepEqual(fromServer(policy(allowEverywhere), SAMPLING), { action: "BLOCK", reason: "server_request_default" });

  const denyEverywhere = {
    default: "deny",
    tools: { [ROOTS]: { effect: "deny" } },
    argument_rules: [{ id: "r", tool: ROOTS, op: "absent", key: "x", effect: "deny" }],
    server_requests: { methods: { [ROOTS]: "allow" } },
  };
  assert.deepEqual(fromServer(policy(denyEverywhere), ROOTS), { action: "ALLOW", reason: "server_request_rule" });
});

test("server_requests does not decide requests the client sends", () => {
  const pol = policy({ default: "deny", tools: TOOLS, server_requests: { default: "allow", methods: { "resources/read": "allow" } } });
  assert.deepEqual(fromClient(pol, "resources/read"), { action: "BLOCK", reason: "default_effect" });
  assert.deepEqual(fromClient(pol, ROOTS), { action: "BLOCK", reason: "default_effect" });
});

test("without server_requests the server default still decides (unchanged)", () => {
  assert.equal(createRuntime().normalizePolicy(policy({ tools: TOOLS })).servers.child.server_requests, null);
  assert.deepEqual(fromServer(policy({ tools: TOOLS }), ROOTS), { action: "BLOCK", reason: "default_effect" });
  assert.deepEqual(fromServer(policy({ default: "allow", tools: TOOLS }), ROOTS), { action: "ALLOW", reason: "default_effect" });
});

test("ping from the server passes whatever server_requests says", () => {
  const pol = policy({ tools: TOOLS, server_requests: { default: "deny", methods: { ping: "deny" } } });
  assert.equal(fromServer(pol, "ping").action, "ALLOW");
});

test("a malformed server_requests section makes the server policy incomplete", () => {
  const bad = [
    "allow",
    null,
    [],
    { default: "maybe" },
    { default: true },
    { defualt: "allow" },
    { methods: [] },
    { methods: "allow" },
    { methods: { [ROOTS]: "yes" } },
    { methods: { [ROOTS]: true } },
    { methods: { "": "allow" } },
    { methods: { "notifications/roots/list_changed": "allow" } },
    { methods: { "roots list": "allow" } },
    { methods: { ["x".repeat(129)]: "allow" } },
  ];
  for (const section of bad) {
    const pol = policy({ default: "allow", tools: TOOLS, server_requests: section });
    const label = JSON.stringify(section);
    assert.equal(createRuntime().normalizePolicy(pol).servers.child.policy_incomplete, true, label);
    assert.deepEqual(fromServer(pol, ROOTS), { action: "BLOCK", reason: "policy_incomplete" }, label);
    assert.deepEqual(fromClient(pol, "tools/call", { name: "echo", arguments: {} }), { action: "BLOCK", reason: "policy_incomplete" }, label);
  }
});

test("stale_catalog still withholds a tools/call between list_changed and a fresh tools/list", () => {
  const pol = policy({ tools: TOOLS, server_requests: { default: "allow" } });
  const runtime = createRuntime();
  decide(pol, "client_to_server", { jsonrpc: "2.0", id: 1, method: "tools/list" }, runtime);
  const listed = decide(
    pol,
    "server_to_client",
    { jsonrpc: "2.0", id: 1, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }] } },
    runtime,
  );
  assert.notEqual(listed.action, "BLOCK");
  const echo = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "echo", arguments: {} } });
  assert.deepEqual(decide(pol, "client_to_server", echo(2), runtime), { action: "ALLOW", reason: "tool_effect" });
  decide(pol, "server_to_client", { jsonrpc: "2.0", method: "notifications/tools/list_changed" }, runtime);
  assert.deepEqual(decide(pol, "client_to_server", echo(3), runtime), { action: "BLOCK", reason: "stale_catalog" });
  decide(pol, "client_to_server", { jsonrpc: "2.0", id: 4, method: "tools/list" }, runtime);
  decide(
    pol,
    "server_to_client",
    { jsonrpc: "2.0", id: 4, result: { tools: [{ name: "echo", description: "echo", inputSchema: { type: "object" } }] } },
    runtime,
  );
  assert.deepEqual(decide(pol, "client_to_server", echo(5), runtime), { action: "ALLOW", reason: "tool_effect" });
});

// The Python gate hands each client-to-server line to this helper. It reads
// the same policy file, so a malformed section withholds there too.
test("python gate helper reads server_requests from the policy file", async () => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtempSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const helper = join(__dirname, "..", "bin", "mcp-awareness-frame.js");
  const dir = mkdtempSync(join(tmpdir(), "van548-"));
  try {
    const run = (section) => {
      const file = join(dir, "policy.json");
      writeFileSync(file, JSON.stringify({ servers: { child: { tools: TOOLS, server_requests: section } } }));
      const res = spawnSync(process.execPath, [helper, "child"], {
        input: '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{}}}\n',
        env: { ...process.env, VANTIO_MCP_MODE: "enforce", VANTIO_MCP_POLICY: file },
        encoding: "utf8",
      });
      assert.equal(res.status, 0, res.stderr);
      return JSON.parse(res.stdout);
    };
    const ok = run({ methods: { [ROOTS]: "allow" } });
    assert.equal(ok.error, null);
    assert.equal(ok.records[0].decision.action, "ALLOW");
    const bad = run({ methods: { [ROOTS]: "yes" } });
    assert.equal(bad.records[0].decision.reason, "policy_incomplete");
    assert.match(bad.error, /"finding":"policy_incomplete"/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
