// VAN-467, VAN-470 (argument keys) and VAN-471: Content-Length framing,
// argument keys in another letter case, and three frame shapes that some
// servers run. VAN-583: Optics observes only; these tests check the records.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { PassThrough, Writable } from "node:stream";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const LIB = pathToFileURL(join(__dirname, "..", "bin", "mcp-awareness", "index.js")).href;
const { createRuntime } = await import(LIB);

const RM = '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}';
const PING = '{"jsonrpc":"2.0","id":2,"method":"ping"}';
const READ = '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"read_file","arguments":{"path":"/data/a"}}}';

// VAN-583: the operator file keeps only `approved` pins. `def` now only
// chooses a listed server (pins for rm and read_file) or no entry.
function server() {
  return { approved: { rm: {}, read_file: {} } };
}
function policy(mode, def) {
  return { schema: "vantio.mcp_policy.v1", mode, injection: "log", rug_pull: "log", servers: def ? { child: server() } : {} };
}
const ALLOW = policy("observe", "allow");
const DENY = policy("observe", "deny");
const NONE = policy("observe", null);
const OBSERVE = policy("observe", "deny");

// Records for the chunks, judged as one stdio stream. VAN-583: nothing is
// withheld, so there is no forwarded side to compare.
function judge(chunks, pol) {
  const runtime = createRuntime();
  const input = Buffer.concat(chunks.map((c) => Buffer.from(c)));
  return { records: runtime.observeBuffer(input, { transport: "stdio", direction: "client_to_server", serverId: "child", policy: pol }).records };
}

const bytes = (text) => Buffer.from(text, "utf8");
const oneByOne = (text) => [...bytes(text)].map((b) => Buffer.from([b]));
const latin = (text) => bytes(text).toString("latin1");
const framed = (body, head = "") => `Content-Length: ${Buffer.byteLength(body)}\r\n${head}\r\n${body}`;

// ---- VAN-467: Content-Length framing ----

const PING_LEN = Buffer.byteLength(PING);
const SMUGGLE = {
  "a call line inside the header block": `Content-Length: ${PING_LEN}\r\n${RM}\r\n\r\n${PING}`,
  "a call after a lone CR in the header line": `Content-Length: ${PING_LEN}\r${RM}\r\n\r\n${PING}`,
  "a call on a line of its own inside the body": framed(`{"jsonrpc":"2.0","id":1,"method":"ping","x":\n${RM}\n}`),
  "a call between lone CRs inside the body": framed(`{"jsonrpc":"2.0","id":1,"method":"ping","x":\r${RM}\r}`),
  "newline-delimited frames as the body": framed(`${PING}\n${RM}\n`),
  "a call in an extra header value": `Content-Length: ${PING_LEN}\r\nX-Note: 1\r\n${RM}\r\n\r\n${PING}`,
  "a call as an extra header line with a name": `Content-Length: ${PING_LEN}\r\nX: ${RM}\r\n\r\n${PING}`,
  "LF-only header lines": `Content-Length: ${PING_LEN}\n${RM}\n\n${PING}`,
  "CR-only header lines": `Content-Length: ${PING_LEN}\r${RM}\r\r${PING}`,
  "mixed CRLF and LF": `Content-Length: ${PING_LEN}\r\n${RM}\n\r\n${PING}`,
  "the same Content-Length twice": `Content-Length: ${PING_LEN}\r\nContent-Length: ${PING_LEN}\r\n${RM}\r\n\r\n${PING}`,
  "two Content-Length values": `Content-Length: ${PING_LEN}\r\nContent-Length: 1\r\n${RM}\r\n\r\n${PING}`,
  "a body shorter than declared, then a call": `Content-Length: ${PING_LEN + 2}\r\n\r\n${PING}\n${RM}\n`,
  "a body longer than declared, the rest is a call": `Content-Length: ${PING_LEN}\r\n\r\n${PING}\n${RM}\n`,
  "a body that ends in the middle of a call line": `Content-Length: ${PING_LEN + 1}\r\n\r\n${PING}\n${RM}\n`,
};


test("Content-Length: a malformed header line is a GAP record and what follows is judged as lines", () => {
  const { records } = judge([SMUGGLE["a call line inside the header block"]], ALLOW);
  assert.deepEqual(records.map((r) => `${r.decision.action}/${r.decision.reason}`), ["GAP/content_length_rejected", "ALLOW/allow", "ALLOW/empty", "ALLOW/allow"]);
});

test("Content-Length: a header block that never ends is recorded when the input ends", () => {
  for (const input of [`Content-Length: ${PING_LEN}`, `Content-Length: ${PING_LEN}\r`, `Content-Length: ${PING_LEN}\r\n`, `Content-Length: ${PING_LEN}\r\n\r\n${PING.slice(0, 9)}`]) {
    const { records } = judge([input], ALLOW);
    assert.equal(records[0].decision.reason, "content_length_rejected");
  }
});

test("Content-Length: a long header line and a long header block are GAP records", () => {
  const long = `Content-Length: 5${" ".repeat(300)}`;
  assert.equal(judge([long], ALLOW).records[0].decision.reason, "content_length_rejected");
  const many = `Content-Length: ${PING_LEN}\r\n${"Content-Type: a/b\r\n".repeat(4)}\r\n${PING}`;
  const out = judge([many], ALLOW);
  assert.equal(out.records[0].decision.reason, "content_length_rejected");
});

test("Content-Length: a header block with anything but one Content-Length and Content-Type lines is a GAP record", () => {
  const heads = [
    `Content-Length: ${PING_LEN}\r\nContent-Length: ${PING_LEN}`,
    `Content-Length: ${PING_LEN}\r\nContent-Length: 1`,
    `Content-Length: ${PING_LEN}\r\nX-Note: 1`,
    `Content-Length: ${PING_LEN}\r\nContent-Type: {"a":[1]}`,
    `Content-Length: 1 1`,
    `Content-Length: -1`,
    `Content-Length: `,
    `Content-Length: 0x29`,
  ];
  for (const head of heads) {
    for (const chunks of [[`${head}\r\n\r\n${PING}`], oneByOne(`${head}\r\n\r\n${PING}`)]) {
      const { records } = judge(chunks, ALLOW);
      assert.equal(records[0].decision.action, "GAP", head);
      assert.equal(records[0].decision.reason, "content_length_rejected", head);
    }
  }
});

test("negative: correct Content-Length frames are judged, not flagged", () => {
  const rules = policy("observe", "deny");
  const session = framed(PING) + framed(READ, "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n") + framed('{"jsonrpc":"2.0","method":"notifications/initialized"}') + `CONTENT-LENGTH:${PING_LEN}\r\n\r\n${PING}`;
  const { records } = judge([session], rules);
  for (const recs of [records, judge(oneByOne(session), rules).records]) {
    assert.equal(recs.length, 4);
    assert.equal(recs.some((r) => r.decision.action === "WOULD_FLAG" || r.decision.action === "GAP"), false);
  }
});

// ---- VAN-471: method plus result, no usable id, stripped prefix ----

const action = (line, pol) => {
  const { records } = judge([line], pol);
  return { last: records[records.length - 1].decision };
};

test("a frame with a method and a result or an error is judged as a request and recorded as mixed_frame", () => {
  for (const extra of ['"result":{}', '"error":{"code":1,"message":"x"}', '"Result":{}', '"ERROR":null']) {
    const mixed = `${RM.slice(0, -1)},${extra}}`;
    const { records } = judge([`${mixed}\n`], DENY);
    assert.equal(records[0].decision.action, "WOULD_FLAG");
    assert.equal(records[0].decision.reason, "mixed_frame");
    assert.equal(records[0].method, "tools/call");
  }
  // A benign method does not make the pair acceptable either.
  const ping = '{"jsonrpc":"2.0","id":2,"method":"ping","result":{"content":[{"type":"text","text":"x"}]}}\n';
  assert.equal(action(ping, ALLOW).last.reason, "mixed_frame");
});

test("a mixed_frame record with a method and a result does not use up the pending request with its id", () => {
  const runtime = createRuntime();
  const meta = { transport: "stdio", serverId: "child", policy: ALLOW };
  runtime.observeBuffer(Buffer.from(`${PING}\n`), { ...meta, direction: "client_to_server" });
  const mixed = runtime.observeBuffer(Buffer.from('{"jsonrpc":"2.0","id":2,"method":"ping","result":{}}\n'), { ...meta, direction: "client_to_server" }).records[0];
  assert.equal(mixed.decision.reason, "mixed_frame");
  const answer = runtime.observeBuffer(Buffer.from('{"jsonrpc":"2.0","id":2,"result":{}}\n'), { ...meta, direction: "server_to_client" }).records[0];
  assert.equal(answer.decision.action, "ALLOW");
});

test("negative: a plain result and a plain error are still results", () => {
  const runtime = createRuntime();
  const meta = { transport: "stdio", serverId: "child", policy: ALLOW };
  runtime.observeBuffer(Buffer.from(`${PING}\n`), { ...meta, direction: "client_to_server" });
  const ok = runtime.observeBuffer(Buffer.from('{"jsonrpc":"2.0","id":2,"result":{}}\n'), { ...meta, direction: "server_to_client" }).records[0];
  assert.equal(ok.decision.action, "ALLOW");
  const stray = runtime.observeBuffer(Buffer.from('{"jsonrpc":"2.0","id":5,"error":{"code":1,"message":"x"}}\n'), { ...meta, direction: "server_to_client" }).records[0];
  assert.equal(stray.decision.reason, "unmatched_result");
});

const NO_ID = {
  "no id": '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}',
  "id null": '{"jsonrpc":"2.0","id":null,"method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}',
  "id 1.5": '{"jsonrpc":"2.0","id":1.5,"method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}',
  "id true": '{"jsonrpc":"2.0","id":true,"method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}',
  "id object": '{"jsonrpc":"2.0","id":{},"method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}',
  "dotless i in the id key": '{"jsonrpc":"2.0","ıd":9,"method":"tools/call","params":{"name":"rm","arguments":{"path":"CANARY_RM"}}}',
  "an allowed tool, no id": '{"jsonrpc":"2.0","method":"tools/call","params":{"name":"read_file","arguments":{"path":"CANARY_RM"}}}',
  "tools/list, no id": '{"jsonrpc":"2.0","method":"tools/list","params":{"x":"CANARY_RM"}}',
  "another method, no id": '{"jsonrpc":"2.0","method":"custom/exec","params":{"x":"CANARY_RM"}}',
};

for (const [name, frame] of Object.entries(NO_ID)) {
  test(`a request with no usable id (${name}) is recorded as missing_id`, () => {
    const { last } = action(`${frame}\n`, ALLOW);
    assert.equal(last.action, "WOULD_FLAG");
    assert.equal(last.reason, "missing_id");
  });
}

// JavaScript trim() and Python str.strip() between them remove these from the
// start of a line. CR and LF end a line and are covered by the line tests.
const STRIPPED = ["\t", "\v", "\f", " ", "\u001c", "\u001d", "\u001e", "\u001f", "\u0085", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", "　", "﻿"];

test("negative: a stripped prefix is judged as JSON, and other text is not JSON", () => {
  for (const ch of STRIPPED) {
    const input = `${ch}${PING}\n${ch}plain text {\n`;
    const { records } = judge([input], ALLOW);
    assert.deepEqual(records.map((r) => r.decision.reason), ["allow", "ignored_non_json"]);
  }
  // U+0000 and U+200B are not stripped by those readers: the line stays plain text.
  for (const ch of ["\u0000", "​", "x"]) {
    assert.equal(judge([`${ch}${RM}\n`], ALLOW).records[0].decision.reason, "ignored_non_json");
  }
});

// ---- VAN-470: argument keys in another letter case ----

const call = (args) => `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":${args}}}\n`;

test("two argument keys that fold to one name are recorded as duplicate_key", () => {
  for (const args of ['{"path":"/safe/a","Path":"/etc/shadow"}', '{"Path":"/etc/shadow","path":"/safe/a"}', '{"PATH":"/safe/a","Path":"/safe/b"}', '{"mode":"r","Mode":"w","path":"/safe/a"}']) {
    for (const pol of [ALLOW, DENY]) {
      const { last } = action(call(args), pol);
      assert.equal(last.action, "WOULD_FLAG");
      assert.equal(last.reason, "duplicate_key", args);
    }
  }
});
