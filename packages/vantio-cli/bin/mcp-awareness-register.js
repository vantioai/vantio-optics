/**
 * In-process MCP awareness for `vantio run`.
 *
 * This module is not Phantom Engine and it does not open a socket, listen,
 * or spawn a proxy. It observes only (VAN-583): it reads a copy of bytes the
 * process already holds, and every frame is forwarded unchanged. Injection
 * and rug-pull detection are findings in the record. Records keep the
 * library's closed fields. Payload text is not a field.
 */

import { createRequire } from "node:module";
import { libraryHref, resolveLibrary } from "./mcp-awareness-paths.js";
import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);
const MAX_FRAME = 256 * 1024;
const MAX_LOG = 1024 * 1024;
const MAX_POLICY = 64 * 1024;
const ID_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const RULES_NOTE =
  "[ ∅ VANTIO ] VANTIO_MCP_POLICY: allow/deny rules are ignored. Optics keeps only the approved pins. Rule-based control is Phantom Engine (Roadmap).\n";

const enabled = process.env.VANTIO_MCP_AWARENESS === "on" || process.env.VANTIO_MCP_AWARENESS === "1";

if (enabled && !globalThis.__vantioMcpAwareness) {
  globalThis.__vantioMcpAwareness = true;
  await boot();
}

async function boot() {
  try {
    const target = resolveLibrary();
    if (!existsSync(target)) return;
    const loaded = await import(libraryHref());
    if (!loaded || typeof loaded.createRuntime !== "function") return;
    install(loaded.createRuntime());
  } catch {
    // A missing library or a bad policy must not stop the workload.
  }
}

function install(runtime) {
  const policy = loadPolicy();
  const writeLog = openLog();
  process.stderr.write(`[ ∅ VANTIO ] mcp awareness mode=observe injection=log rug_pull=log\n`);
  const removed = removedSettings();
  if (removed.length) {
    process.stderr.write(
      `[ ∅ VANTIO ] ${removed.join(", ")}: block mode was removed. MCP findings are logged only and every frame is forwarded.\n`,
    );
  }
  // `vantio run` says this once and sets VANTIO_MCP_RULES_NOTED for its children.
  if (process.env.VANTIO_MCP_RULES_NOTED !== "1" && runtime.normalizePolicy(policy).rules_ignored) {
    process.stderr.write(RULES_NOTE);
  }
  patchFetch(runtime, policy, writeLog);
  patchSpawn(runtime, policy, writeLog);
}

// `vantio run` already says this once and passes observe and log to the
// child. This note covers a process that loads the register by itself.
function removedSettings() {
  const out = [];
  if (process.env.VANTIO_MCP_MODE === "enforce") out.push("VANTIO_MCP_MODE=enforce");
  if (process.env.VANTIO_MCP_INJECTION === "block") out.push("VANTIO_MCP_INJECTION=block");
  if (process.env.VANTIO_MCP_RUG_PULL === "block") out.push("VANTIO_MCP_RUG_PULL=block");
  return out;
}

function loadPolicy() {
  let servers = {};
  const file = process.env.VANTIO_MCP_POLICY;
  if (file) {
    try {
      const info = statSync(file);
      if (info.isFile() && info.size <= MAX_POLICY) {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.servers && typeof parsed.servers === "object") {
          servers = parsed.servers;
        }
      }
    } catch {
      servers = {};
    }
  }
  return { schema: "vantio.mcp_policy.v1", mode: "observe", injection: "log", rug_pull: "log", servers };
}

function openLog() {
  // Same rule as the run-log readers: a blank VANTIO_HOME is unset.
  const root = (process.env.VANTIO_HOME || "").trim() || join(homedir(), ".vantio");
  const file = join(root, "mcp-observations.jsonl");
  return function writeLog(record) {
    try {
      if (!record || record.schema !== "vantio.mcp_observation.v1") return;
      const reason = record.decision && record.decision.reason;
      if (reason === "ignored_non_json" || reason === "empty") return;
      const line = `${JSON.stringify(maskMcpRecord(withProcess(record)))}\n`;
      mkdirSync(root, { recursive: true });
      const size = existsSync(file) ? statSync(file).size : 0;
      if (size >= MAX_LOG) return;
      appendFileSync(file, line);
    } catch {
      // The log is not an availability dependency.
    }
  };
}

// VAN-642: optional fields on vantio.mcp_observation.v1. `pid` is this
// process (the MCP client) and `pid_start` its start time on Linux.
// `trace_id` is a W3C trace-id (TRACEPARENT first, then VANTIO_TRACE_ID);
// any other form is left out. Rules: mcp-observation-fields.cjs.
let fields = null;
let startTicks;

function withProcess(record) {
  if (!fields) fields = require("./mcp-observation-fields.cjs");
  if (startTicks === undefined) startTicks = fields.pidStart();
  const out = { ...record, pid: process.pid };
  if (startTicks != null) out.pid_start = startTicks;
  const traceId = fields.traceIdFromEnv(process.env);
  if (traceId) out.trace_id = traceId;
  return out;
}

// An HTTP record keeps the request URL path. maskMcpRecord drops the query
// and fragment and masks a secret-looking segment before the line is written.
function withPath(writeLog, input) {
  const path = pathFromInput(input);
  if (!path) return writeLog;
  return (record) => writeLog(record && typeof record === "object" ? { ...record, path } : record);
}

function pathFromInput(input) {
  try {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    return new URL(href).pathname || null;
  } catch {
    return null;
  }
}

// Server and tool names pass the same mask as recorded paths (VAN-592).
function maskMcpRecord(record) {
  return require("./optics-mask.cjs").maskMcpRecord(record);
}

function patchFetch(runtime, policy, writeLog) {
  if (typeof globalThis.fetch !== "function" || globalThis.fetch.__vantioMcpFetch) return;
  const orig = globalThis.fetch;
  function vantioMcpFetch(input, init) {
    const body = bufferedBody(init);
    const mcp = body ? looksLikeJsonRpc(body) : false;
    if (mcp) observeRequest(runtime, policy, writeLog, input, body);
    const pending = orig.apply(this, arguments);
    if (mcp && pending && typeof pending.then === "function") {
      pending.then((response) => observeResponse(runtime, policy, writeLog, input, response), () => {});
    }
    return pending;
  }
  vantioMcpFetch.__vantioMcpFetch = true;
  globalThis.fetch = vantioMcpFetch;
}

function observeRequest(runtime, policy, writeLog, input, body) {
  writeLog = withPath(writeLog, input);
  try {
    const out = runtime.inspectExchange({
      policy,
      serverId: serverIdFromInput(input),
      requestBody: body,
      requestType: "application/json",
    });
    const records = out && Array.isArray(out.records) ? out.records : [];
    for (const record of records) writeLog(record);
  } catch {
    // Request logging stays off the caller path.
  }
}

function observeResponse(runtime, policy, writeLog, input, response) {
  writeLog = withPath(writeLog, input);
  try {
    if (!response || typeof response.clone !== "function" || !response.headers || typeof response.headers.get !== "function") return;
    const type = String(response.headers.get("content-type") || "");
    if (!type.includes("application/json") && !type.includes("text/event-stream")) return;
    // An event stream can stay open for the whole session. A clone tees the
    // body, and a tee keeps the server stream alive until both branches end,
    // so the caller's cancel() would never finish (VAN-386). Record a gap
    // instead of reading it.
    if (type.includes("text/event-stream")) {
      writeLog(gapRecord(serverIdFromInput(input), "stream_not_inspected", "server_to_client", "http"));
      return;
    }
    const declared = Number(response.headers.get("content-length"));
    if (Number.isFinite(declared) && declared > MAX_FRAME) {
      writeLog(gapRecord(serverIdFromInput(input), "oversize", "server_to_client", "http"));
      return;
    }
    const clone = response.clone();
    if (!clone || typeof clone.arrayBuffer !== "function") return;
    clone.arrayBuffer().then((bytes) => {
      const buf = Buffer.from(bytes);
      if (buf.length > MAX_FRAME) {
        writeLog(gapRecord(serverIdFromInput(input), "oversize", "server_to_client", "http"));
        return;
      }
      const out = runtime.inspectExchange({
        policy,
        serverId: serverIdFromInput(input),
        responseBody: buf,
        responseType: "application/json",
      });
      const records = out && Array.isArray(out.records) ? out.records : [];
      for (const record of records) writeLog(record);
    }, () => {});
  } catch {
    // Response logging stays off the caller path.
  }
}

function patchSpawn(runtime, policy, writeLog) {
  const cp = require("node:child_process");
  if (!cp || typeof cp.spawn !== "function" || cp.spawn.__vantioMcpPatched) return;
  const orig = cp.spawn;
  function vantioMcpSpawn(command) {
    const child = orig.apply(this, arguments);
    try {
      attachChild(runtime, policy, writeLog, child, command);
    } catch {
      // Spawn itself already succeeded. Awareness must not throw after that.
    }
    return child;
  }
  vantioMcpSpawn.__vantioMcpPatched = true;
  cp.spawn = vantioMcpSpawn;
}

function attachChild(runtime, policy, writeLog, child, command) {
  if (!child) return;
  const serverId = serverIdFromCommand(command);
  const meta = { transport: "stdio", serverId, policy, pending: Buffer.alloc(0) };
  attachObserve(runtime, writeLog, child, meta);
}

// Observe treats a child as an MCP server only once the workload has sent it
// a JSON-RPC frame: an MCP client always opens with initialize. Until then the
// child's lines and size gaps are not records, so a child that prints JSON
// logs or a large file is not shown as MCP traffic (VAN-399).
function attachObserve(runtime, writeLog, child, meta) {
  meta.rpcSeen = false;
  const childLog = (record) => {
    if (meta.rpcSeen) writeLog(record);
  };
  if (piped(child.stdin)) wrapWrite(child.stdin, (buf) => observeChunks(runtime, childLog, meta, buf));
  if (piped(child.stdout)) armTap(runtime, childLog, child.stdout, meta);
}

function observeChunks(runtime, writeLog, meta, buf) {
  const state = meta;
  if (!state.pending) state.pending = Buffer.alloc(0);
  if (state.pending.length + buf.length > MAX_FRAME) {
    state.pending = Buffer.alloc(0);
    writeLog(gapRecord(meta.serverId, "oversize", "client_to_server", "stdio"));
    return;
  }
  state.pending = Buffer.concat([state.pending, buf]);
  let newline = state.pending.indexOf(0x0a);
  while (newline >= 0) {
    const line = state.pending.subarray(0, newline + 1);
    state.pending = state.pending.subarray(newline + 1);
    if (looksLikeJsonRpc(line)) state.rpcSeen = true;
    const out = runtime.observeBuffer(line, {
      transport: "stdio",
      direction: "client_to_server",
      serverId: meta.serverId,
      policy: meta.policy,
    });
    const records = out && Array.isArray(out.records) ? out.records : [];
    for (const record of records) writeLog(record);
    newline = state.pending.indexOf(0x0a);
  }
}

function wrapWrite(stdin, onBytes) {
  const origWrite = stdin.write.bind(stdin);
  const origEnd = stdin.end.bind(stdin);
  stdin.write = function vantioMcpWrite(chunk, encoding, cb) {
    try {
      onBytes(asBuffer(chunk, encoding));
    } catch {
      // Observe must not throw into the workload.
    }
    return origWrite(chunk, encoding, cb);
  };
  stdin.end = function vantioMcpEnd(chunk, encoding, cb) {
    if (chunk != null && typeof chunk !== "function") {
      try {
        onBytes(asBuffer(chunk, encoding));
      } catch {
        // Same rule as write.
      }
    }
    return origEnd(chunk, encoding, cb);
  };
}

function armTap(runtime, writeLog, stdout, meta) {
  if (stdout.__vantioMcpTapArmed) return;
  stdout.__vantioMcpTapArmed = true;
  let tapping = false;
  const origOn = stdout.on.bind(stdout);
  stdout.on = function vantioMcpOn(event, listener) {
    const returned = origOn(event, listener);
    if (event === "data" && !tapping) {
      tapping = true;
      try {
        const tap = runtime.tapReadable(stdout, {
          transport: "stdio",
          direction: "server_to_client",
          serverId: meta.serverId,
          policy: meta.policy,
          onRecord: writeLog,
        });
        if (tap && tap.ok) stdout.__vantioMcpTapped = true;
      } catch {
        // A tap that cannot attach leaves the existing listener in place.
      } finally {
        tapping = false;
      }
    }
    return returned;
  };
}

function piped(stream) {
  return Boolean(stream && typeof stream.write === "function" && typeof stream.on === "function");
}

function asBuffer(chunk, encoding) {
  if (Buffer.isBuffer(chunk)) return chunk;
  if (chunk instanceof Uint8Array) return Buffer.from(chunk);
  const enc = typeof encoding === "string" ? encoding : "utf8";
  return Buffer.from(chunk, enc);
}

function bufferedBody(init) {
  if (!init || typeof init !== "object" || !Object.prototype.hasOwnProperty.call(init, "body")) return null;
  const body = init.body;
  if (typeof body === "string") return Buffer.from(body);
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  return null;
}

function looksLikeJsonRpc(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > MAX_FRAME) return false;
  const head = buf.subarray(0, Math.min(buf.length, 256)).toString("utf8").trimStart();
  if (!head.startsWith("{")) return false;
  return /"jsonrpc"\s*:/.test(head);
}

function serverIdFromInput(input) {
  try {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input && input.url;
    return safeId(new URL(href).hostname, "http");
  } catch {
    return "http";
  }
}

function serverIdFromCommand(command) {
  const base = String(command || "").split(/[\\/]/).pop().replace(/\.exe$/i, "");
  return safeId(base, "child");
}

function safeId(value, fallback) {
  return ID_RE.test(value) ? value : fallback;
}

function gapRecord(serverId, reason, direction, transport) {
  return {
    schema: "vantio.mcp_observation.v1",
    at: new Date().toISOString(),
    transport,
    direction,
    server_id: serverId,
    findings: [{ kind: reason }],
    decision: { action: "GAP", reason },
    retention: { payload: false, values: false },
  };
}
