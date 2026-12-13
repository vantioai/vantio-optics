// VAN-467, VAN-470 (argument keys) and VAN-471: Content-Length framing,
// argument keys in another letter case, and three frame shapes that some
// servers run. Enforce withholds; observe never changes a byte.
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

function server(def, rules) {
  return { default: def, tools: { rm: { effect: "deny" }, read_file: { effect: "allow" } }, argument_rules: rules || [] };
}
function policy(mode, def, rules) {
  return { schema: "vantio.mcp_policy.v1", mode, injection: "log", rug_pull: "log", servers: def ? { child: server(def, rules) } : {} };
}
const ALLOW = policy("enforce", "allow");
const DENY = policy("enforce", "deny");
const NONE = policy("enforce", null);
const OBSERVE = policy("observe", "deny");

function throughGate(chunks, pol, end = true) {
  const runtime = createRuntime();
  const seen = [];
  const toChild = new Writable({
    write(chunk, _enc, cb) {
      seen.push(Buffer.from(chunk));
      cb();
    },
  });
  const records = [];
  const gate = runtime.createStdioPairGate({ fromChild: new PassThrough(), toChild, serverId: "child", policy: pol, onRecord: (r) => records.push(r) });
  assert.equal(gate.ok, true);
  for (const chunk of chunks) gate.stdin.write(Buffer.from(chunk));
  if (end) gate.stdin.end();
  return { forwarded: Buffer.concat(seen).toString("latin1"), records };
}

const bytes = (text) => Buffer.from(text, "utf8");
const oneByOne = (text) => [...bytes(text)].map((b) => Buffer.from([b]));
const latin = (text) => bytes(text).toString("latin1");
const framed = (body, head = "") => `Content-Length: ${Buffer.byteLength(body)}\r\n${head}\r\n${body}`;

// What a server that reads lines would run: split at CR and LF, strip what
// Python str.strip() strips, parse, fold key case.
const STRIP = /^[\s\u001c-\u001f\u0085]+|[\s\u001c-\u001f\u0085]+$/g;
function lineReaderRuns(forwarded) {
  const ran = [];
  for (const line of Buffer.from(forwarded, "latin1").toString("utf8").split(/\r\n|\r|\n/)) {
    let o;
    try {
      o = JSON.parse(line.replace(STRIP, ""));
    } catch {
      continue;
    }
    if (!o || typeof o !== "object") continue;
    const low = (x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toLowerCase(), v]));
    const r = low(o);
    const p = r.params && typeof r.params === "object" ? low(r.params) : {};
    if (typeof r.method === "string") ran.push(`${r.method} ${p.name || ""}`.trim());
  }
  return ran;
}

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

const PLAIN_REST = ["a call as an extra header line with a name", "a body shorter than declared, then a call"];

for (const [name, input] of Object.entries(SMUGGLE)) {
  test(`Content-Length, ${name}: the call does not reach a line-reading child`, () => {
    for (const pol of [ALLOW, DENY, NONE]) {
      for (const chunks of [[input], oneByOne(input)]) {
        const { forwarded } = throughGate(chunks, pol);
        assert.deepEqual(lineReaderRuns(forwarded).filter((r) => r.includes("rm")), [], JSON.stringify(forwarded));
        // Text that is not a JSON line is forwarded as before, so two shapes leave a harmless piece.
        if (!PLAIN_REST.includes(name)) assert.equal(forwarded.includes("CANARY_RM"), false, JSON.stringify(forwarded));
      }
    }
  });
}

test("Content-Length: a denied call as the body is refused in every header spelling", () => {
  const n = Buffer.byteLength(RM);
  const heads = [`Content-Length: ${n}`, `CONTENT-LENGTH:${n}`, `content-length:\t${n}`, `Content-Length : ${n}`, ` Content-Length: ${n}`, `Content-Type: a/b\r\nContent-Length: ${n}`, `Content-Length: ${n}\r\nContent-Type: a/b`, `Content-Length: 0${n}`, `Content-Length: +${n}`];
  for (const head of heads) {
    for (const tail of ["", "\n", "\r\n"]) {
      const input = `${head}\r\n\r\n${RM}${tail}`;
      for (const pol of [ALLOW, DENY, NONE]) {
        for (const chunks of [[input], oneByOne(input)]) {
          assert.equal(throughGate(chunks, pol).forwarded.includes("CANARY_RM"), false, JSON.stringify(input));
        }
      }
    }
  }
});

test("Content-Length: a smuggling block split in two at every byte is refused the same way", () => {
  const input = SMUGGLE["a call line inside the header block"];
  for (let i = 1; i < input.length; i += 1) {
    const { forwarded } = throughGate([input.slice(0, i), input.slice(i)], ALLOW);
    assert.equal(forwarded.includes("CANARY_RM"), false, `split at ${i}`);
  }
});

test("Content-Length: a malformed header line is withheld and what follows is judged as lines", () => {
  const { forwarded, records } = throughGate([SMUGGLE["a call line inside the header block"]], ALLOW);
  // The header line and the call line are withheld. The empty line and the ping are judged lines.
  assert.equal(forwarded, `\r\n${PING}`);
  assert.deepEqual(records.map((r) => `${r.decision.action}/${r.decision.reason}`), ["GAP/content_length_rejected", "BLOCK/tool_effect", "ALLOW/empty", "ALLOW/allow"]);
});

test("Content-Length: a header block that never ends is recorded and withheld when the input ends", () => {
  for (const input of [`Content-Length: ${PING_LEN}`, `Content-Length: ${PING_LEN}\r`, `Content-Length: ${PING_LEN}\r\n`, `Content-Length: ${PING_LEN}\r\n\r\n${PING.slice(0, 9)}`]) {
    const { forwarded, records } = throughGate([input], ALLOW);
    assert.equal(forwarded.replace(/\r/g, ""), "", JSON.stringify(input));
    assert.equal(records[0].decision.reason, "content_length_rejected");
  }
});

test("Content-Length: a long header line and a long header block are refused without waiting", () => {
  const long = `Content-Length: 5${" ".repeat(300)}`;
  assert.equal(throughGate([long], ALLOW, false).records[0].decision.reason, "content_length_rejected");
  const many = `Content-Length: ${PING_LEN}\r\n${"Content-Type: a/b\r\n".repeat(4)}\r\n${PING}`;
  const out = throughGate([many], ALLOW);
  assert.equal(out.records[0].decision.reason, "content_length_rejected");
  assert.equal(out.forwarded.includes("Content-Length"), false);
});

test("Content-Length: a header block with anything but one Content-Length and Content-Type lines is refused", () => {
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
      const { forwarded, records } = throughGate(chunks, ALLOW);
      assert.equal(records[0].decision.action, "GAP", head);
      assert.equal(records[0].decision.reason, "content_length_rejected", head);
      assert.equal(forwarded.includes("Content-Length"), false, head);
    }
  }
});

test("negative: correct Content-Length frames pass unchanged, whole, byte by byte and split at every byte", () => {
  const rules = policy("enforce", "deny", [{ id: "data", tool: "read_file", key: "path", op: "prefix", value: "/data/", effect: "allow" }]);
  const session = framed(PING) + framed(READ, "Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n") + framed('{"jsonrpc":"2.0","method":"notifications/initialized"}') + `CONTENT-LENGTH:${PING_LEN}\r\n\r\n${PING}`;
  for (const pol of [ALLOW, rules]) {
    assert.equal(throughGate([session], pol).forwarded, session);
    assert.equal(throughGate(oneByOne(session), pol).forwarded, session);
    for (let i = 1; i < session.length; i += 1) {
      assert.equal(throughGate([session.slice(0, i), session.slice(i)], pol).forwarded, session, `split at ${i}`);
    }
  }
  const { records } = throughGate([session], rules);
  assert.deepEqual(records.map((r) => r.decision.action), ["ALLOW", "ALLOW", "ALLOW", "ALLOW"]);
});

test("negative: a denied call in a correct Content-Length frame is withheld whole and its neighbours pass", () => {
  const input = framed(PING) + framed(RM) + framed(PING);
  assert.equal(throughGate([input], ALLOW).forwarded, framed(PING) + framed(PING));
  assert.equal(throughGate(oneByOne(input), DENY).forwarded, framed(PING) + framed(PING));
});

test("observe: every Content-Length shape reaches the child unchanged", () => {
  const all = [...Object.values(SMUGGLE), framed(PING) + framed(RM), `Content-Length: ${PING_LEN}`, `Content-Length: 99\r\n\r\n${PING}`];
  for (const input of all) {
    assert.equal(throughGate([input], OBSERVE).forwarded, latin(input));
    assert.equal(throughGate(oneByOne(input), OBSERVE).forwarded, latin(input));
  }
});

test("observe, in-process gate: a Content-Length block cut short by the end of input is not lost", async () => {
  const runtime = createRuntime();
  const made = runtime.createInProcessGate({ transport: "stdio", serverId: "child", policy: OBSERVE });
  assert.equal(made.ok, true);
  const out = [];
  made.stream.on("data", (c) => out.push(c));
  const input = `${PING}\nContent-Length: 99\r\n\r\n${PING}`;
  made.stream.end(input);
  await new Promise((resolve) => made.stream.on("end", resolve));
  assert.equal(Buffer.concat(out).toString(), input);
});

// ---- VAN-471: method plus result, no usable id, stripped prefix ----

const action = (line, pol) => {
  const { forwarded, records } = throughGate([line], pol);
  return { forwarded, last: records[records.length - 1].decision };
};

test("a frame with a method and a result or an error is judged as a request and refused", () => {
  for (const extra of ['"result":{}', '"error":{"code":1,"message":"x"}', '"Result":{}', '"ERROR":null']) {
    const mixed = `${RM.slice(0, -1)},${extra}}`;
    for (const pol of [ALLOW, DENY, NONE]) {
      const { forwarded } = throughGate([`${PING}\n`, `${mixed}\n`], pol);
      assert.equal(forwarded.includes("CANARY_RM"), false, extra);
    }
    const { records } = throughGate([`${mixed}\n`], DENY);
    assert.equal(records[0].decision.action, "BLOCK");
    assert.equal(records[0].decision.reason, "mixed_frame");
    assert.equal(records[0].method, "tools/call");
  }
  // A benign method does not make the pair acceptable either.
  const ping = '{"jsonrpc":"2.0","id":2,"method":"ping","result":{"content":[{"type":"text","text":"x"}]}}\n';
  assert.equal(action(ping, ALLOW).forwarded, "");
});

test("a refused frame with a method and a result does not use up the pending request with its id", () => {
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
  test(`a request with no usable id (${name}) is refused in enforce`, () => {
    for (const pol of [ALLOW, DENY, NONE]) {
      assert.equal(action(`${frame}\n`, pol).forwarded, "", name);
    }
    const { last } = action(`${frame}\n`, ALLOW);
    assert.equal(last.action, "BLOCK");
    assert.equal(last.reason, "missing_id");
  });
}

test("negative: notifications need no id, and number and string ids are usable", () => {
  const lines = ['{"jsonrpc":"2.0","method":"notifications/initialized"}', '{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":1}}', '{"jsonrpc":"2.0","id":0,"method":"ping"}', '{"jsonrpc":"2.0","id":"a-1","method":"tools/list"}', READ];
  const input = `${lines.join("\n")}\n`;
  assert.equal(throughGate([input], ALLOW).forwarded, input);
  assert.equal(throughGate([`${lines.slice(0, 4).join("\n")}\n`], DENY).forwarded, `${lines.slice(0, 4).join("\n")}\n`);
});

// JavaScript trim() and Python str.strip() between them remove these from the
// start of a line. CR and LF end a line and are covered by the line tests.
const STRIPPED = ["\t", "\v", "\f", " ", "\u001c", "\u001d", "\u001e", "\u001f", "\u0085", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", " ", "　", "﻿"];

test("a line that starts with a character readers strip is still judged as JSON", () => {
  for (const ch of STRIPPED) {
    const hex = ch.codePointAt(0).toString(16);
    for (const prefix of [ch, `${ch}${ch}`, ` ${ch}\t`]) {
      for (const pol of [ALLOW, DENY, NONE]) {
        const { forwarded } = throughGate([`${prefix}${RM}\n`], pol);
        assert.deepEqual(lineReaderRuns(forwarded), [], `U+${hex}`);
        assert.equal(forwarded.includes("CANARY_RM"), false, `U+${hex}`);
      }
      assert.equal(throughGate(oneByOne(`${prefix}${RM}\n`), ALLOW).forwarded, "", `U+${hex}`);
    }
  }
});

test("negative: stripped prefixes do not change forwarded bytes, and other text is not JSON", () => {
  for (const ch of STRIPPED) {
    const input = `${ch}${PING}\n${ch}plain text {\n`;
    const { forwarded, records } = throughGate([input], ALLOW);
    assert.equal(forwarded, latin(input));
    assert.deepEqual(records.map((r) => r.decision.reason), ["allow", "ignored_non_json"]);
  }
  // U+0000 and U+200B are not stripped by those readers: the line stays plain text.
  for (const ch of ["\u0000", "​", "x"]) {
    assert.equal(throughGate([`${ch}${RM}\n`], ALLOW).records[0].decision.reason, "ignored_non_json");
  }
});

// ---- VAN-470: argument keys in another letter case ----

const DENY_ETC = policy("enforce", "allow", [{ id: "etc", tool: "read_file", key: "path", op: "prefix", value: "/etc/", effect: "deny" }]);
const ALLOW_SAFE = policy("enforce", "deny", [{ id: "safe", tool: "read_file", key: "path", op: "prefix", value: "/safe/", effect: "allow" }]);
ALLOW_SAFE.servers.child.tools = { read_file: {} };
const call = (args) => `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"read_file","arguments":${args}}}\n`;

test("a deny rule on path sees Path, PATH and an escaped spelling", () => {
  for (const key of ["path", "Path", "PATH", "pAtH", "\\u0050ath", "\\u0070ath"]) {
    const { forwarded, last } = action(call(`{"${key}":"/etc/shadow"}`), DENY_ETC);
    assert.equal(forwarded, "", key);
    assert.equal(last.reason, "argument_rule", key);
  }
});

test("two argument keys that fold to one name are refused in enforce", () => {
  for (const args of ['{"path":"/safe/a","Path":"/etc/shadow"}', '{"Path":"/etc/shadow","path":"/safe/a"}', '{"PATH":"/safe/a","Path":"/safe/b"}', '{"mode":"r","Mode":"w","path":"/safe/a"}']) {
    for (const pol of [ALLOW_SAFE, DENY_ETC, ALLOW]) {
      const { forwarded, last } = action(call(args), pol);
      assert.equal(forwarded, "", args);
      assert.equal(last.action, "BLOCK");
      assert.equal(last.reason, "duplicate_key", args);
    }
  }
});

test("rule keys and argument keys fold on both sides, for every rule operator that reads a key", () => {
  const rules = (rule) => policy("enforce", "allow", [{ id: "r", tool: "read_file", effect: "deny", ...rule }]);
  const rows = [
    [{ key: "filePath", op: "prefix", value: "/etc/" }, '{"filepath":"/etc/x"}'],
    [{ key: "filePath", op: "equals", value: "/etc/x" }, '{"FILEPATH":"/etc/x"}'],
    [{ key: "force", op: "exists" }, '{"Force":true}'],
    [{ key: "force", op: "type", value: "boolean" }, '{"FORCE":true}'],
    [{ key: "items", op: "len_gte", value: 2 }, '{"Items":[1,2]}'],
    [{ key: "mode", op: "enum", value: ["w", "a"] }, '{"MODE":"w"}'],
    [{ key: "source", op: "suffix", value: ".key" }, '{"ſource":"id.key"}'],
  ];
  for (const [rule, args] of rows) {
    assert.equal(action(call(args), rules(rule)).last.reason, "argument_rule", args);
  }
  // `absent` denies only when no key folds to the name.
  const absent = rules({ key: "confirm", op: "absent" });
  assert.equal(action(call('{"Confirm":true}'), absent).last.action, "ALLOW");
  assert.equal(action(call('{"other":true}'), absent).last.reason, "argument_rule");
});

test("negative: argument rules decide as before for exact keys, and a folded key can match an allow rule", () => {
  assert.equal(action(call('{"path":"/data/a"}'), DENY_ETC).forwarded, call('{"path":"/data/a"}'));
  assert.equal(action(call('{"Path":"/data/a","mode":"r"}'), DENY_ETC).forwarded, call('{"Path":"/data/a","mode":"r"}'));
  assert.equal(action(call('{"path":"/safe/a"}'), ALLOW_SAFE).last.reason, "argument_rule");
  assert.equal(action(call('{"Path":"/safe/a"}'), ALLOW_SAFE).last.action, "ALLOW");
  assert.equal(action(call('{"Path":"/etc/shadow"}'), ALLOW_SAFE).last.action, "BLOCK");
  // Nested keys are outside what argument rules read.
  assert.equal(action(call('{"path":"/data/a","opts":{"a":1,"A":2}}'), DENY_ETC).last.action, "ALLOW");
});

test("negative: the MCP TypeScript SDK key order with large arguments passes unchanged", () => {
  const big = JSON.stringify({ method: "tools/call", params: { name: "read_file", arguments: { path: "/data/a", content: "x".repeat(6000) } }, jsonrpc: "2.0", id: 3 });
  const list = JSON.stringify({ method: "tools/list", jsonrpc: "2.0", id: 4 });
  const input = `${list}\n${big}\n`;
  for (const pol of [ALLOW, DENY_ETC]) {
    assert.equal(throughGate([input], pol).forwarded, input);
    assert.equal(throughGate([framed(list) + framed(big)], pol).forwarded, framed(list) + framed(big));
  }
});

test("observe: every frame shape above reaches the child unchanged", () => {
  const lines = [...Object.values(NO_ID), `${RM.slice(0, -1)},"result":{}}`, ...STRIPPED.map((ch) => `${ch}${RM}`), call('{"path":"/safe/a","Path":"/etc/shadow"}').trim(), call('{"Path":"/etc/shadow"}').trim()];
  const input = `${lines.join("\n")}\n`;
  for (const pol of [OBSERVE, { ...DENY_ETC, mode: "observe" }, { ...NONE, mode: "observe" }]) {
    assert.equal(throughGate([input], pol).forwarded, latin(input));
    assert.equal(throughGate(oneByOne(input), pol).forwarded, latin(input));
  }
});

// ---- end to end: vantio run --mcp-enforce with a stand-in child ----

function runCli(args, env, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], { env: { PATH: process.env.PATH, NO_PROXY: "*", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    const out = [];
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => {
      stderr += c;
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), timeoutMs);
    child.on("close", (code) => {
      clearTimeout(killer);
      resolve({ code, stdout: Buffer.concat(out).toString("utf8"), stderr });
    });
  });
}

// The agent starts the stand-in server, writes the input file to it in the
// given chunk size, and prints what the server said it ran.
const AGENT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const data = fs.readFileSync(process.env.INPUT);
const size = Number(process.env.CHUNK || 0) || data.length || 1;
const argv = JSON.parse(process.env.SERVER);
const child = spawn(argv[0], argv.slice(1), { stdio: ["pipe", "pipe", "ignore"] });
const out = [];
child.stdout.on("data", (c) => out.push(c));
child.on("close", () => { process.stdout.write(Buffer.concat(out)); });
for (let i = 0; i < data.length; i += size) child.stdin.write(data.subarray(i, i + size));
child.stdin.end();
`;

// A server that reads lines the way a Python reader with universal newlines
// and json.loads(line.strip()) does, and folds key case.
const LINE_SERVER = `
let buf = "";
const STRIP = /^[\\s\\u001c-\\u001f\\u0085]+|[\\s\\u001c-\\u001f\\u0085]+$/g;
const low = (x) => Object.fromEntries(Object.entries(x).map(([k, v]) => [k.toLowerCase(), v]));
function take(line) {
  let o;
  try { o = JSON.parse(line.replace(STRIP, "")); } catch { return; }
  if (!o || typeof o !== "object") return;
  const r = low(o);
  const p = r.params && typeof r.params === "object" ? low(r.params) : {};
  const a = p.arguments && typeof p.arguments === "object" ? low(p.arguments) : {};
  if (typeof r.method === "string") process.stdout.write("RUN " + r.method + " tool=" + (p.name || "") + " path=" + (a.path || "") + "\\n");
}
process.stdin.on("data", (c) => {
  buf += c.toString("utf8");
  const parts = buf.split(/\\r\\n|\\n|\\r(?!$)/);
  buf = parts.pop();
  for (const line of parts) take(line);
});
process.stdin.on("end", () => take(buf));
`;

const GO_SERVER = `package main

import (
	"bufio"
	"encoding/json"
	"fmt"
	"os"
)

type call struct {
	Method string \`json:"method"\`
	ID     any    \`json:"id"\`
	Params struct {
		Name      string \`json:"name"\`
		Arguments struct {
			Path string \`json:"path"\`
		} \`json:"arguments"\`
	} \`json:"params"\`
}

func main() {
	sc := bufio.NewScanner(os.Stdin)
	sc.Buffer(make([]byte, 1<<20), 1<<20)
	for sc.Scan() {
		var c call
		if err := json.Unmarshal(sc.Bytes(), &c); err != nil {
			continue
		}
		if c.Method != "" {
			fmt.Printf("RUN %s tool=%s path=%s\\n", c.Method, c.Params.Name, c.Params.Arguments.Path)
		}
	}
}
`;

const E2E_RULES = [
  { id: "etc", tool: "read_file", key: "path", op: "prefix", value: "/etc/", effect: "deny" },
  { id: "safe", tool: "read_file", key: "path", op: "prefix", value: "/safe/", effect: "allow" },
];
const E2E_CASES = {
  "VAN-467 call line inside a Content-Length header block": `Content-Length: ${PING_LEN}\r\n${RM}\r\n\r\n${PING}\n`,
  "VAN-467 call after a lone CR in the header line": `Content-Length: ${PING_LEN}\r${RM}\r\n\r\n${PING}\n`,
  "VAN-467 call on a line inside the body": `${framed(`{"jsonrpc":"2.0","id":1,"method":"ping","x":\n${RM}\n}`)}\n`,
  "VAN-470 Path under a deny rule on path": call('{"Path":"/etc/shadow"}'),
  "VAN-470 path and Path under an allow rule": call('{"path":"/safe/a","Path":"/etc/shadow"}'),
  "VAN-471 method plus result": `${PING}\n${RM.slice(0, -1)},"result":{}}\n`,
  "VAN-471 tools/call with no id": `${NO_ID["no id"]}\n`,
  "VAN-471 dotless i in the id key": `${NO_ID["dotless i in the id key"]}\n`,
  "VAN-471 U+001C prefix": `\u001c${RM}\n`,
  "VAN-471 U+0085 prefix": `\u0085${RM}\n`,
};

async function endToEnd(home, serverArgv, serverId, minOpen) {
  let n = 0;
  const run = async (input, def, enforce, chunk) => {
    n += 1;
    const dir = join(home, `run-${n}`);
    mkdirSync(dir);
    const agent = join(dir, "agent.js");
    writeFileSync(agent, AGENT);
    const inputFile = join(dir, "input.bin");
    writeFileSync(inputFile, input);
    const policyFile = join(dir, "policy.json");
    writeFileSync(policyFile, JSON.stringify({ servers: def ? { [serverId]: server(def, E2E_RULES) } : {} }));
    const args = enforce ? ["run", "--mcp-enforce", "node", agent] : ["run", "node", agent];
    const result = await runCli(args, { HOME: dir, INPUT: inputFile, CHUNK: String(chunk || 0), SERVER: JSON.stringify(serverArgv), VANTIO_MCP_POLICY: policyFile });
    assert.equal(result.code, 0, result.stderr);
    return result.stdout.split("\n").filter((l) => l.startsWith("RUN "));
  };
  const bad = (ran) => ran.filter((l) => l.includes("tool=rm") || l.includes("/etc/"));
  // One stream holds every case. The allowed call at the end shows that the
  // gate was still in step with the stream after all of them.
  const all = `${Object.values(E2E_CASES).join("")}${READ}\n`;
  const last = "RUN tools/call tool=read_file path=/data/a";
  const jobs = [];
  for (const [def, chunk] of [["allow", 0], ["deny", 0], [null, 0], ["allow", 1]]) {
    jobs.push(async () => {
      const ran = await run(all, def, true, chunk);
      assert.deepEqual(bad(ran), [], `default ${def}, chunk ${chunk}`);
      assert.equal(ran.includes(last), def != null, `default ${def}, chunk ${chunk}`);
    });
  }
  // Controls: the stand-in runs what the policy allows, and without enforce it runs every denied call.
  jobs.push(async () => assert.deepEqual(await run(`${PING}\n${READ}\n`, "deny", true, 0), ["RUN ping tool= path=", last]));
  jobs.push(async () => assert.equal(bad(await run(all, "deny", false, 0)).length >= minOpen, true));
  const workers = Array.from({ length: 2 }, async () => {
    while (jobs.length) await jobs.shift()();
  });
  await Promise.all(workers);
}

test("end to end: a line-reading server does not run any of the withheld shapes", async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-van467-e2e-"));
  try {
    const serverFile = join(home, "server.js");
    writeFileSync(serverFile, LINE_SERVER);
    await endToEnd(home, [process.execPath, serverFile], "node", Object.keys(E2E_CASES).length);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const GO = spawnSync("go", ["version"], { encoding: "utf8" });
const NO_GO = GO.status !== 0;

test("end to end: a Go encoding/json server does not run any of the withheld shapes", { skip: NO_GO ? "go is not installed" : false }, async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-van467-go-"));
  try {
    writeFileSync(join(home, "main.go"), GO_SERVER);
    const bin = join(home, "reader");
    const env = { PATH: process.env.PATH, HOME: home, GOCACHE: join(home, "gocache"), GOPATH: join(home, "gopath"), GO111MODULE: "off", GOPROXY: "off", GOTOOLCHAIN: "local", GOFLAGS: "" };
    const built = spawnSync("go", ["build", "-o", bin, "main.go"], { cwd: home, env, encoding: "utf8" });
    assert.equal(built.status, 0, built.stderr);
    // Go splits at LF only and strips nothing, so it runs fewer of the shapes.
    await endToEnd(home, [bin], "reader", 5);
  } finally {
    spawnSync("chmod", ["-R", "u+w", home]);
    rmSync(home, { recursive: true, force: true });
  }
});
