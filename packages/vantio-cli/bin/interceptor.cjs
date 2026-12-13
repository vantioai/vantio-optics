// [ ∅ VANTIO ] Open Core Interceptor — Observe Plane
// Injected at runtime by `vantio run node agent.js` via Node --require.
// Patches globalThis.fetch, undici.fetch, undici.request, Client/Pool/Agent
// request() and dispatch(), undici.stream/pipeline/connect/upgrade, Node
// http/https.request|get and ClientRequest, Node http2.connect / session.request,
// Node net.Socket.connect / tls.connect, globalThis.WebSocket / undici.WebSocket
// (host and outbound frame size; payloads are not parsed), undici.upgrade /
// CONNECT tunnel writes, and Node child_process spawn/exec of curl, wget,
// httpie, and aria2c (including env/timeout/nice prefixes, curl -K url=,
// curl -F stat size, wget -i URL lists, and stdin size when stdin is a file.
// File contents and stdin pipes are not read. Optics does not rewrite argv.)
// to in-scope hosts. Browsers stay outside this wrap.
//
// Supported outbound calls are recorded locally: destination, process, size,
// timing, and status. Optics does not block, delay, rewrite, or wait on policy.
// Phantom Engine is in development (Roadmap). A VANTIO_API_KEY does not fetch
// policy and is not sent for enforcement.

"use strict";

const { randomUUID } = require("node:crypto");
const { mkdirSync, writeFileSync, statSync, fstatSync, readFileSync, openSync, readSync, closeSync } = require("node:fs");
const { homedir, hostname } = require("node:os");
const { join, basename } = require("node:path");
const { AsyncLocalStorage } = require("node:async_hooks");
const {
  LLM_HOSTS: BASE_LLM_HOSTS,
  hostListed,
  catalogInScope,
  guessProvider,
} = require("./llm-hosts.cjs");
const {
  CLI_SCHEMA,
  SCHEMA_STATUS,
  applicationStatusFromHttp,
  countedCalls,
  humanStatus,
  rollupCalls,
  useColor,
} = require("./optics-cx.cjs");
const {
  formatLiveAlert,
  noteLiveCall,
  flushLiveAtExit,
  liveJournalStats,
  programLabelFromArgv,
  runRecordHeartbeatMs,
  runRecordIntervalMs,
  runRecordMaxCalls,
  writeRunFileAtomic,
  childPartFile,
} = require("./optics-features.cjs");
const { NODE_HOOKS } = require("./optics-origin.cjs");

// VAN-588: NO_COLOR (any non-empty value) or a stdout or stderr that is not a
// terminal turns colour off.
const USE_COLOR = useColor(process.stderr, process.env, process.stdout);
const c = {
  reset:  USE_COLOR ? "\x1b[0m"  : "",
  dim:    USE_COLOR ? "\x1b[2m"  : "",
  bold:   USE_COLOR ? "\x1b[1m"  : "",
  yellow: USE_COLOR ? "\x1b[33m" : "",
  cyan:   USE_COLOR ? "\x1b[36m" : "",
};

const { parseIngestUrl } = require("./ingest-url.cjs");
const { maskPath, maskText, maskHost } = require("./optics-mask.cjs");
const _parsedIngest = parseIngestUrl(process.env.VANTIO_INGEST_URL);
const INGEST_URL = _parsedIngest.ok ? _parsedIngest.href : (process.env.VANTIO_INGEST_URL || "https://vantio.ai");
// Keep the path. Do not reduce the URL to its origin.
function isPublicCloudHost(raw) {
  try {
    const host = new URL(raw).hostname.toLowerCase();
    return host === "vantio.ai" || host === "www.vantio.ai";
  } catch {
    return true;
  }
}
const PUBLIC_CLOUD_HOST = isPublicCloudHost(INGEST_URL);
// VAN-641: this line states only the check it performs: the variable is set.
if (process.env.VANTIO_API_KEY) {
  process.stderr.write("[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment.\n");
}
// Stable for the life of this process (set by `vantio run` into child env).
const RUN_TRACE_ID = process.env.VANTIO_TRACE_ID || randomUUID();
// Explicit phantom-box soak only — do NOT infer from localhost (breaks unit tests
// that spin up ephemeral mock control planes on 127.0.0.1).
const SOAK_LOCAL = process.env.VANTIO_SOAK_LOCAL === "1";
// Local control plane (Phantom-Box / dogfood) — never upsell Optics-only.
const LOCAL_GATE = SOAK_LOCAL || /:5001\/?$/.test(String(INGEST_URL || ""));

// ── Lane 1 anonymous telemetry (optional, fire-and-forget) ───────────────────
// Loaded defensively so a missing/broken telemetry module can never break the
// interceptor or the agent it is supervising.
let sendTelemetry = () => {};
let telemetryDisabled = () => false;
try {
  ({ sendTelemetry, telemetryDisabled } = require("./telemetry.cjs"));
} catch {
  // Telemetry module unavailable — observability/enforcement continue unaffected.
}

let CLI_VERSION = "unknown";
try {
  CLI_VERSION = require("../package.json").version || "unknown";
} catch {
  // package.json not resolvable — report an unknown version rather than crash.
}

const LLM_HOSTS = new Set(BASE_LLM_HOSTS);
// Local / extra LLM hosts via env only — never hardcode 127.0.0.1 as a
// blanket catalog entry (would make every localhost call look like LLM traffic).
// Ollama on localhost:11434 is matched by catalogInScope, not this set.
for (const h of String(process.env.VANTIO_EXTRA_LLM_HOSTS || "").split(",")) {
  const t = h.trim();
  if (t) LLM_HOSTS.add(t);
}

/** Safe URL metadata — path only, never query string (may contain keys). Secret-looking segments are masked (VAN-592). */
function extractRequestMeta(input, init) {
  let href = "";
  let method = (init && init.method) || "GET";
  try {
    if (typeof input === "string") href = input;
    else if (input instanceof URL) href = input.href;
    else if (typeof Request !== "undefined" && input instanceof Request) {
      href = input.url;
      method = init?.method || input.method || method;
    } else if (input && input.url) href = input.url;
  } catch {
    href = "";
  }
  let path = "/";
  let scheme = "https";
  try {
    const u = new URL(href);
    path = maskPath(u.pathname || "/");
    scheme = u.protocol.replace(":", "") || "https";
  } catch {
    /* keep defaults */
  }
  let request_bytes = null;
  try {
    const body = init && init.body;
    if (typeof body === "string") request_bytes = Buffer.byteLength(body);
    else if (Buffer.isBuffer(body)) request_bytes = body.length;
    else if (body instanceof Uint8Array) request_bytes = body.byteLength;
  } catch {
    request_bytes = null;
  }
  return {
    method: String(method || "GET").toUpperCase(),
    path,
    scheme,
    request_bytes,
  };
}

function responseMeta(response) {
  if (!response) {
    return { status: null, ok: null, content_type: null, bytes: null };
  }
  const cl = response.headers?.get?.("content-length");
  const bytes = cl != null && cl !== "" ? parseInt(cl, 10) || 0 : null;
  const ctRaw = response.headers?.get?.("content-type") || "";
  const content_type = ctRaw.split(";")[0].trim() || null;
  return {
    status: typeof response.status === "number" ? response.status : null,
    ok: typeof response.ok === "boolean" ? response.ok : null,
    content_type,
    bytes,
  };
}

// Host lists stay empty. Optics does not load a cloud policy.
const DEFAULT_POLICY = {
  allowed_hosts: [],
};

let policy = { ...DEFAULT_POLICY };

// Cost is unknown (VAN-583). Optics records no token counts, so it shows no
// cost figure. A byte-based guess is not a cost.
const _calls = [];
// Socket addresses this process connected to for in-scope hosts, as
// "address|port" per host. `vantio run` reads sockets from /proc and sees only
// the IP. With these it can tell the socket of a call that is already
// recorded here by name (VAN-407).
const _remoteAddresses = new Map();
const REMOTE_ADDRESSES_PER_HOST = 64;
const REMOTE_ADDRESS_HOSTS = 256;

function noteRemoteAddress(hostname, address, port) {
  const host = String(hostname || "").toLowerCase().replace(/\.$/, "");
  if (!host || typeof address !== "string" || !address || !Number.isInteger(port)) return;
  let seen = _remoteAddresses.get(host);
  if (!seen) {
    if (_remoteAddresses.size >= REMOTE_ADDRESS_HOSTS) return;
    seen = new Set();
    _remoteAddresses.set(host, seen);
  }
  if (seen.size < REMOTE_ADDRESSES_PER_HOST) seen.add(`${address.split("%")[0]}|${port}`);
}

function remoteAddressesFor(hostname) {
  const seen = _remoteAddresses.get(String(hostname || "").toLowerCase().replace(/\.$/, ""));
  if (!seen || seen.size === 0) return null;
  return [...seen].sort().map((item) => {
    const cut = item.lastIndexOf("|");
    return { address: item.slice(0, cut), port: Number(item.slice(cut + 1)) };
  });
}
const _pushCall = _calls.push.bind(_calls);
// VAN-590: _calls and the run record hold at most RUN_MAX_CALLS calls. A call
// past the limit is not kept. It is counted here, with its host, provider,
// bytes and error as known when it was recorded, so the totals stay right.
const RUN_MAX_CALLS = runRecordMaxCalls();
const _overflow = { calls: 0, noHost: 0, bytes: 0, errors: 0, byHost: new Map(), byProvider: new Map(), providers: new Set() };
// Bumped on every change to a recorded call. The periodic write is skipped
// when it has not moved since the last write.
let _runGeneration = 0;

function noteOverflowCall(call) {
  _overflow.calls += 1;
  const host = call && typeof call === "object" ? call.hostname : null;
  if (!host) {
    _overflow.noHost += 1;
    return;
  }
  const bytes = Number.isFinite(call.bytes) ? call.bytes : 0;
  const failed = Boolean(call.error) || call.ok === false;
  const provider = call.provider || "unknown";
  _overflow.bytes += bytes;
  if (failed) _overflow.errors += 1;
  if (call.provider) _overflow.providers.add(call.provider);
  const h = _overflow.byHost.get(host) || { calls: 0, bytes: 0, errors: 0 };
  h.calls += 1;
  h.bytes += bytes;
  if (failed) h.errors += 1;
  _overflow.byHost.set(host, h);
  const p = _overflow.byProvider.get(provider) || { calls: 0, bytes: 0 };
  p.calls += 1;
  p.bytes += bytes;
  _overflow.byProvider.set(provider, p);
}
const LIVE_NOTED = Symbol.for("vantio.liveNoted");

function liveRecordFailed(err) {
  const detail = err && err.message ? String(err.message).split("\n")[0] : "failed";
  log(`[ ∅ VANTIO ] could not record the live destination: ${detail}`);
}

// A first sighting that meets a busy seen lock is finished later, off the
// caller's path (VAN-584). Its alert is printed then.
function announceLater(event, err) {
  if (err) liveRecordFailed(err);
  else if (event && event.flag === "new_destination") log(formatLiveAlert(event));
}

function announceLiveDestination(call) {
  try {
    const event = noteLiveCall(call, {
      program: programLabelFromArgv(process.argv),
      trace_id: RUN_TRACE_ID,
      pid: process.pid,
      system_hostname: hostname(),
      origin: "real",
    }, announceLater);
    if (event && event.flag === "new_destination") log(formatLiveAlert(event));
    return Boolean(event);
  } catch (err) {
    liveRecordFailed(err);
    return false;
  }
}

function markLiveNoted(record, noted) {
  if (noted && record && typeof record === "object") record[LIVE_NOTED] = true;
  return record;
}

// Fill in a recorded node:http/https/http2 call once its response arrives.
// The run log is written at exit, so updating the record in place is enough.
// Only the status line and headers are read. The body is never touched.
function recordHttpResponse(record, statusCode, headers, startedMs) {
  _runGeneration += 1;
  const status = Number(statusCode);
  if (Number.isInteger(status)) {
    record.status = status;
    record.ok = status >= 200 && status < 400;
  }
  const ct = headers && headers["content-type"];
  if (typeof ct === "string" && ct) record.content_type = ct.split(";")[0].trim();
  const cl = parseInt(headers && headers["content-length"], 10);
  if (Number.isFinite(cl) && cl >= 0) record.bytes = cl;
  record.duration_ms = Math.max(0, Date.now() - startedMs);
}

function recordHttpError(record, err, startedMs) {
  if (record.status != null) return;
  _runGeneration += 1;
  record.ok = false;
  record.error = (err && err.code) || "request_error";
  record.error_class = (err && err.name) || "Error";
  record.duration_ms = Math.max(0, Date.now() - startedMs);
}

_calls.push = function vantioRecordCall(...items) {
  for (const item of items) {
    // A host never keeps user:password@ (VAN-592).
    if (item && typeof item === "object" && typeof item.hostname === "string") item.hostname = maskHost(item.hostname);
    if (_calls.length < RUN_MAX_CALLS) _pushCall(item);
    else noteOverflowCall(item);
  }
  _runGeneration += 1;
  const result = _calls.length;
  try {
    const last = items.length ? items[items.length - 1] : null;
    const host = last && typeof last === "object" ? last.hostname : undefined;
    sendRunTelemetryOnce(host);
  } catch {
    // Telemetry must never affect the agent.
  }
  const last = items.length ? items[items.length - 1] : null;
  if (last && typeof last === "object" && !last[LIVE_NOTED]) announceLiveDestination(last);
  try { noteChildCall(); } catch { /* a child part must never affect the agent */ }
  try {
    const host = last && typeof last === "object" ? last.hostname : undefined;
    if (host && !_runHostsSeen.has(host)) {
      _runHostsSeen.add(host);
      noteRunRecordChange();
    }
  } catch {
    // The running record must never affect the agent.
  }
  return result;
};
const _runHostsSeen = new Set();
const _startMs = Date.now();

if (typeof globalThis.fetch !== "function") {
  return; // Node < 18 — nothing to patch
}

const _originalFetch = globalThis.fetch;

// Fetch and undici.request wrap above dispatcher.dispatch. Increment while those
// wrappers run so the dispatch wrap does not Gate the same call twice.
let undiciWrapDepth = 0;
// HTTP/undici/http2 orig calls mark this store so Socket.connect does not
// ingest a second Gate event for the same request.
const vantioHttpAls = new AsyncLocalStorage();
function launchHttpHandled(fn) {
  return vantioHttpAls.run(true, fn);
}
function httpWrapOwnsConnect() {
  return vantioHttpAls.getStore() === true;
}
function launchUndiciBackend(fn) {
  return launchHttpHandled(() => {
    undiciWrapDepth++;
    let result;
    try {
      result = fn();
    } catch (err) {
      undiciWrapDepth--;
      throw err;
    }
    if (result && typeof result.then === "function") {
      return Promise.resolve(result).finally(() => {
        undiciWrapDepth--;
      });
    }
    undiciWrapDepth--;
    return result;
  });
}

function log(line) {
  process.stderr.write(line + "\n");
}

// Free Optics only. Paid control-plane lines stay on their own path.
function logFreeObservation(info) {
  const httpStatus = info.httpStatus == null ? null : info.httpStatus;
  const applicationStatus = applicationStatusFromHttp(httpStatus);
  const opticsStatus = "SUCCESS";
  if (process.env.VANTIO_JSON === "1") {
    // VAN-588: the `vantio.optics.cli.v1` shape, one line per event on stderr.
    log(JSON.stringify({
      schema: CLI_SCHEMA,
      schema_status: SCHEMA_STATUS,
      event: "observation",
      optics_status: opticsStatus,
      application_status: applicationStatus,
      http_status: httpStatus,
      host: info.host || null,
      provider: info.provider || null,
      method: info.method || null,
      path: info.path || null,
      detail: info.detail || null,
      duration_ms: info.duration_ms ?? null,
      bytes: info.bytes ?? null,
    }));
    return;
  }
  const lines = [
    "",
    `${c.dim}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus(opticsStatus)}`,
    `  Application outcome: ${humanStatus(applicationStatus)}`,
    `  http_status: ${httpStatus == null ? "none" : httpStatus}`,
  ];
  if (info.host) lines.push(`  host:     ${c.cyan}${info.host}${c.reset}`);
  if (info.provider) lines.push(`  provider: ${info.provider}`);
  if (info.method) lines.push(`  method:   ${info.method}${info.path ? " " + info.path : ""}`);
  if (info.detail) lines.push(`  detail:   ${info.detail}`);
  if (info.duration_ms != null) lines.push(`  duration: ${info.duration_ms}ms`);
  if (info.bytes != null) lines.push(`  bytes:    ${typeof info.bytes === "number" ? info.bytes.toLocaleString() : info.bytes}`);
  lines.push(`  pid:      ${process.pid}`);
  lines.push(`  ${c.dim}Observed locally. Prompts and completions are never stored.${c.reset}`);
  lines.push(`  ${c.dim}Next: vantio tail${c.reset}`);
  log(lines.join("\n"));
}

function report() {
  // Optics records locally. It does not post enforcement events.
}

// A host is in scope when it is a known LLM host. Hosts outside this set pass
// through untouched. Optics does not block, redact, or meter unrelated traffic.
function inScope(hostname, port) {
  return (
    catalogInScope(hostname, port, LLM_HOSTS) ||
    hostListed(hostname, policy.allowed_hosts)
  );
}

// Anonymous opt-in telemetry, once per process, after the first recorded call.
// Disabled unless VANTIO_TELEMETRY=1. VANTIO_TELEMETRY_DISABLED=1 and
// DO_NOT_TRACK=1 override that opt-in.
// VAN-459: a call with no known host is not counted here either, as in the
// run summary: the ping waits for the first call with a host, and its
// callCount leaves no-host calls out.
let _runTelemetrySent = false;
function sendRunTelemetryOnce(hostname) {
  if (_runTelemetrySent || !hostname) return;
  _runTelemetrySent = true;
  try {
    sendTelemetry({
      event: "run",
      hosts: [hostname],
      callCount: countedCalls(_calls).length,
      cliVersion: CLI_VERSION,
    });
  } catch {
    // Telemetry must never affect the agent.
  }
}

function destFromHref(href) {
  const u = new URL(href);
  const port = u.port || (u.protocol === "https:" ? "443" : "80");
  return { hostname: u.hostname, port };
}

async function wrapFetch(backend, input, init) {
  let hostname;
  let port;
  try {
    const url = typeof input === "string" ? input
      : input instanceof URL ? input.href
      : (typeof Request !== "undefined" && input instanceof Request) ? input.url
      : input.url;
    const dest = destFromHref(url);
    hostname = dest.hostname;
    port = dest.port;
  } catch {
    return launchUndiciBackend(() => backend.call(globalThis, input, init));
  }

  // Out of scope (not a known LLM host and not named in policy) — pass straight
  // through, untouched. Optics does not block, redact, or meter unrelated traffic.
  if (!inScope(hostname, port)) {
    return launchUndiciBackend(() => backend.call(globalThis, input, init));
  }

  const reqMeta = extractRequestMeta(input, init);
  const provider = guessProvider(hostname, port);
  const t0 = Date.now();
  const liveNoted = announceLiveDestination({
    hostname,
    method: reqMeta.method,
    path: reqMeta.path,
    ts: new Date().toISOString(),
    mediation: "node_fetch",
  });
  let response;
  try {
    response = await launchUndiciBackend(() => backend.call(globalThis, input, init));
  } catch (err) {
    const ts = new Date().toISOString();
    const duration_ms = Date.now() - t0;
    _calls.push(markLiveNoted({
      hostname,
      provider,
      method: reqMeta.method,
      path: reqMeta.path,
      scheme: reqMeta.scheme,
      request_bytes: reqMeta.request_bytes,
      bytes: null,
      status: null,
      ok: false,
      content_type: null,
      duration_ms,
      ts,
      action: "OBSERVED",
      error_class: err && err.name ? String(err.name) : "Error",
      error: "network_error",
    }, liveNoted));
    logFreeObservation({
      httpStatus: null,
      host: hostname,
      provider,
      method: reqMeta.method,
      path: reqMeta.path,
      detail: err && err.name ? err.name : "Error",
      duration_ms,
      bytes: null,
    });
    throw err;
  }
  const resp = responseMeta(response);
  const duration_ms = Date.now() - t0;
  const ts = new Date().toISOString();
  _calls.push(markLiveNoted({
    hostname,
    provider,
    method: reqMeta.method,
    path: reqMeta.path,
    scheme: reqMeta.scheme,
    request_bytes: reqMeta.request_bytes,
    bytes: resp.bytes,
    status: resp.status,
    ok: resp.ok,
    content_type: resp.content_type,
    duration_ms,
    ts,
    action: "OBSERVED",
  }, liveNoted));
  logFreeObservation({
    httpStatus: resp.status,
    host: hostname,
    provider,
    method: reqMeta.method,
    path: reqMeta.path,
    duration_ms,
    bytes: resp.bytes != null ? resp.bytes : null,
  });
  return response;
}

globalThis.fetch = function vantioFetch(input, init) {
  return wrapFetch(_originalFetch, input, init);
};

// undici.fetch, undici.request, Dispatcher.prototype.request, and
// DispatcherBase.dispatch (covers stream / pipeline / connect / upgrade / raw Client.dispatch).
// Fetch and .request wrap above dispatch; undiciWrapDepth skips a second Gate.
(function patchUndici() {
  function headerGet(headers, name) {
    if (!headers) return null;
    const want = String(name).toLowerCase();
    try {
      if (typeof headers.get === "function") {
        return headers.get(name) || headers.get(want) || null;
      }
      if (Array.isArray(headers)) {
        for (let i = 0; i < headers.length - 1; i += 2) {
          if (String(headers[i]).toLowerCase() === want) return headers[i + 1];
        }
        return null;
      }
      for (const k of Object.keys(headers)) {
        if (k.toLowerCase() === want) {
          const v = headers[k];
          return Array.isArray(v) ? v[0] : v;
        }
      }
    } catch {
      return null;
    }
    return null;
  }

  function isControlPlaneHref(href) {
    try {
      const ingest = new URL(INGEST_URL);
      const u = new URL(href);
      const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
      const reqPort = u.port || (u.protocol === "https:" ? "443" : "80");
      return u.hostname.toLowerCase() === ingest.hostname.toLowerCase()
        && reqPort === ingestPort
        && u.pathname.startsWith("/api/v1/");
    } catch {
      return false;
    }
  }

  function hrefFromDispatcher(dispatcher, opts) {
    opts = opts || {};
    try {
      if (opts.origin) {
        const path = opts.path || "/";
        return new URL(String(path).startsWith("http") ? path : path, String(opts.origin)).href;
      }
    } catch { /* fall through */ }
    try {
      for (const sym of Object.getOwnPropertySymbols(dispatcher || {})) {
        const v = dispatcher[sym];
        if (v && typeof v === "object" && typeof v.hostname === "string" && (v.origin || v.href)) {
          const origin = v.origin || new URL(v.href).origin;
          return new URL(opts.path || "/", origin).href;
        }
      }
    } catch { /* ignore */ }
    return null;
  }

  function hrefFromTopLevel(url, opts) {
    try {
      if (typeof url === "string") return url;
      if (typeof URL !== "undefined" && url instanceof URL) return url.href;
      if (url && typeof url === "object" && url.href) return String(url.href);
      if (url && typeof url === "object" && url.origin) {
        return new URL((opts && opts.path) || "/", String(url.origin)).href;
      }
    } catch { /* ignore */ }
    return null;
  }

  async function wrapUndiciHttp(href, opts, launch) {
    let hostname;
    let port;
    try {
      const dest = destFromHref(href);
      hostname = dest.hostname;
      port = dest.port;
    } catch {
      return launchUndiciBackend(() => launch(opts));
    }

    if (isControlPlaneHref(href) || !inScope(hostname, port)) {
      return launchUndiciBackend(() => launch(opts));
    }

    const method = (opts && opts.method) || (opts && opts.body ? "PUT" : "GET");
    const init = { method, headers: opts && opts.headers, body: opts && opts.body };

    const reqMeta = extractRequestMeta(href, init);
    const provider = guessProvider(hostname, port);
    const t0 = Date.now();
    const liveNoted = announceLiveDestination({
      hostname,
      method: reqMeta.method,
      path: reqMeta.path,
      ts: new Date().toISOString(),
      mediation: "undici_request",
    });
    let result;
    try {
      result = await launchUndiciBackend(() => launch(opts));
    } catch (err) {
      const duration_ms = Date.now() - t0;
      _calls.push(markLiveNoted({
        hostname, provider, method: reqMeta.method, path: reqMeta.path, scheme: reqMeta.scheme,
        request_bytes: reqMeta.request_bytes, bytes: null, status: null, ok: false,
        content_type: null, duration_ms, ts: new Date().toISOString(), action: "OBSERVED",
        error_class: err && err.name ? String(err.name) : "Error", error: "network_error",
        mediation: "undici_request",
      }, liveNoted));
      throw err;
    }
    const duration_ms = Date.now() - t0;
    const cl = headerGet(result && result.headers, "content-length");
    _calls.push(markLiveNoted({
      hostname, provider, method: reqMeta.method, path: reqMeta.path, scheme: reqMeta.scheme,
      request_bytes: reqMeta.request_bytes,
      bytes: cl != null && cl !== "" ? (parseInt(cl, 10) || 0) : 0,
      status: result && result.statusCode,
      ok: result && result.statusCode >= 200 && result.statusCode < 400,
      content_type: headerGet(result && result.headers, "content-type"),
      duration_ms, ts: new Date().toISOString(), action: "OBSERVED",
      mediation: "undici_request",
    }, liveNoted));
    return result;
  }

  function isUpgradeOrConnect(opts) {
    if (!opts) return false;
    const method = String(opts.method || "").toUpperCase();
    return method === "CONNECT" || Boolean(opts.upgrade);
  }

  function chunkByteLength(chunk, encoding) {
    if (chunk == null) return 0;
    if (Buffer.isBuffer(chunk)) return chunk.length;
    if (typeof Uint8Array !== "undefined" && chunk instanceof Uint8Array) return chunk.byteLength;
    if (typeof chunk === "string") {
      return Buffer.byteLength(chunk, typeof encoding === "string" ? encoding : "utf8");
    }
    try {
      return Buffer.byteLength(String(chunk));
    } catch {
      return 0;
    }
  }

  function parseSocketWriteArgs(chunk, encoding, cb) {
    if (typeof chunk === "function") return { chunk: undefined, encoding: undefined, cb: chunk };
    if (typeof encoding === "function") return { chunk, encoding: undefined, cb: encoding };
    return { chunk, encoding, cb };
  }

  // After undici.upgrade / CONNECT, Gate already decided the host. Frame
  // payloads are not parsed (Optics never reads the conversation). Outbound
  // bytes are observed. Optics does not stop the write.
  function wrapTunnelSocket(socket, hostname) {
    if (!socket || typeof socket.write !== "function" || socket.__vantioWsPatched) return;
    socket.__vantioWsPatched = true;
    const origWrite = socket.write.bind(socket);
    const origEnd = typeof socket.end === "function" ? socket.end.bind(socket) : null;
    let written = 0;
    let frameReported = false;
    const provider = guessProvider(hostname, null);

    function gateBytes(n) {
      if (n <= 0) return;
      written += n;
      if (!frameReported) {
        frameReported = true;
        _calls.push({
          hostname, provider, method: "UPGRADE", path: null, scheme: "ws",
          request_bytes: n, bytes: n, status: null, ok: true,
          content_type: null, duration_ms: 0, ts: new Date().toISOString(),
          action: "OBSERVED", mediation: "undici_ws",
        });
        report({
          target_host: hostname, pid: process.pid, action_taken: "OBSERVED",
          timestamp_ns: Date.now() * 1e6, bytes_severed: 0, bytes_observed: n,
          request_bytes: n, mediation: "undici_ws", plane: "optics_gate",
        });
        log(`${c.cyan}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus("OBSERVED")} — ${hostname} — tunnel frames`);
      }
    }

    socket.write = function vantioTunnelWrite(chunk, encoding, cb) {
      const args = parseSocketWriteArgs(chunk, encoding, cb);
      try {
        gateBytes(chunkByteLength(args.chunk, args.encoding));
      } catch {
        /* fail open */
      }
      return origWrite(chunk, encoding, cb);
    };
    if (origEnd) {
      socket.end = function vantioTunnelEnd(chunk, encoding, cb) {
        const args = parseSocketWriteArgs(chunk, encoding, cb);
        try {
          if (args.chunk != null) gateBytes(chunkByteLength(args.chunk, args.encoding));
        } catch {
          /* fail open */
        }
        return origEnd(chunk, encoding, cb);
      };
    }
  }

  function attachTunnelHandler(handler, hostname) {
    if (!handler || handler.__vantioTunnelWrapped) return handler;
    handler.__vantioTunnelWrapped = true;
    if (typeof handler.onUpgrade === "function") {
      const orig = handler.onUpgrade.bind(handler);
      handler.onUpgrade = function vantioOnUpgrade(statusCode, headers, socket) {
        try { wrapTunnelSocket(socket, hostname); } catch { /* fail open */ }
        return orig(statusCode, headers, socket);
      };
    }
    return handler;
  }

  function launchDispatch(dispatcher, orig, opts, handler, hostname) {
    if (isUpgradeOrConnect(opts)) {
      handler = attachTunnelHandler(handler, hostname);
    }
    return launchUndiciBackend(() => orig.call(dispatcher, opts, handler));
  }

  function applyDispatchGate(dispatcher, orig, opts, handler) {
    const href = hrefFromDispatcher(dispatcher, opts);
    if (!href) return orig.call(dispatcher, opts, handler);
    let hostname;
    let port;
    try {
      const dest = destFromHref(href);
      hostname = dest.hostname;
      port = dest.port;
    } catch {
      return orig.call(dispatcher, opts, handler);
    }
    if (isControlPlaneHref(href) || !inScope(hostname, port)) {
      return launchUndiciBackend(() => orig.call(dispatcher, opts, handler));
    }

    const method = (opts && opts.method) || (opts && opts.body ? "PUT" : "GET");
    const init = { method, headers: opts && opts.headers, body: opts && opts.body };
    const reqMeta = extractRequestMeta(href, init);
    const provider = guessProvider(hostname, port);
    const baseCall = {
      hostname, provider, method: reqMeta.method, path: reqMeta.path, scheme: reqMeta.scheme,
      request_bytes: reqMeta.request_bytes, bytes: 0, status: null, ok: true,
      content_type: null, duration_ms: 0, ts: new Date().toISOString(),
      mediation: "undici_dispatch",
    };

    const record = Object.assign({}, baseCall, { action: "OBSERVED" });
    const startedMs = Date.now();
    _calls.push(record);
    report({
      target_host: hostname, pid: process.pid, action_taken: "OBSERVED",
      timestamp_ns: Date.now() * 1e6, bytes_severed: 0, mediation: "undici_dispatch",
    });
    return launchDispatch(dispatcher, orig, opts, observeDispatchHandler(handler, record, startedMs), hostname);
  }

  // pool.stream / pipeline / connect / raw dispatch never reach a Response,
  // so the status comes from the handler's own callbacks (VAN-387). The
  // handler is changed in place, the same way attachTunnelHandler does.
  function observeDispatchHandler(handler, record, startedMs) {
    if (!handler || typeof handler !== "object" || handler.__vantioStatusWrapped) return handler;
    try {
      handler.__vantioStatusWrapped = true;
      const wrap = (name, before) => {
        if (typeof handler[name] !== "function") return;
        const orig = handler[name];
        handler[name] = function vantioDispatchCallback(...args) {
          try { before(...args); } catch { /* recording must not change the request */ }
          return orig.apply(this, args);
        };
      };
      wrap("onHeaders", (statusCode, rawHeaders) => {
        const headers = {};
        const ct = headerGet(rawHeaders, "content-type");
        const cl = headerGet(rawHeaders, "content-length");
        if (ct != null) headers["content-type"] = String(ct);
        if (cl != null) headers["content-length"] = String(cl);
        recordHttpResponse(record, statusCode, headers, startedMs);
      });
      wrap("onUpgrade", (statusCode, rawHeaders) => {
        recordHttpResponse(record, statusCode, {}, startedMs);
      });
      wrap("onComplete", () => {
        record.duration_ms = Math.max(0, Date.now() - startedMs);
      });
      wrap("onError", (err) => {
        recordHttpError(record, err, startedMs);
      });
    } catch {
      /* fail open: the request still goes out unchanged */
    }
    return handler;
  }

  function wrapDispatchCall(dispatcher, orig, opts, handler) {
    if (undiciWrapDepth > 0) return orig.call(dispatcher, opts, handler);
    try {
      return applyDispatchGate(dispatcher, orig, opts, handler);
    } catch {
      return orig.call(dispatcher, opts, handler);
    }
  }

  function patchDispatch(mod) {
    if (!mod) return;
    let base = null;
    try {
      if (mod.Client && mod.Client.prototype) {
        const proto = Object.getPrototypeOf(mod.Client.prototype);
        if (proto && typeof proto.dispatch === "function") base = proto;
      }
    } catch { /* fall through */ }
    if (!base && mod.Dispatcher && mod.Dispatcher.prototype && typeof mod.Dispatcher.prototype.dispatch === "function") {
      base = mod.Dispatcher.prototype;
    }
    if (!base || typeof base.dispatch !== "function" || base.dispatch.__vantioDispatchPatched) return;
    const orig = base.dispatch;
    base.dispatch = function vantioDispatcherDispatch(opts, handler) {
      return wrapDispatchCall(this, orig, opts, handler);
    };
    base.dispatch.__vantioDispatchPatched = true;
  }

  function patchDispatcherInstance(dispatcher) {
    if (!dispatcher || typeof dispatcher.dispatch !== "function") return;
    if (dispatcher.dispatch.__vantioDispatchPatched) return;
    const orig = dispatcher.dispatch;
    dispatcher.dispatch = function vantioInstanceDispatch(opts, handler) {
      return wrapDispatchCall(this, orig, opts, handler);
    };
    dispatcher.dispatch.__vantioDispatchPatched = true;
  }

  function patchGlobalDispatcher(mod) {
    try {
      if (mod && typeof mod.getGlobalDispatcher === "function") {
        patchDispatcherInstance(mod.getGlobalDispatcher());
      }
    } catch { /* fail open */ }
    try {
      patchDispatcherInstance(globalThis[Symbol.for("undici.globalDispatcher.1")]);
    } catch { /* fail open */ }
    if (mod && typeof mod.setGlobalDispatcher === "function" && !mod.__vantioSetGlobalPatched) {
      const origSet = mod.setGlobalDispatcher;
      mod.setGlobalDispatcher = function vantioSetGlobalDispatcher(agent) {
        const ret = origSet.apply(this, arguments);
        try { patchDispatcherInstance(agent); } catch { /* fail open */ }
        return ret;
      };
      mod.__vantioSetGlobalPatched = true;
    }
  }

  function patchFetch(mod) {
    if (!mod || typeof mod.fetch !== "function") return;
    if (mod.__vantioFetchPatched) return;
    const orig = mod.fetch;
    if (orig === globalThis.fetch) {
      mod.__vantioFetchPatched = true;
      return;
    }
    const backend = typeof orig.bind === "function" ? orig.bind(mod) : orig;
    mod.fetch = function vantioUndiciFetch(input, init) {
      return wrapFetch(backend, input, init);
    };
    mod.__vantioFetchPatched = true;
  }

  function patchRequest(mod) {
    if (!mod || mod.__vantioRequestPatched) return;

    if (typeof mod.request === "function") {
      const origRequest = mod.request;
      mod.request = function vantioUndiciRequest(url, opts, handler) {
        if (typeof opts === "function") {
          handler = opts;
          opts = null;
        }
        if (handler) return origRequest.call(this, url, opts, handler);
        const href = hrefFromTopLevel(url, opts);
        if (!href) return origRequest.call(this, url, opts);
        return wrapUndiciHttp(href, opts || {}, (o) => origRequest.call(this, url, o));
      };
    }

    const proto = mod.Dispatcher && mod.Dispatcher.prototype;
    if (proto && typeof proto.request === "function" && !proto.__vantioRequestPatched) {
      const origProto = proto.request;
      proto.request = function vantioDispatcherRequest(opts, callback) {
        const href = hrefFromDispatcher(this, opts);
        if (!href) return origProto.call(this, opts, callback);
        if (typeof callback === "function") {
          wrapUndiciHttp(href, opts || {}, (o) => new Promise((resolve, reject) => {
            origProto.call(this, o, (err, data) => (err ? reject(err) : resolve(data)));
          })).then((data) => callback(null, data), (err) => callback(err));
          return;
        }
        return wrapUndiciHttp(href, opts || {}, (o) => origProto.call(this, o));
      };
      proto.__vantioRequestPatched = true;
    }

    mod.__vantioRequestPatched = true;
  }

  function patchMod(mod) {
    if (!mod) return;
    try { patchFetch(mod); } catch { /* fail open */ }
    try { patchRequest(mod); } catch { /* fail open */ }
    try { patchDispatch(mod); } catch { /* fail open */ }
    try { patchGlobalDispatcher(mod); } catch { /* fail open */ }
  }

  try {
    const Module = require("module");
    const origLoad = Module._load;
    Module._load = function vantioLoad(request, parent, isMain) {
      const exported = origLoad.apply(this, arguments);
      if (request === "undici" || request === "node:undici") {
        try {
          patchMod(exported);
        } catch {
          /* fail open */
        }
      }
      return exported;
    };
  } catch {
    /* Module._load unavailable — still try an immediate require below */
  }

  for (const spec of ["node:undici", "undici"]) {
    try {
      patchMod(require(spec));
    } catch {
      /* optional — not installed until the agent requires it */
    }
  }
})();

// ── Run summary ─────────────────────────────────────────────────────────────


// Node http/https — same Optics wrap rules as fetch, last-known policy
// (request() is sync; fail-open until policy loads). Out-of-scope hosts and
// the ingest control plane pass through untouched. Node-spawned curl is
// wrapped separately. Browsers stay residual.
(function patchNodeHttpHttps() {

  function isControlPlaneRequest(args) {
    try {
      const ingest = new URL(INGEST_URL);
      const a0 = args && args[0];
      let u = null;
      if (typeof a0 === "string" || (typeof URL !== "undefined" && a0 instanceof URL)) {
        u = new URL(String(a0));
      } else if (a0 && typeof a0 === "object") {
        const host = a0.hostname || (a0.host ? String(a0.host).split(":")[0] : "");
        if (!host) return false;
        const port = String(a0.port || (a0.protocol === "https:" ? 443 : 80));
        const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
        const path = String(a0.path || a0.pathname || "");
        return host.toLowerCase() === ingest.hostname.toLowerCase()
          && port === String(ingestPort)
          && path.startsWith("/api/v1/");
      }
      if (!u) return false;
      const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
      const reqPort = u.port || (u.protocol === "https:" ? "443" : "80");
      return u.hostname.toLowerCase() === ingest.hostname.toLowerCase()
        && reqPort === ingestPort
        && u.pathname.startsWith("/api/v1/");
    } catch {
      return false;
    }
  }

  function destFromArgs(args) {
    try {
      if (!args || !args.length) return { hostname: null, port: null };
      const a0 = args[0];
      if (typeof a0 === "string" || (typeof URL !== "undefined" && a0 instanceof URL)) {
        try {
          return destFromHref(String(a0));
        } catch { return { hostname: null, port: null }; }
      }
      if (a0 && typeof a0 === "object") {
        let hostname = null;
        if (typeof a0.hostname === "string") hostname = a0.hostname;
        else if (typeof a0.host === "string") hostname = a0.host.split(":")[0];
        else if (typeof a0.href === "string") {
          try { hostname = new URL(a0.href).hostname; } catch { hostname = null; }
        }
        let port = a0.port;
        if ((port == null || port === "") && a0.host && String(a0.host).includes(":")) {
          port = String(a0.host).split(":").pop();
        }
        if (port == null || port === "") {
          port = a0.protocol === "https:" ? 443 : 80;
        }
        return { hostname, port: String(port) };
      }
    } catch { /* ignore */ }
    return { hostname: null, port: null };
  }

  function decideHttp(hostname, port, args) {
    if (!hostname || isControlPlaneRequest(args)) return "pass";
    if (!inScope(hostname, port)) return "pass";
    return "observe";
  }

  function wrapModule(mod, scheme) {
    if (!mod || typeof mod.request !== "function") return;
    if (mod.__vantioPatched) return;
    const origRequest = mod.request.bind(mod);
    const origGet = typeof mod.get === "function" ? mod.get.bind(mod) : null;

    function wrapLaunch(args, launch) {
      const dest = destFromArgs(args);
      const hostname = dest.hostname;
      const port = dest.port;
      const decision = decideHttp(hostname, port, args);
      if (decision === "pass") return launchHttpHandled(launch);

      const provider = guessProvider(hostname, port);
      const ts = new Date().toISOString();
      const baseCall = {
        hostname, provider, method: "REQUEST", path: null, scheme,
        request_bytes: null, bytes: 0, status: null, ok: true,
        content_type: null, duration_ms: 0, ts, optics_plane: "app_http",
      };

      const record = { ...baseCall, action: "OBSERVED" };
      _calls.push(record);
      report({
        target_host: hostname, pid: process.pid,
        action_taken: "OBSERVED",
        timestamp_ns: Date.now() * 1e6, bytes_severed: 0,
        mediation: "node_http", plane: "optics_gate",
      });
      // VAN-641: this line prints before any response exists, so it says
      // Observed. "Successful" here was shown for calls that got HTTP 500.
      log(`${c.cyan}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus("OBSERVED")} — ${hostname} — Node ${scheme}.request`);

      const startedMs = Date.now();
      let req;
      try {
        req = launchHttpHandled(launch);
      } catch (err) {
        // The request was never sent. Record the error, not an OK call (VAN-401).
        try { recordHttpError(record, err, startedMs); } catch { /* ignore */ }
        throw err;
      }
      if (req && typeof req.on === "function") {
        try {
          if (typeof req.method === "string" && req.method) record.method = req.method;
          if (typeof req.path === "string" && req.path) record.path = maskPath(req.path);
        } catch { /* ignore */ }
        req.on("response", (res) => {
          try {
            recordHttpResponse(record, res && res.statusCode, res && res.headers, startedMs);
          } catch { /* ignore */ }
        });
        req.on("error", (err) => {
          try { recordHttpError(record, err, startedMs); } catch { /* ignore */ }
        });
      }
      return req;
    }

    // Fall back to the original only when the wrapper failed before it
    // called it; an error from the original itself goes to the caller once.
    function guardedLaunch(args, orig) {
      let launched = false;
      try {
        return wrapLaunch(args, () => {
          launched = true;
          return orig(...args);
        });
      } catch (err) {
        if (launched) throw err;
        return orig(...args);
      }
    }

    mod.request = function (...args) {
      return guardedLaunch(args, origRequest);
    };
    if (origGet) {
      mod.get = function (...args) {
        return guardedLaunch(args, origGet);
      };
    }
    const OrigCR = mod.ClientRequest;
    if (typeof OrigCR === "function" && !OrigCR.__vantioPatched) {
      function VantioClientRequest(...args) {
        if (httpWrapOwnsConnect()) {
          return new OrigCR(...args);
        }
        return guardedLaunch(args, (...a) => new OrigCR(...a));
      }
      Object.setPrototypeOf(VantioClientRequest, OrigCR);
      VantioClientRequest.prototype = OrigCR.prototype;
      VantioClientRequest.__vantioPatched = true;
      mod.ClientRequest = VantioClientRequest;
    }
    mod.__vantioPatched = true;
  }

  try { wrapModule(require("node:http"), "http"); } catch { try { wrapModule(require("http"), "http"); } catch { /* ignore */ } }
  try { wrapModule(require("node:https"), "https"); } catch { try { wrapModule(require("https"), "https"); } catch { /* ignore */ } }
})();

// globalThis.WebSocket / undici.WebSocket — observe the handshake.
// Outbound frame size only; conversation bytes are not parsed or rewritten.
// HTTP/undici already marked via AsyncLocalStorage so those sockets are not
// ingested twice. Residual: browsers / Chromium / CDP.
(function patchWebSocket() {
  function destFromWsUrl(url) {
    try {
      const u = new URL(String(url));
      const port = u.port || (u.protocol === "wss:" || u.protocol === "https:" ? "443" : "80");
      return { hostname: u.hostname, port: String(port), href: u.href };
    } catch {
      return { hostname: null, port: null, href: null };
    }
  }

  function isControlPlaneWs(url) {
    try {
      const ingest = new URL(INGEST_URL);
      const u = new URL(String(url));
      const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
      const reqPort = u.port || (u.protocol === "wss:" || u.protocol === "https:" ? "443" : "80");
      return u.hostname.toLowerCase() === ingest.hostname.toLowerCase()
        && reqPort === ingestPort
        && u.pathname.startsWith("/api/v1/");
    } catch {
      return false;
    }
  }

  function sendByteLength(data) {
    try {
      if (data == null) return 0;
      if (typeof data === "string") return Buffer.byteLength(data);
      if (Buffer.isBuffer(data)) return data.length;
      if (typeof ArrayBuffer !== "undefined" && data instanceof ArrayBuffer) return data.byteLength;
      if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(data)) return data.byteLength;
      if (typeof Blob !== "undefined" && data instanceof Blob) return data.size || 0;
      return Buffer.byteLength(String(data));
    } catch {
      return 0;
    }
  }

  function decideWs(hostname, port, url) {
    if (!hostname || isControlPlaneWs(url)) return "pass";
    if (!inScope(hostname, port)) return "pass";
    return "observe";
  }

  function wrapWsSend(ws, hostname) {
    if (!ws || typeof ws.send !== "function" || ws.__vantioWsSendPatched) return;
    ws.__vantioWsSendPatched = true;
    const origSend = ws.send.bind(ws);
    let written = 0;
    let frameReported = false;
    const provider = guessProvider(hostname, null);

    ws.send = function vantioWsSend(data) {
      const n = sendByteLength(data);
      written += n;
      if (!frameReported && n > 0) {
        frameReported = true;
        _calls.push({
          hostname, provider, method: "WS", path: null, scheme: "ws",
          request_bytes: n, bytes: 0, status: null, ok: true,
          content_type: null, duration_ms: 0, ts: new Date().toISOString(),
          action: "OBSERVED", mediation: "node_ws",
        });
        report({
          target_host: hostname, pid: process.pid, action_taken: "OBSERVED",
          timestamp_ns: Date.now() * 1e6, bytes_severed: 0, bytes_observed: n,
          request_bytes: n, mediation: "node_ws", plane: "optics_gate",
        });
      }
      return origSend.apply(this, arguments);
    };
  }

  function wrapWsCtor(Orig) {
    if (typeof Orig !== "function" || Orig.__vantioPatched) return Orig;
    function VantioWebSocket(url, protocols) {
      if (httpWrapOwnsConnect()) {
        return protocols !== undefined ? new Orig(url, protocols) : new Orig(url);
      }
      const dest = destFromWsUrl(url);
      const hostname = dest.hostname;
      const port = dest.port;
      const decision = decideWs(hostname, port, url);
      if (decision === "pass") {
        return launchHttpHandled(() => (protocols !== undefined ? new Orig(url, protocols) : new Orig(url)));
      }

      const provider = guessProvider(hostname, port);
      const ts = new Date().toISOString();
      const baseCall = {
        hostname, provider, method: "WS", path: null, scheme: "ws",
        request_bytes: null, bytes: 0, status: null, ok: true,
        content_type: null, duration_ms: 0, ts, optics_plane: "app_ws",
      };

      _calls.push({ ...baseCall, action: "OBSERVED" });
      report({
        target_host: hostname, pid: process.pid,
        action_taken: "OBSERVED",
        timestamp_ns: Date.now() * 1e6, bytes_severed: 0,
        mediation: "node_ws", plane: "optics_gate",
      });
      log(`${c.cyan}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus("OBSERVED")} — ${hostname} — WebSocket`);

      const ws = launchHttpHandled(() => (protocols !== undefined ? new Orig(url, protocols) : new Orig(url)));
      try { wrapWsSend(ws, hostname); } catch { /* fail open */ }
      return ws;
    }
    Object.setPrototypeOf(VantioWebSocket, Orig);
    VantioWebSocket.prototype = Orig.prototype;
    VantioWebSocket.__vantioPatched = true;
    return VantioWebSocket;
  }

  try {
    const origGlobal = typeof globalThis.WebSocket === "function" ? globalThis.WebSocket : null;
    if (origGlobal) globalThis.WebSocket = wrapWsCtor(origGlobal);
    try {
      const undici = require("undici");
      if (undici && typeof undici.WebSocket === "function") {
        if (origGlobal && (undici.WebSocket === origGlobal || undici.WebSocket === globalThis.WebSocket)) {
          undici.WebSocket = globalThis.WebSocket;
        } else {
          undici.WebSocket = wrapWsCtor(undici.WebSocket);
        }
      }
    } catch { /* ignore */ }
  } catch { /* fail open — native WebSocket stays unwrapped */ }
})();

// Node http2.connect / session.request — same Optics wrap rules as
// Node http. In-scope sessions are observed. Residual: browsers.
(function patchNodeHttp2() {
  let http2;
  try { http2 = require("node:http2"); } catch { try { http2 = require("http2"); } catch { return; } }
  if (!http2 || typeof http2.connect !== "function" || http2.__vantioPatched) return;

  const origConnect = http2.connect.bind(http2);

  function destFromAuthority(authority, options) {
    try {
      if (authority && typeof authority === "object") {
        if (typeof authority.href === "string") return destFromHref(authority.href);
        if (typeof authority.hostname === "string") {
          const proto = authority.protocol || (options && options.protocol) || "https:";
          const port = authority.port || (options && options.port)
            || (String(proto).includes("https") ? 443 : 80);
          return { hostname: authority.hostname, port: String(port) };
        }
      }
      const s = String(authority || "");
      if (s.includes("://")) return destFromHref(s);
      const proto = (options && options.protocol) || "http:";
      return destFromHref(`${proto}//${s}`);
    } catch {
      const hostname = options && (options.hostname || options.host);
      const port = options && options.port;
      return { hostname: hostname || null, port: port != null ? String(port) : "443" };
    }
  }

  function isControlPlaneHost(hostname, port) {
    try {
      const ingest = new URL(INGEST_URL);
      const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
      return hostname
        && hostname.toLowerCase() === ingest.hostname.toLowerCase()
        && String(port) === String(ingestPort);
    } catch {
      return false;
    }
  }

  function decideHttp2(hostname, port) {
    if (!hostname || isControlPlaneHost(hostname, port)) return "pass";
    if (!inScope(hostname, port)) return "pass";
    return "observe";
  }

  function reportH2(hostname, action, extra) {
    report({
      target_host: hostname,
      pid: process.pid,
      action_taken: action,
      timestamp_ns: Date.now() * 1e6,
      bytes_severed: (extra && extra.bytes) || 0,
      mediation: "node_http2",
      plane: "optics_gate",
      ...(extra || {}),
    });
  }

  function wrapH2Write(stream) {
    return stream;
  }

  function wrapSession(session, hostname, port) {
    if (!session || typeof session.request !== "function" || session.__vantioPatched) return session;
    const origRequest = session.request.bind(session);
    session.request = function vantioH2Request(headers, options) {
      const ts = new Date().toISOString();
      const provider = guessProvider(hostname, port);
      const baseCall = {
        hostname, provider, method: "REQUEST", path: null, scheme: "http2",
        request_bytes: null, bytes: 0, status: null, ok: true,
        content_type: null, duration_ms: 0, ts, optics_plane: "app_http2",
      };

      const record = { ...baseCall, action: "OBSERVED" };
      try {
        if (headers && typeof headers[":method"] === "string") record.method = headers[":method"];
        else record.method = "GET";
        if (headers && typeof headers[":path"] === "string") record.path = maskPath(headers[":path"]);
      } catch { /* ignore */ }
      _calls.push(record);
      reportH2(hostname, "OBSERVED");
      log(`${c.cyan}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus("OBSERVED")} — ${hostname} — Node http2.request`);

      const startedMs = Date.now();
      const stream = origRequest(headers, options);
      if (stream && typeof stream.on === "function") {
        stream.on("response", (hdrs) => {
          try {
            recordHttpResponse(record, hdrs && hdrs[":status"], hdrs, startedMs);
          } catch { /* ignore */ }
        });
        stream.on("error", (err) => {
          try { recordHttpError(record, err, startedMs); } catch { /* ignore */ }
        });
      }
      return wrapH2Write(stream, hostname);
    };
    session.__vantioPatched = true;
    return session;
  }

  function launchConnect(authority, options, listener, hostname, port) {
    const session = launchHttpHandled(() => origConnect(authority, options, listener));
    return wrapSession(session, hostname, port);
  }

  http2.connect = function vantioH2Connect(authority, options, listener) {
    try {
      if (typeof options === "function") {
        listener = options;
        options = undefined;
      }
      const dest = destFromAuthority(authority, options);
      const hostname = dest.hostname;
      const port = dest.port;
      const decision = decideHttp2(hostname, port);
      if (decision === "pass") return launchHttpHandled(() => origConnect(authority, options, listener));
      return launchConnect(authority, options, listener, hostname, port);
    } catch {
      return launchHttpHandled(() => origConnect(authority, options, listener));
    }
  };
  http2.__vantioPatched = true;
})();

// Node net.Socket.connect / tls.connect — observe raw TCP
// to in-scope hosts. HTTP/undici/http2 already marked via AsyncLocalStorage
// so those sockets are not ingested twice. No TLS payload redaction.
(function patchNodeNetTls() {
  let net;
  try { net = require("node:net"); } catch { try { net = require("net"); } catch { return; } }
  if (!net || !net.Socket || !net.Socket.prototype) return;

  function destFromNetArgs(args) {
    let list = args;
    // net.Socket.connect sometimes receives Node's normalized tuple as a
    // single array argument: [options, cb] or [port, host, cb].
    if (list && list.length === 1 && Array.isArray(list[0])) {
      list = list[0];
    }
    const a0 = list && list[0];
    if (typeof a0 === "string" && (a0.includes("/") || a0.startsWith("\0"))) {
      return { ipc: true, hostname: null, port: null };
    }
    if (a0 && typeof a0 === "object" && !Array.isArray(a0)) {
      if (a0.path) return { ipc: true, hostname: null, port: null };
      const hostname = a0.servername || a0.host || a0.hostname || null;
      const port = a0.port;
      return {
        hostname: hostname ? String(hostname).replace(/^\[/, "").replace(/\]$/, "").split("%")[0] : null,
        port: port != null && port !== "" ? String(port) : null,
      };
    }
    if (typeof a0 === "number" || (typeof a0 === "string" && /^\d+$/.test(a0))) {
      const host = typeof list[1] === "string" ? list[1] : "localhost";
      return { hostname: host, port: String(a0) };
    }
    return { hostname: null, port: null };
  }

  function isControlPlaneHost(hostname, port) {
    try {
      const ingest = new URL(INGEST_URL);
      const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
      return hostname
        && hostname.toLowerCase() === ingest.hostname.toLowerCase()
        && String(port || ingestPort) === String(ingestPort);
    } catch {
      return false;
    }
  }

  function decideNet(hostname, port) {
    if (!hostname || isControlPlaneHost(hostname, port)) return "pass";
    if (!inScope(hostname, port)) return "pass";
    return "observe";
  }

  function gateConnect(socket, orig, args) {
    if (httpWrapOwnsConnect()) return orig.apply(socket, args);
    const dest = destFromNetArgs(args);
    if (dest.ipc) return orig.apply(socket, args);
    const hostname = dest.hostname;
    const port = dest.port;
    const decision = decideNet(hostname, port);
    if (decision === "pass") return orig.apply(socket, args);

    const provider = guessProvider(hostname, port);
    const ts = new Date().toISOString();
    const baseCall = {
      hostname, provider, method: "CONNECT", path: null, scheme: "tcp",
      request_bytes: null, bytes: 0, status: null, ok: true,
      content_type: null, duration_ms: 0, ts, optics_plane: "app_net",
    };

    _calls.push({ ...baseCall, action: "OBSERVED" });
    report({
      target_host: hostname, pid: process.pid,
      action_taken: "OBSERVED",
      timestamp_ns: Date.now() * 1e6, bytes_severed: 0,
      mediation: "node_net", plane: "optics_gate",
    });
    log(`${c.cyan}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus("OBSERVED")} — ${hostname} — Node net.connect`);
    return orig.apply(socket, args);
  }

  // Every socket to an in-scope host notes its remote address once it
  // connects, whichever client opened it (VAN-407).
  function noteSocketAddress(socket, args) {
    const dest = destFromNetArgs(args);
    if (dest.ipc || !dest.hostname || net.isIP(dest.hostname)) return;
    if (!inScope(dest.hostname, dest.port)) return;
    if (!socket || typeof socket.once !== "function") return;
    const hostname = dest.hostname;
    socket.once("connect", () => {
      try { noteRemoteAddress(hostname, socket.remoteAddress, socket.remotePort); } catch { /* recording only */ }
    });
  }

  function wrapConnectProto(proto) {
    if (!proto || typeof proto.connect !== "function" || proto.__vantioConnectPatched) return;
    const orig = proto.connect;
    proto.connect = function vantioSocketConnect(...args) {
      try { noteSocketAddress(this, args); } catch { /* recording must not change the connect */ }
      try {
        return gateConnect(this, orig, args);
      } catch {
        return orig.apply(this, args);
      }
    };
    proto.__vantioConnectPatched = true;
  }

  wrapConnectProto(net.Socket.prototype);
  try {
    const tls = require("node:tls");
    if (tls && tls.TLSSocket) wrapConnectProto(tls.TLSSocket.prototype);
  } catch {
    try {
      const tls = require("tls");
      if (tls && tls.TLSSocket) wrapConnectProto(tls.TLSSocket.prototype);
    } catch { /* optional */ }
  }
})();

// Node child_process spawn/exec of curl, wget, httpie, and aria2c —
// observe before the child starts. File-body and curl -F size come from
// stat; contents and stdin pipes are not read. Argv is not rewritten. Residual: browsers.
(function patchCurlSpawn() {
  let cp;
  try { cp = require("node:child_process"); } catch { try { cp = require("child_process"); } catch { return; } }
  if (!cp || typeof cp.spawn !== "function" || cp.__vantioCurlPatched) return;

  const origSpawn = cp.spawn.bind(cp);
  const origSpawnSync = typeof cp.spawnSync === "function" ? cp.spawnSync.bind(cp) : null;
  const origExecFile = typeof cp.execFile === "function" ? cp.execFile.bind(cp) : null;
  const origExecFileSync = typeof cp.execFileSync === "function" ? cp.execFileSync.bind(cp) : null;
  const origExec = typeof cp.exec === "function" ? cp.exec.bind(cp) : null;
  // exec and execFile carry util.promisify.custom so that promisify() resolves
  // to { stdout, stderr }. The bound copies above do not have it (VAN-385).
  const PROMISIFY_CUSTOM = Symbol.for("nodejs.util.promisify.custom");
  const execPromisified = origExec && typeof cp.exec[PROMISIFY_CUSTOM] === "function" ? cp.exec[PROMISIFY_CUSTOM] : null;
  const execFilePromisified =
    origExecFile && typeof cp.execFile[PROMISIFY_CUSTOM] === "function" ? cp.execFile[PROMISIFY_CUSTOM] : null;
  // Node's exec() runs `sh -c <command>` through the exported execFile(), so
  // while exec observes its own command the execFile wrapper stays quiet;
  // otherwise one exec of curl is recorded twice.
  let execDepth = 0;
  const origExecSync = typeof cp.execSync === "function" ? cp.execSync.bind(cp) : null;

  function cmdBase(file) {
    try {
      return String(basename(String(file || ""))).toLowerCase().replace(/\.exe$/, "");
    } catch {
      return "";
    }
  }

  function tokenizeShell(s) {
    const out = [];
    let cur = "";
    let quote = "";
    const str = String(s || "");
    for (let i = 0; i < str.length; i++) {
      const ch = str[i];
      if (quote) {
        if (ch === quote) quote = "";
        else cur += ch;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        continue;
      }
      if (/\s/.test(ch)) {
        if (cur) {
          out.push(cur);
          cur = "";
        }
        continue;
      }
      cur += ch;
    }
    if (cur) out.push(cur);
    return out;
  }

  function splitSpawnArgs(args) {
    const command = args[0];
    let argv = [];
    let options = null;
    if (Array.isArray(args[1])) {
      argv = args[1];
      if (args[2] && typeof args[2] === "object") options = args[2];
    } else if (args[1] && typeof args[1] === "object") {
      options = args[1];
    }
    return { command, argv, options };
  }

  function stripSpawnPrefixes(tokens) {
    const list = Array.isArray(tokens) ? tokens.map((t) => String(t)) : [];
    let i = 0;
    while (i < list.length) {
      const base = cmdBase(list[i]);
      if (base !== "env" && base !== "timeout" && base !== "nice") return list.slice(i);
      i += 1;
      if (base === "env") {
        while (i < list.length) {
          const t = list[i];
          if (t.startsWith("-")) {
            if ((t === "-u" || t === "--unset") && i + 1 < list.length) i += 2;
            else i += 1;
            continue;
          }
          if (t.includes("=")) {
            i += 1;
            continue;
          }
          break;
        }
        continue;
      }
      if (base === "timeout") {
        while (i < list.length && list[i].startsWith("-")) {
          if ((list[i] === "-s" || list[i] === "--signal" || list[i] === "-k" || list[i] === "--kill-after")
              && i + 1 < list.length) i += 2;
          else i += 1;
        }
        if (i < list.length) i += 1;
        continue;
      }
      if (base === "nice") {
        if (i < list.length && (list[i] === "-n" || list[i] === "--adjustment") && i + 1 < list.length) i += 2;
        else if (i < list.length && list[i].startsWith("-") && /^-?\d+$/.test(list[i].replace(/^-/, "") || "x")) i += 1;
      }
    }
    return list.slice(i);
  }

  function canonicalCliTool(base) {
    if (base === "curl") return "curl";
    if (base === "wget") return "wget";
    if (base === "http" || base === "https" || base === "httpie") return "httpie";
    if (base === "aria2c" || base === "aria2") return "aria2c";
    return null;
  }

  function cliFromTokens(tokens) {
    const stripped = stripSpawnPrefixes(tokens);
    if (!stripped.length) return null;
    const direct = canonicalCliTool(cmdBase(stripped[0]));
    if (direct) return { tool: direct, argv: stripped.slice(1), base: cmdBase(stripped[0]) };
    const base = cmdBase(stripped[0]);
    if (base !== "sh" && base !== "bash" && base !== "dash" && base !== "zsh") return null;
    const args = stripped.slice(1);
    const cIdx = args.indexOf("-c");
    if (cIdx < 0 || args[cIdx + 1] == null) return null;
    const inner = stripSpawnPrefixes(tokenizeShell(args[cIdx + 1]));
    if (!inner.length) return null;
    const tool = canonicalCliTool(cmdBase(inner[0]));
    if (!tool) return null;
    return { tool, argv: inner.slice(1), base: cmdBase(inner[0]) };
  }

  function httpCliFromSpawn(command, argv, options) {
    const args = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
    if (options && options.shell) {
      return httpCliFromExec([String(command || ""), ...args].join(" "));
    }
    return cliFromTokens([String(command || ""), ...args]);
  }

  function httpCliFromExec(command) {
    const tokens = tokenizeShell(command);
    if (!tokens.length) return null;
    return cliFromTokens(tokens);
  }

  function stdinByteLength(options) {
    if (options && options.input != null) {
      try {
        if (Buffer.isBuffer(options.input)) return options.input.length;
        if (typeof options.input === "string") return Buffer.byteLength(options.input);
      } catch { /* ignore */ }
    }
    try {
      let fd = null;
      const stdio = options && options.stdio;
      if (stdio == null) return 0;
      const s0 = Array.isArray(stdio) ? stdio[0] : stdio;
      if (s0 === "pipe" || s0 === "ignore" || s0 === "ipc") return 0;
      if (s0 === "inherit") fd = 0;
      else if (typeof s0 === "number") fd = s0;
      else if (s0 && typeof s0.fd === "number") fd = s0.fd;
      else return 0;
      const st = fstatSync(fd);
      return st.isFile() ? Number(st.size) || 0 : 0;
    } catch {
      return 0;
    }
  }

  function fileByteLength(rel, stdinSize) {
    const p = String(rel || "");
    if (!p) return 0;
    if (p === "-") return Number(stdinSize) || 0;
    try {
      const st = statSync(p);
      return st.isFile() ? Number(st.size) || 0 : 0;
    } catch {
      return 0;
    }
  }

  function bytesFromAtOrLiteral(value, atMeansFile, stdinSize) {
    const v = String(value ?? "");
    if (atMeansFile && v.startsWith("@")) return fileByteLength(v.slice(1), stdinSize);
    return Buffer.byteLength(v);
  }

  function bytesFromCurlFormValue(value, treatAtAsFile, stdinSize) {
    const v = String(value ?? "");
    const eq = v.indexOf("=");
    const rhs = eq >= 0 ? v.slice(eq + 1) : v;
    if (!treatAtAsFile) return Buffer.byteLength(rhs);
    if (rhs.startsWith("@") || rhs.startsWith("<")) {
      let path = rhs.slice(1);
      const semi = path.indexOf(";");
      if (semi >= 0) path = path.slice(0, semi);
      return fileByteLength(path, stdinSize);
    }
    return Buffer.byteLength(rhs);
  }

  // Limits on what is read to find a URL (VAN-394). A curl -K config is read
  // up to 1 MiB and a wget -i list up to 64 KiB (the list cap is as on main).
  const CLI_CONFIG_CAP = 1024 * 1024;
  const CLI_LIST_CAP = 64 * 1024;

  // /dev/stdin, /dev/fd/N and /proc/self/fd/N name the child's descriptors
  // once it runs. Here they would name ours, so they are never opened.
  const PER_PROCESS_PATH = /^\/dev\/(stdin|stdout|stderr|fd(\/.*)?)$|^\/proc\/(self|thread-self|\d+)(\/task\/\d+)?\/fd(\/.*)?$/;

  // VAN-459: other spellings reach the same descriptors: //dev/stdin,
  // /dev/./stdin, /dev/../dev/stdin, a relative path, a link to /dev/stdin, or
  // a path through a link to /dev or /dev/fd. The directory part is resolved
  // with realpath and each link in the last part is followed by hand (up to
  // 40), checking every step. No file is opened here.
  function isPerProcessPath(path) {
    const { lstatSync, readlinkSync, realpathSync } = require("node:fs");
    const { dirname, posix, resolve } = require("node:path");
    let cur = String(path || "");
    for (let hop = 0; hop < 40; hop++) {
      if (PER_PROCESS_PATH.test(cur) || PER_PROCESS_PATH.test(posix.normalize(cur).replace(/^\/+/, "/"))) return true;
      const last = basename(cur);
      let full;
      try {
        full = last === "" || last === "." || last === ".."
          ? realpathSync(cur)
          : join(realpathSync(dirname(cur)), last);
      } catch {
        return false;
      }
      if (PER_PROCESS_PATH.test(full)) return true;
      let target;
      try {
        if (!lstatSync(full).isSymbolicLink()) return false;
        target = readlinkSync(full);
      } catch {
        return false;
      }
      cur = resolve(dirname(full), target);
    }
    return true;
  }

  function isSpecialFile(st) {
    return st.isFIFO() || st.isSocket() || st.isCharacterDevice() || st.isBlockDevice();
  }

  // The child curl or wget reads this file after we do, so only a regular file
  // is opened (VAN-394). Stat comes first: opening a FIFO, even non-blocking,
  // lets a waiting writer through and the close then breaks its pipe. The
  // open is still non-blocking and checked again with fstat, in case the path
  // changed after the stat; then it is closed without a read.
  // Returns the bytes, or null. A FIFO, device or socket is added to `skipped`.
  // So is a regular file larger than the cap: the part that was not read could
  // hold a URL. The size that stat reports is not trusted (procfs and sysfs
  // report 0 for a file that has content), so the file is read to its end, up
  // to cap + 1 bytes. For a file over the cap, the last line that the cap cut
  // is dropped, so no partial URL is parsed.
  function readRegularFile(path, cap, skipped) {
    const p = String(path || "");
    const skip = () => {
      if (Array.isArray(skipped)) skipped.push(p);
      return null;
    };
    if (isPerProcessPath(p)) return skip();
    const before = statSync(p);
    if (!before.isFile()) return isSpecialFile(before) ? skip() : null;
    const { constants } = require("node:fs");
    const flags = constants.O_RDONLY | (constants.O_NONBLOCK || 0) | (constants.O_NOCTTY || 0);
    const fd = openSync(p, flags);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return isSpecialFile(st) ? skip() : null;
      const chunks = [];
      let got = 0;
      while (got <= cap) {
        const want = Math.min(65536, cap + 1 - got);
        const chunk = Buffer.alloc(want);
        const n = readSync(fd, chunk, 0, want, null);
        if (n <= 0) break;
        chunks.push(chunk.slice(0, n));
        got += n;
      }
      return capBytes(Buffer.concat(chunks), cap, skipped, p);
    } finally {
      closeSync(fd);
    }
  }

  // Bytes past the cap are not parsed, and neither is the last line that the
  // cap cut; the source is added to `skipped`, since the rest could hold a URL.
  function capBytes(all, cap, skipped, p) {
    if (all.length <= cap) return all;
    if (Array.isArray(skipped)) skipped.push(p);
    if (all[cap] === 0x0a) return all.slice(0, cap);
    const nl = all.lastIndexOf(0x0a, cap - 1);
    return nl < 0 ? Buffer.alloc(0) : all.slice(0, nl + 1);
  }

  // A relative -K or -i path names a file in the child's working directory
  // (the cwd option), not ours (VAN-459).
  function childPath(path, options) {
    const p = String(path ?? "");
    let cwd = "";
    try {
      const raw = options && options.cwd;
      cwd = raw instanceof URL ? require("node:url").fileURLToPath(raw) : raw != null ? String(raw) : "";
    } catch { /* unreadable cwd: ours */ }
    if (!p || p.startsWith("/") || !cwd) return p;
    return join(cwd, p);
  }

  // Where the child's stdin comes from, for curl -K - and wget -i - (VAN-459).
  // { buf }: bytes given in `input`. { fd }: a regular file, read with a
  // positioned read, so no offset moves. { empty }: the child gets no bytes.
  // { unknown }: a pipe, terminal, socket or stream that only the child may
  // read; reading it would take the child's bytes or wait.
  function childStdin(options, sync) {
    if (options && options.input != null) {
      const input = options.input;
      if (Buffer.isBuffer(input)) return { buf: input };
      if (typeof input === "string") return { buf: Buffer.from(input, "utf8") };
      if (ArrayBuffer.isView(input)) return { buf: Buffer.from(input.buffer, input.byteOffset, input.byteLength) };
      return { unknown: true };
    }
    const stdio = options && options.stdio;
    let s0 = Array.isArray(stdio) ? stdio[0] : stdio;
    if (s0 == null) s0 = "pipe";
    if (s0 === "ignore" || s0 === "ipc") return { empty: true };
    // A sync call with a pipe and no input gives the child an empty stdin.
    // An async child's pipe is written by the program later.
    if (s0 === "pipe" || s0 === "overlapped") return sync ? { empty: true } : { unknown: true };
    let fd;
    if (s0 === "inherit") fd = 0;
    else if (typeof s0 === "number") fd = s0;
    else if (s0 && typeof s0.fd === "number") fd = s0.fd;
    else return { unknown: true };
    try {
      return fstatSync(fd).isFile() ? { fd } : { unknown: true };
    } catch {
      return { unknown: true };
    }
  }

  // The child's stdin, up to the cap, or null. Stdin that is not ours to read
  // is added to `skipped` as "-", so the call is recorded with no host.
  function readChildStdin(options, sync, cap, skipped) {
    const src = childStdin(options, sync);
    if (src.empty) return null;
    if (src.unknown) {
      if (Array.isArray(skipped)) skipped.push("-");
      return null;
    }
    if (src.buf) return capBytes(src.buf.subarray(0, cap + 1), cap, skipped, "-");
    const chunks = [];
    let got = 0;
    while (got <= cap) {
      const want = Math.min(65536, cap + 1 - got);
      const chunk = Buffer.alloc(want);
      const n = readSync(src.fd, chunk, 0, want, got);
      if (n <= 0) break;
      chunks.push(chunk.slice(0, n));
      got += n;
    }
    return capBytes(Buffer.concat(chunks), cap, skipped, "-");
  }

  function urlsFromListFile(path, options, sync, skipped) {
    const cap = CLI_LIST_CAP;
    const maxUrls = 32;
    let text = "";
    try {
      const raw = String(path || "") === "-"
        ? readChildStdin(options, sync, cap, skipped)
        : readRegularFile(childPath(path, options), cap, skipped);
      if (raw == null) return [];
      text = raw.toString("utf8");
    } catch {
      return [];
    }
    const urls = [];
    for (const line of String(text).split(/\r?\n/)) {
      const s = line.trim();
      if (!s || s.startsWith("#")) continue;
      const token = s.split(/\s+/)[0];
      if (/^https?:\/\//i.test(token)) urls.push(token);
      if (urls.length >= maxUrls) break;
    }
    return urls;
  }

  const CURL_DATA_AT_FILE = {
    "-d": true,
    "--data": true,
    "--data-binary": true,
    "--data-ascii": true,
    "--data-urlencode": true,
    "--json": true,
    "--data-raw": false,
  };

  // VAN-459: curl's own option table, from `curl --help all` (curl 8.5.0):
  // the options that take a value, the ones that do not, and the one-letter
  // forms. Long names are matched as curl matches them: any case, an exact
  // name, else the one name that the word starts (an unambiguous prefix),
  // else --no-<flag>.
  const CURL_VALUE_OPTS = new Set((
    "abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config connect-timeout " +
    "connect-to continue-at cookie cookie-jar create-file-mode crlfile curves data data-ascii data-binary " +
    "data-raw data-urlencode delegation dns-interface dns-ipv4-addr dns-ipv6-addr dns-servers doh-url " +
    "dump-header egd-file engine etag-compare etag-save expect100-timeout form form-string ftp-account " +
    "ftp-alternative-to-user ftp-method ftp-port ftp-ssl-ccc-mode happy-eyeballs-timeout-ms header help " +
    "hostpubmd5 hostpubsha256 hsts interface ipfs-gateway json keepalive-time key key-type krb libcurl " +
    "limit-rate local-port login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time " +
    "netrc-file noproxy oauth2-bearer output output-dir parallel-max pass pinnedpubkey preproxy proto " +
    "proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type proxy-ciphers " +
    "proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass proxy-pinnedpubkey proxy-service-name " +
    "proxy-tls13-ciphers proxy-tlsauthtype proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote " +
    "random-file range rate referer request request-target resolve retry retry-delay retry-max-time " +
    "sasl-authzid service-name socks4 socks4a socks5 socks5-gssapi-service socks5-hostname speed-limit " +
    "speed-time stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype tlspassword " +
    "tlsuser trace trace-ascii trace-config unix-socket upload-file url url-query user user-agent variable " +
    "write-out"
  ).split(" "));
  const CURL_FLAG_OPTS = new Set((
    "anyauth append basic ca-native cert-status compressed compressed-ssh create-dirs crlf digest disable " +
    "disable-eprt disable-epsv disallow-username-in-url doh-cert-status doh-insecure fail fail-early " +
    "fail-with-body false-start form-escape ftp-create-dirs ftp-pasv ftp-pret ftp-skip-pasv-ip ftp-ssl-ccc " +
    "ftp-ssl-control get globoff haproxy-clientip haproxy-protocol head http0.9 http1.0 http1.1 http2 " +
    "http2-prior-knowledge http3 http3-only ignore-content-length include insecure ipv4 ipv6 " +
    "junk-session-cookies list-only location location-trusted mail-rcpt-allowfails manual metalink " +
    "negotiate netrc netrc-optional next no-alpn no-buffer no-clobber no-keepalive no-npn no-progress-meter " +
    "no-sessionid ntlm ntlm-wb parallel parallel-immediate path-as-is post301 post302 post303 progress-bar " +
    "proxy-anyauth proxy-basic proxy-ca-native proxy-digest proxy-http2 proxy-insecure proxy-negotiate " +
    "proxy-ntlm proxy-ssl-allow-beast proxy-ssl-auto-client-cert proxy-tlsv1 proxytunnel raw " +
    "remote-header-name remote-name remote-name-all remote-time remove-on-error retry-all-errors " +
    "retry-connrefused sasl-ir show-error silent socks5-basic socks5-gssapi socks5-gssapi-nec ssl " +
    "ssl-allow-beast ssl-auto-client-cert ssl-no-revoke ssl-reqd ssl-revoke-best-effort sslv2 sslv3 " +
    "styled-output suppress-connect-headers tcp-fastopen tcp-nodelay tftp-no-options tlsv1 tlsv1.0 tlsv1.1 " +
    "tlsv1.2 tlsv1.3 tr-encoding trace-ids trace-time use-ascii verbose version xattr"
  ).split(" "));
  const CURL_SHORT = {
    "#": "progress-bar", "0": "http1.0", "1": "tlsv1", "2": "sslv2", "3": "sslv3", "4": "ipv4", "6": "ipv6",
    ":": "next", "A": "user-agent", "B": "use-ascii", "C": "continue-at", "D": "dump-header", "E": "cert",
    "F": "form", "G": "get", "H": "header", "I": "head", "J": "remote-header-name", "K": "config",
    "L": "location", "M": "manual", "N": "no-buffer", "O": "remote-name", "P": "ftp-port", "Q": "quote",
    "R": "remote-time", "S": "show-error", "T": "upload-file", "U": "proxy-user", "V": "version",
    "X": "request", "Y": "speed-limit", "Z": "parallel", "a": "append", "b": "cookie", "c": "cookie-jar",
    "d": "data", "e": "referer", "f": "fail", "g": "globoff", "h": "help", "i": "include",
    "j": "junk-session-cookies", "k": "insecure", "l": "list-only", "m": "max-time", "n": "netrc",
    "o": "output", "p": "proxytunnel", "q": "disable", "r": "range", "s": "silent", "t": "telnet-option",
    "u": "user", "v": "verbose", "w": "write-out", "x": "proxy", "y": "speed-time", "z": "time-cond",
  };
  const CURL_LONG_NAMES = [...CURL_VALUE_OPTS, ...CURL_FLAG_OPTS];
  // These print text and make no transfer.
  const CURL_NO_TRANSFER = new Set(["help", "manual", "version"]);
  // With no scheme and no --proto-default, curl guesses these from the host.
  const CURL_NOT_HTTP_GUESS = /^(ftp|dict|ldap|imap|smtp|pop3)\./i;
  const CURL_CONFIG_DEPTH = 8;
  const CURL_MAX_URLS = 64;

  function curlLongName(word) {
    const w = String(word).toLowerCase();
    if (!w) return null;
    // --expand-<option> takes the option's value with {{variables}} in it.
    if (w.startsWith("expand-") && CURL_VALUE_OPTS.has(w.slice(7))) return { name: w.slice(7), negated: false, expand: true };
    if (CURL_VALUE_OPTS.has(w) || CURL_FLAG_OPTS.has(w)) return { name: w, negated: false };
    if (w.startsWith("no-") && CURL_FLAG_OPTS.has(w.slice(3))) return { name: w.slice(3), negated: true };
    const hits = CURL_LONG_NAMES.filter((n) => n.startsWith(w));
    return hits.length === 1 ? { name: hits[0], negated: false } : null;
  }

  // One curl option, from the command line or a config line.
  function curlOption(st, name, negated, value, ctx, expand) {
    // A {{variable}} is only known to curl: the value cannot be read.
    if (expand && String(value).includes("{{")) {
      st.uncertain = true;
      return;
    }
    if (name === "url") curlUrlWord(st, value);
    else if (name === "next") {
      // curl stops before any transfer when a --next part has no URL.
      if (st.partUrls === 0) st.noTransfer = true;
      st.partUrls = 0;
    } else if (name === "config") readCurlConfig(st, value, ctx);
    else if (name === "proto-default") {
      st.protoDefault = String(value).toLowerCase();
      st.protoDefaultSet = true;
    } else if (name === "globoff") st.globoff = !negated;
    else if (name === "form") st.dataBytes += bytesFromCurlFormValue(value, true, ctx.stdinSize);
    else if (name === "form-string") st.dataBytes += bytesFromCurlFormValue(value, false, ctx.stdinSize);
    else if (name === "upload-file") st.dataBytes += fileByteLength(value, ctx.stdinSize);
    else if (Object.prototype.hasOwnProperty.call(CURL_DATA_AT_FILE, `--${name}`)) {
      st.dataBytes += bytesFromAtOrLiteral(value, CURL_DATA_AT_FILE[`--${name}`], ctx.stdinSize);
    } else if (CURL_NO_TRANSFER.has(name)) st.noTransfer = true;
  }

  function curlUrlWord(st, value) {
    st.raw.push(String(value));
    st.partUrls += 1;
  }

  // A config value: "quoted with \ escapes", or a word up to the first blank.
  function curlConfigValue(rest) {
    if (rest.startsWith("\"")) {
      let out = "";
      for (let i = 1; i < rest.length; i++) {
        const ch = rest[i];
        if (ch === "\"") break;
        if (ch === "\\" && i + 1 < rest.length) {
          i += 1;
          const e = rest[i];
          out += e === "t" ? "\t" : e === "n" ? "\n" : e === "r" ? "\r" : e === "v" ? "\v" : e;
        } else out += ch;
      }
      return out;
    }
    const m = /^[^ \t]*/.exec(rest);
    return m ? m[0] : "";
  }

  // A -K file, read as curl reads it: one option per line, "--" optional,
  // the value after blanks, "=" or ":". Nested -K files are followed. curl
  // skips a line it does not know, and so does this. curl stops before any
  // transfer when a -K file is missing or is a directory, and so does this.
  function readCurlConfig(st, path, ctx) {
    if (ctx.depth >= CURL_CONFIG_DEPTH) {
      st.uncertain = true;
      return;
    }
    const isStdin = String(path ?? "") === "-";
    const before = st.skipped.length;
    let raw = null;
    try {
      raw = isStdin
        ? readChildStdin(ctx.options, ctx.sync, CLI_CONFIG_CAP, st.skipped)
        : readRegularFile(childPath(path, ctx.options), CLI_CONFIG_CAP, st.skipped);
    } catch {
      st.noTransfer = true;
      return;
    }
    if (raw == null) {
      if (!isStdin && st.skipped.length === before) st.noTransfer = true;
      return;
    }
    const inner = { ...ctx, depth: ctx.depth + 1 };
    for (const rawLine of raw.toString("utf8").split("\n")) {
      const line = rawLine.replace(/^[ \t]+/, "").replace(/\r$/, "");
      if (!line || line.startsWith("#")) continue;
      const token = /^[^ \t=:]+/.exec(line);
      if (!token) continue;
      const rest = line.slice(token[0].length).replace(/^[ \t]*[=:]?[ \t]*/, "");
      let opt = null;
      if (token[0].length === 2 && token[0][0] === "-" && token[0][1] !== "-") {
        const n = CURL_SHORT[token[0][1]];
        opt = n ? { name: n, negated: false } : null;
      } else {
        opt = curlLongName(token[0].replace(/^--/, ""));
      }
      if (!opt) continue;
      curlOption(st, opt.name, opt.negated, CURL_VALUE_OPTS.has(opt.name) ? curlConfigValue(rest) : null, inner, opt.expand);
    }
  }

  // {a,b} sets and [1-3] or [a-c] ranges in a URL, as curl expands them
  // unless --globoff. An [IPv6] address has a ":" and is not a range.
  function curlRange(body) {
    const m = /^(\d+)-(\d+)(?::(\d+))?$|^([a-zA-Z])-([a-zA-Z])(?::(\d+))?$/.exec(body);
    if (!m) return null;
    const out = [];
    if (m[1] != null) {
      const step = Number(m[3] || 1) || 1;
      for (let n = Number(m[1]); n <= Number(m[2]) && out.length < CURL_MAX_URLS; n += step) {
        out.push(String(n).padStart(m[1].length, "0"));
      }
    } else {
      const step = Number(m[6] || 1) || 1;
      for (let n = m[4].charCodeAt(0); n <= m[5].charCodeAt(0) && out.length < CURL_MAX_URLS; n += step) {
        out.push(String.fromCharCode(n));
      }
    }
    return out;
  }

  function expandCurlGlob(url) {
    let list = [url];
    for (let round = 0; round < 8; round++) {
      const next = [];
      let changed = false;
      for (const u of list) {
        const m = /\{([^{}]*)\}/.exec(u);
        const r = /\[([^\]:]*)\]/.exec(u);
        const range = r ? curlRange(r[1]) : null;
        if (m) {
          changed = true;
          for (const part of m[1].split(",")) next.push(u.slice(0, m.index) + part + u.slice(m.index + m[0].length));
        } else if (range) {
          changed = true;
          for (const part of range) next.push(u.slice(0, r.index) + part + u.slice(r.index + r[0].length));
        } else next.push(u);
      }
      list = next.slice(0, CURL_MAX_URLS);
      if (!changed) break;
    }
    return list;
  }

  // A curl URL as curl would send it; null when it is surely not an HTTP URL
  // (another scheme, or a guessed one); undefined when it cannot be read.
  function curlHttpUrl(value, st) {
    const v = String(value);
    if (!v) return null;
    if (/^https?:\/\//i.test(v)) return v;
    if (HAS_SCHEME.test(v)) return null;
    if (!PLAIN_HOST_URL.test(v)) return undefined;
    if (st.protoDefaultSet) return /^https?$/.test(st.protoDefault) ? `${st.protoDefault}://${v}` : null;
    return CURL_NOT_HTTP_GUESS.test(v.replace(/^[^@/]*@/, "")) ? null : `http://${v}`;
  }

  // VAN-459: every URL curl would fetch: each URL word and --url, in every
  // --next part, and every url line of every -K file (read at its place, not
  // only when the command line has no URL). The value of an option that takes
  // one is never read as a URL.
  function parseCurlArgv(argv, stdinSize, options, sync) {
    const st = {
      raw: [], dataBytes: 0, skipped: [], protoDefault: "http", protoDefaultSet: false,
      globoff: false, noTransfer: false, uncertain: false, unknownOption: false, partUrls: 0,
    };
    const ctx = { stdinSize, options, sync, depth: 0 };
    const args = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
    let ended = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (ended || a === "-" || !a.startsWith("-")) {
        curlUrlWord(st, a);
        continue;
      }
      if (a === "--") {
        ended = true;
        continue;
      }
      if (a.startsWith("--")) {
        const opt = curlLongName(a.slice(2));
        if (!opt) {
          st.unknownOption = true;
          break;
        }
        let value = null;
        if (CURL_VALUE_OPTS.has(opt.name)) {
          i += 1;
          if (i >= args.length) break;
          value = args[i];
        }
        curlOption(st, opt.name, opt.negated, value, ctx, opt.expand);
        continue;
      }
      for (let j = 1; j < a.length; j++) {
        const name = CURL_SHORT[a[j]];
        if (!name) {
          st.unknownOption = true;
          break;
        }
        if (CURL_VALUE_OPTS.has(name)) {
          let value = a.slice(j + 1);
          if (!value) {
            i += 1;
            value = i < args.length ? args[i] : null;
          }
          if (value != null) curlOption(st, name, false, value, ctx);
          break;
        }
        curlOption(st, name, false, null, ctx);
      }
      if (st.unknownOption) break;
    }
    // An option curl does not know (or an ambiguous prefix): curl 8.5 stops
    // before any transfer, and a newer curl may take a value for it that this
    // table cannot tell from a URL. No URL is read: one call with no host.
    if (st.unknownOption) return { urls: [], dataBytes: st.dataBytes, skipped: 1 };
    if (st.noTransfer) return { urls: [], dataBytes: st.dataBytes, skipped: 0 };
    const urls = [];
    for (const r of st.raw) {
      for (const g of st.globoff ? [r] : expandCurlGlob(r)) {
        const u = curlHttpUrl(g, st);
        if (u === undefined) st.uncertain = true;
        else if (u && urls.length < CURL_MAX_URLS) urls.push(u);
      }
    }
    return { urls, dataBytes: st.dataBytes, skipped: st.skipped.length + (st.uncertain ? 1 : 0) };
  }

  function takeInputFileArg(args, i, a) {
    if (a === "-i" || a === "--input-file") {
      return { path: args[i + 1] != null ? String(args[i + 1]) : "", next: i + 2 };
    }
    if (a.startsWith("--input-file=")) {
      return { path: a.slice("--input-file=".length), next: i + 1 };
    }
    return null;
  }

  // VAN-459: URLs in the URL places of a wget or httpie command line, with
  // or without a scheme. wget fetches every one, and adds http:// to one with
  // no scheme. httpie takes [METHOD] URL and adds http:// (https:// when run
  // as `https`, or the --default-scheme value); ":port/path" is localhost.
  // The value of an option that takes one is skipped, so `-O host` is not read
  // as a URL. With no scheme, only a plain [user@]host[:port][/path] is read:
  // no [IPv6].
  const HAS_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//;
  const PLAIN_HOST_URL = /^([^@/\s]+@)?[A-Za-z0-9][A-Za-z0-9.-]*(:\d*)?([/?#].*)?$/;
  // From `wget --help` (GNU Wget 1.21): the options shown with =VALUE. -n
  // takes its letters as a value (-nv, -nc, -nH, -np).
  const WGET_SHORT_VALUE = "aABDeiIlnoOPQRtTUwX";
  const WGET_LONG_VALUE = new Set([
    "execute", "output-file", "append-output", "report-speed", "input-file", "base", "config", "rejected-log",
    "tries", "retry-on-http-error", "output-document", "start-pos", "progress", "timeout", "dns-timeout",
    "connect-timeout", "read-timeout", "wait", "waitretry", "quota", "bind-address", "limit-rate",
    "restrict-file-names", "prefer-family", "user", "password", "use-askpass", "local-encoding", "remote-encoding",
    "directory-prefix", "cut-dirs", "http-user", "http-password", "default-page", "header", "compression",
    "proxy-user", "proxy-password", "referer", "user-agent", "load-cookies", "save-cookies", "post-data",
    "post-file", "method", "body-data", "body-file", "secure-protocol", "certificate", "certificate-type",
    "private-key", "private-key-type", "ca-certificate", "ca-directory", "crl-file", "pinnedpubkey", "random-file",
    "ciphers", "ftp-user", "ftp-password", "warc-file", "warc-header", "warc-max-size", "warc-dedup",
    "warc-tempdir", "level", "backups", "accept", "reject", "accept-regex", "reject-regex", "regex-type", "domains",
    "exclude-domains", "follow-tags", "ignore-tags", "include-directories", "exclude-directories",
  ]);
  // From `http --help` (HTTPie 3.2): the options that take a value. -i and
  // --input-file are read as a URL list above, so their value is skipped too.
  const HTTPIE_SHORT_VALUE = "aAiopPs";
  const HTTPIE_LONG_VALUE = new Set([
    "boundary", "raw", "pretty", "style", "format-options", "response-charset", "response-mime", "print",
    "history-print", "output", "session", "session-read-only", "auth", "auth-type", "proxy", "max-redirects",
    "max-headers", "timeout", "verify", "ssl", "ciphers", "cert", "cert-key", "cert-key-pass", "default-scheme",
    "input-file",
  ]);

  function cliPositionals(args, shortValue, longValue) {
    const out = [];
    let ended = false;
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (ended || a === "-" || !a.startsWith("-")) {
        out.push(a);
        continue;
      }
      if (a === "--") {
        ended = true;
        continue;
      }
      if (a.startsWith("--")) {
        if (!a.includes("=") && longValue.has(a.slice(2))) i += 1;
        continue;
      }
      for (let j = 1; j < a.length; j++) {
        if (shortValue.includes(a[j])) {
          if (j === a.length - 1) i += 1;
          break;
        }
      }
    }
    return out;
  }

  function cliPlaceUrls(tool, args, base) {
    const toUrl = (value, scheme) => {
      let a = String(value);
      if (/^https?:\/\//i.test(a)) return a;
      if (HAS_SCHEME.test(a)) return null;
      if (tool === "httpie" && a.startsWith(":")) a = "localhost" + a;
      return PLAIN_HOST_URL.test(a) ? `${scheme}://${a}` : null;
    };
    if (tool === "wget") {
      return cliPositionals(args, WGET_SHORT_VALUE, WGET_LONG_VALUE).map((a) => toUrl(a, "http")).filter(Boolean);
    }
    if (tool !== "httpie") return [];
    let scheme = base === "https" ? "https" : "http";
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (a === "--") break;
      const v = a === "--default-scheme" ? args[i + 1] : a.startsWith("--default-scheme=") ? a.slice("--default-scheme=".length) : null;
      if (v != null) scheme = /^https?$/i.test(String(v)) ? String(v).toLowerCase() : null;
    }
    if (!scheme) return [];
    const pos = cliPositionals(args, HTTPIE_SHORT_VALUE, HTTPIE_LONG_VALUE);
    const at = pos.length >= 2 && /^[A-Za-z]+$/.test(pos[0]) ? 1 : 0;
    const url = pos[at] != null ? toUrl(pos[at], scheme) : null;
    return url ? [url] : [];
  }

  function parseWgetArgv(argv, stdinSize, options, sync) {
    let url = null;
    let dataBytes = 0;
    const listPaths = [];
    const args = Array.isArray(argv) ? argv : [];
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      if (a === "--post-data" || a === "--body-data") {
        const v = args[i + 1] != null ? String(args[i + 1]) : "";
        dataBytes += Buffer.byteLength(v);
        i += 1;
        continue;
      }
      if (a.startsWith("--post-data=")) {
        dataBytes += Buffer.byteLength(a.slice("--post-data=".length));
        continue;
      }
      if (a.startsWith("--body-data=")) {
        dataBytes += Buffer.byteLength(a.slice("--body-data=".length));
        continue;
      }
      if (a === "--post-file" || a === "--body-file") {
        dataBytes += fileByteLength(args[i + 1] != null ? String(args[i + 1]) : "", stdinSize);
        i += 1;
        continue;
      }
      if (a.startsWith("--post-file=")) {
        dataBytes += fileByteLength(a.slice("--post-file=".length), stdinSize);
        continue;
      }
      if (a.startsWith("--body-file=")) {
        dataBytes += fileByteLength(a.slice("--body-file=".length), stdinSize);
        continue;
      }
      const inputFile = takeInputFileArg(args, i, a);
      if (inputFile) {
        if (inputFile.path) listPaths.push(inputFile.path);
        i = inputFile.next - 1;
        continue;
      }
      if (!url && /^https?:\/\//i.test(a)) url = a;
    }
    const urls = [];
    const skipped = [];
    if (url) urls.push(url);
    for (const u of cliPlaceUrls("wget", args)) {
      if (!urls.includes(u)) urls.push(u);
    }
    for (const p of listPaths) {
      for (const u of urlsFromListFile(p, options, sync, skipped)) {
        if (!urls.includes(u)) urls.push(u);
      }
    }
    return { urls, dataBytes, skipped: skipped.length };
  }

  function parseUrlOnlyArgv(argv, options, sync, tool, base) {
    const urls = [];
    const listPaths = [];
    const args = Array.isArray(argv) ? argv : [];
    for (let i = 0; i < args.length; i++) {
      const a = String(args[i]);
      const inputFile = takeInputFileArg(args, i, a);
      if (inputFile) {
        if (inputFile.path) listPaths.push(inputFile.path);
        i = inputFile.next - 1;
        continue;
      }
      if (/^https?:\/\//i.test(a) && !urls.includes(a)) urls.push(a);
    }
    for (const u of cliPlaceUrls(tool, args, base)) {
      if (!urls.includes(u)) urls.push(u);
    }
    const skipped = [];
    for (const p of listPaths) {
      for (const u of urlsFromListFile(p, options, sync, skipped)) {
        if (!urls.includes(u)) urls.push(u);
      }
    }
    return { urls, dataBytes: 0, skipped: skipped.length };
  }

  function parseCliArgv(tool, argv, options, sync, base) {
    const stdinSize = stdinByteLength(options);
    if (tool === "wget") return parseWgetArgv(argv, stdinSize, options, sync);
    if (tool === "httpie" || tool === "aria2c") return parseUrlOnlyArgv(argv, options, sync, tool, base);
    return parseCurlArgv(argv, stdinSize, options, sync);
  }

  function destFromCurlUrl(url) {
    try {
      const u = new URL(String(url));
      const port = u.port || (u.protocol === "https:" ? "443" : "80");
      // A trailing dot names the same host (VAN-459).
      return { hostname: u.hostname.replace(/\.$/, ""), port: String(port) };
    } catch {
      return { hostname: null, port: null };
    }
  }

  function isControlPlaneCurlUrl(url) {
    try {
      const ingest = new URL(INGEST_URL);
      const u = new URL(String(url));
      const ingestPort = ingest.port || (ingest.protocol === "https:" ? "443" : "80");
      const reqPort = u.port || (u.protocol === "https:" ? "443" : "80");
      return u.hostname.toLowerCase() === ingest.hostname.toLowerCase()
        && reqPort === ingestPort
        && u.pathname.startsWith("/api/v1/");
    } catch {
      return false;
    }
  }

  function decideCurl(url, hostname, port, _dataBytes) {
    if (!hostname || isControlPlaneCurlUrl(url)) return "pass";
    if (!inScope(hostname, port)) return "pass";
    return "observe";
  }

  function cliMeta(tool) {
    if (tool === "wget") return { mediation: "node_wget", label: "wget", method: "WGET", plane: "app_wget" };
    if (tool === "httpie") return { mediation: "node_httpie", label: "httpie", method: "HTTPIE", plane: "app_httpie" };
    if (tool === "aria2c") return { mediation: "node_aria2c", label: "aria2c", method: "ARIA2C", plane: "app_aria2c" };
    return { mediation: "node_curl", label: "curl", method: "CURL", plane: "app_curl" };
  }

  function recordCli(tool, hostname, port, dataBytes) {
    const provider = guessProvider(hostname, port);
    const meta = cliMeta(tool);
    _calls.push({
      hostname, provider, method: meta.method, path: null, scheme: "http",
      request_bytes: dataBytes, bytes: dataBytes, status: null,
      ok: true,
      content_type: null, duration_ms: 0, ts: new Date().toISOString(),
      action: "OBSERVED", mediation: meta.mediation, optics_plane: meta.plane,
      redactions: 0,
    });
    report({
      target_host: hostname, pid: process.pid, action_taken: "OBSERVED",
      timestamp_ns: Date.now() * 1e6,
      bytes_severed: 0,
      bytes_observed: dataBytes,
      request_bytes: dataBytes,
      mediation: meta.mediation, plane: "optics_gate",
      redactions: 0,
    });
    log(`${c.cyan}[ ∅ VANTIO ]${c.reset} Optics status: ${humanStatus(hostname ? "OBSERVED" : "NOT_OBSERVED")} — ${hostname || "host unknown"} — ${meta.label}`);
  }

  function applyCliGate(tool, argv, options, sync, base) {
    const parsed = parseCliArgv(tool, argv, options, sync, base);
    const urls = Array.isArray(parsed.urls) ? parsed.urls : [];
    let recorded = 0;
    let unread = 0;
    for (const url of urls) {
      const dest = destFromCurlUrl(url);
      if (!dest.hostname) unread += 1;
      if (decideCurl(url, dest.hostname, dest.port, parsed.dataBytes) !== "observe") continue;
      recordCli(tool, dest.hostname, dest.port, parsed.dataBytes);
      recorded += 1;
    }
    // Main would have read a -K or -i file (or the child's stdin) to find the
    // URL, and it could not be read in full: a FIFO, device or socket that the
    // child alone may read, stdin that is a pipe, or a file over the cap
    // (VAN-394, VAN-459). The part not read could hold a watched URL, so when
    // no watched URL was found the call is recorded with no host, also when an
    // unwatched URL was found. The run summary leaves it out of the call count
    // and the byte totals.
    // A URL whose host cannot be read is treated the same way (VAN-459).
    if (recorded === 0 && parsed.skipped + unread > 0) recordCli(tool, null, null, parsed.dataBytes);
  }

  cp.spawn = function vantioSpawn(...args) {
    try {
      const { command, argv, options } = splitSpawnArgs(args);
      const cli = httpCliFromSpawn(command, argv, options);
      if (!cli) return origSpawn(...args);
      applyCliGate(cli.tool, cli.argv, options, false, cli.base);
      return origSpawn(...args);
    } catch {
      return origSpawn(...args);
    }
  };

  if (origSpawnSync) {
    cp.spawnSync = function vantioSpawnSync(...args) {
      try {
        const { command, argv, options } = splitSpawnArgs(args);
        const cli = httpCliFromSpawn(command, argv, options);
        if (!cli) return origSpawnSync(...args);
        applyCliGate(cli.tool, cli.argv, options, true, cli.base);
        return origSpawnSync(...args);
      } catch {
        return origSpawnSync(...args);
      }
    };
  }

  function observeExecFile(args) {
    if (execDepth > 0) return;
    try {
      const { command: file, argv, options } = splitSpawnArgs(args);
      const cli = httpCliFromSpawn(file, argv, options);
      if (cli) applyCliGate(cli.tool, cli.argv, options, false, cli.base);
    } catch {
      /* observation must not stop the child */
    }
  }

  function observeExec(args) {
    try {
      const command = args[0];
      const cli = httpCliFromExec(command);
      if (!cli) return;
      const options = args[1] && typeof args[1] === "object" ? args[1] : null;
      applyCliGate(cli.tool, cli.argv, options, false, cli.base);
    } catch {
      /* observation must not stop the child */
    }
  }

  function keepPromisify(wrapper, promisified, observe, nested) {
    if (!promisified) return;
    Object.defineProperty(wrapper, PROMISIFY_CUSTOM, {
      configurable: true,
      enumerable: false,
      writable: false,
      value: function vantioPromisified(...args) {
        observe(args);
        if (!nested) return promisified(...args);
        execDepth += 1;
        try {
          return promisified(...args);
        } finally {
          execDepth -= 1;
        }
      },
    });
  }

  if (origExecFile) {
    cp.execFile = function vantioExecFile(...args) {
      observeExecFile(args);
      return origExecFile(...args);
    };
    keepPromisify(cp.execFile, execFilePromisified, observeExecFile, false);
  }

  if (origExecFileSync) {
    cp.execFileSync = function vantioExecFileSync(...args) {
      try {
        const { command: file, argv, options } = splitSpawnArgs(args);
        const cli = httpCliFromSpawn(file, argv, options);
        if (cli) {
          applyCliGate(cli.tool, cli.argv, options, true, cli.base);
        }
      } catch {
        /* observation must not stop the child */
      }
      return origExecFileSync(...args);
    };
  }

  if (origExec) {
    cp.exec = function vantioExec(...args) {
      observeExec(args);
      execDepth += 1;
      try {
        return origExec(...args);
      } finally {
        execDepth -= 1;
      }
    };
    keepPromisify(cp.exec, execPromisified, observeExec, true);
  }

  if (origExecSync) {
    cp.execSync = function vantioExecSync(...args) {
      try {
        const command = args[0];
        const cli = httpCliFromExec(command);
        if (cli) {
          const options = args[1] && typeof args[1] === "object" ? args[1] : null;
          applyCliGate(cli.tool, cli.argv, options, true, cli.base);
        }
      } catch {
        /* observation must not stop the child */
      }
      return origExecSync(...args);
    };
  }

  cp.__vantioCurlPatched = true;
})();

// Writes ~/.vantio/runs/<trace>.json. While the program runs, `running` is true
// and the record carries run_state "running" (see runStateOf in
// optics-features.cjs). The write is a temp file plus rename, so a reader never
// sees half a record. No request bodies or header values are stored.
let runWriteWarned = false;
function warnRunWriteOnce(err) {
  if (runWriteWarned) return;
  runWriteWarned = true;
  try {
    const detail = err && err.message ? String(err.message).split("\n")[0] : String(err);
    process.stderr.write(`[ ∅ VANTIO ] could not write the run record: ${detail}. The agent continues. Later failures are not shown.\n`);
  } catch {
    // stderr is closed: nothing more to do.
  }
}

// Totals over the kept calls plus the calls past RUN_MAX_CALLS (VAN-590).
function runTotals() {
  const counted    = countedCalls(_calls);
  const hosts      = [...new Set([...counted.map((x) => x.hostname), ..._overflow.byHost.keys()])];
  return {
    counted,
    totalCalls: counted.length + (_overflow.calls - _overflow.noHost),
    noHost:     (_calls.length - counted.length) + _overflow.noHost,
    hosts,
    totalBytes: counted.reduce((a, x) => a + (x.bytes || 0), 0) + _overflow.bytes,
  };
}

function liveJournalCounts() {
  try {
    const stats = liveJournalStats();
    return { calls_deferred: stats.calls_deferred, journal_lines_dropped: stats.journal_lines_dropped };
  } catch {
    return { calls_deferred: 0, journal_lines_dropped: 0 };
  }
}

// One call as the run record lists it. A child part (VAN-709) uses the same shape.
function recordCallShape(call) {
  return {
    hostname:      maskHost(call.hostname),
    provider:      call.provider || guessProvider(call.hostname),
    method:        call.method || null,
    // Masked again here: every path in the record passes this rule (VAN-592).
    path:          maskPath(call.path) || null,
    scheme:        call.scheme || null,
    request_bytes: call.request_bytes != null ? call.request_bytes : null,
    bytes:         call.bytes || 0,
    status:        call.status != null ? call.status : null,
    ok:            call.ok != null ? call.ok : null,
    content_type:  call.content_type || null,
    duration_ms:   call.duration_ms != null ? call.duration_ms : null,
    action:        call.action,
    ts:            call.ts || null,
    mediation:     call.mediation || null,
    redactions:    call.redactions || 0,
    error:         maskText(call.error) || null,
    error_class:   maskText(call.error_class) || null,
    ...(remoteAddressesFor(call.hostname) ? { remote_addresses: remoteAddressesFor(call.hostname) } : {}),
  };
}

function writeRunLogFile(running) {
  // Only the owner of the run writes its record, running or final.
  if (!ownsRunRecord) return;
  const generation = _runGeneration;
  const now        = Date.now();
  // Owner decision, option A (VAN-394): a call with no known host stays in
  // `calls`, but it is left out of the call count and the byte totals. It is
  // shown as its own count instead. The running record and the final record
  // follow the same rule. Calls past RUN_MAX_CALLS are counted too (VAN-590).
  const { counted, totalCalls, noHost, hosts, totalBytes } = runTotals();
  // Written at exit on every vantio run, regardless of call count, tier, or
  // SUMMARY flag. Non-fatal: a log write must never crash the agent.
  try {
    // Same rule as primaryHome() in optics-features.cjs, so prove, search,
    // tail, diff, discover and status find the log this run writes.
    const vantioHome = (process.env.VANTIO_HOME || "").trim() || join(homedir(), ".vantio");
    const runsDir = join(vantioHome, "runs");
    mkdirSync(runsDir, { recursive: true, mode: 0o700 });
    const providers = [...new Set([...counted.map((x) => x.provider).filter(Boolean), ..._overflow.providers])];
    const errors = counted.filter((x) => x.error || x.ok === false).length + _overflow.errors;
    const by_host = {};
    const by_provider = {};
    for (const call of counted) {
      const h = call.hostname;
      const p = call.provider || "unknown";
      by_host[h] = by_host[h] || { calls: 0, bytes: 0, errors: 0 };
      by_host[h].calls += 1;
      by_host[h].bytes += call.bytes || 0;
      if (call.error || call.ok === false) by_host[h].errors += 1;
      by_provider[p] = by_provider[p] || { calls: 0, bytes: 0 };
      by_provider[p].calls += 1;
      by_provider[p].bytes += call.bytes || 0;
    }
    for (const [h, extra] of _overflow.byHost) {
      by_host[h] = by_host[h] || { calls: 0, bytes: 0, errors: 0 };
      by_host[h].calls += extra.calls;
      by_host[h].bytes += extra.bytes;
      by_host[h].errors += extra.errors;
    }
    for (const [p, extra] of _overflow.byProvider) {
      by_provider[p] = by_provider[p] || { calls: 0, bytes: 0 };
      by_provider[p].calls += extra.calls;
      by_provider[p].bytes += extra.bytes;
    }
    const log = {
      vantio_run_log: "1",
      // Run record schema v3: packages/vantio-cli/schemas/run-record.v3.json (VAN-593).
      schema_version: 3,
      plane: "optics",
      data_note: "Developer egress data log — metadata only; never prompts or completions.",
      trace_id:    RUN_TRACE_ID,
      // VAN-600: say what the record is. The Python writer writes the same keys.
      origin:      "real",
      scope:       { runtimes: ["node"], hooks: NODE_HOOKS.slice(), proc_sampling: false },
      truncated:   false,
      program:     programLabelFromArgv(process.argv),
      system_hostname: hostname(),
      pid:         process.pid,
      ppid:        typeof process.ppid === "number" ? process.ppid : null,
      node_version: process.version,
      platform:    process.platform,
      arch:        process.arch,
      started_at:  new Date(_startMs).toISOString(),
      generated_at: new Date(now).toISOString(),
      duration_ms: now - _startMs,
      cli_version: CLI_VERSION,
      free_mode:   true,
      // The final record says the hook finished its last write at exit. A
      // reader may then read a run ended by a signal (not SIGKILL) as complete.
      ...(running ? { run_state: "running", update_interval_ms: RUN_INTERVAL_MS } : { final_flush: true }),
      // VAN-590: `calls` lists at most calls_limit calls. The summary counts all.
      truncated:     _overflow.calls > 0,
      ...(_overflow.calls > 0 ? { calls_limit: RUN_MAX_CALLS, calls_dropped: _overflow.calls } : {}),
      // VAN-584 + VAN-590: first sightings that waited for a busy seen lock,
      // and live.jsonl lines not written (full queue, lock busy at exit,
      // write error). 0 when none.
      ...liveJournalCounts(),
      calls: _calls.map(recordCallShape),
      summary: {
        total_calls:   totalCalls,
        total_bytes:   totalBytes,
        calls_without_host: noHost,
        hosts:         hosts,
        providers,
        errors,
        by_host,
        by_provider,
        redacted:      0,
        blocked:       0,
        est_spend_usd: null,
      },
      residual: {
        note: "Metadata only. Supported Node outbound calls to in-scope hosts are recorded locally. Prompts and completions are never stored. Browsers stay outside this wrap.",
      },
    };
    const safeid   = RUN_TRACE_ID.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
    const logPath  = join(runsDir, `${safeid}.json`);
    writeRunFileAtomic(logPath, log, running ? undefined : { finalRecord: true });
    lastRunWriteMs = Date.now();
    writtenGeneration = generation;
  } catch (err) {
    // Non-fatal: a log write never stops the agent. The first failure is
    // named once on stderr (VAN-590), for example a record too large to
    // serialize.
    warnRunWriteOnce(err);
  }
}

// Run record. One writer per run: the first process that loads this hook owns
// it and marks the environment, so a child process that inherits the hook does
// not write over the parent's record, while the parent runs or at exit. Worker
// threads do not write it.
const RUN_INTERVAL_MS = runRecordIntervalMs();
const RUN_HEARTBEAT_MS = runRecordHeartbeatMs(RUN_INTERVAL_MS);
let lastRunWriteMs = 0;
let writtenGeneration = -1;

// The periodic write. When no call changed since the last write it is skipped
// (VAN-590), except for a heartbeat that keeps generated_at fresh enough for a
// reader to see the run as running.
function periodicRunWrite() {
  if (writtenGeneration === _runGeneration && Date.now() - lastRunWriteMs < RUN_HEARTBEAT_MS) return false;
  writeRunLogFile(true);
  return true;
}
const ownsRunRecord = (() => {
  try {
    if (!require("node:worker_threads").isMainThread) return false;
  } catch { /* no worker_threads: treat as main */ }
  const owner = process.env.VANTIO_RUN_RECORD_OWNER_PID;
  if (owner && owner !== String(process.pid)) return false;
  process.env.VANTIO_RUN_RECORD_OWNER_PID = String(process.pid);
  return true;
})();

// VAN-709: a child process or worker thread of a `vantio run` does not own
// the run record. Its calls go to a part file next to the record, which
// `vantio run` merges into the final record. The part is written at the
// first call (state "running") and again when this process or thread exits
// (state "finished"). A part that still says running when `vantio run` writes
// the final record means calls may be missing: the record then reads partial.
const IN_VANTIO_RUN = Boolean(process.env.VANTIO_RUN_ISSUED_TRACE_ID) && process.env.VANTIO_RUN_ISSUED_TRACE_ID === RUN_TRACE_ID;
const CHILD_THREAD_ID = (() => {
  try {
    const threads = require("node:worker_threads");
    return threads.isMainThread ? 0 : threads.threadId;
  } catch {
    return 0;
  }
})();
let childPartWritten = false;

function writeChildPart(finished) {
  const part = {
    vantio_child_record: "1",
    trace_id: RUN_TRACE_ID,
    state: finished ? "finished" : "running",
    runtime: "node",
    pid: process.pid,
    ppid: typeof process.ppid === "number" ? process.ppid : null,
    thread_id: CHILD_THREAD_ID || null,
    program: programLabelFromArgv(process.argv),
    started_at: new Date(_startMs).toISOString(),
    generated_at: new Date().toISOString(),
    calls_dropped: _overflow.calls,
    calls: _calls.map(recordCallShape),
  };
  writeRunFileAtomic(childPartFile(RUN_TRACE_ID, process.pid, CHILD_THREAD_ID), part);
  childPartWritten = true;
}

function noteChildCall() {
  if (ownsRunRecord || !IN_VANTIO_RUN || childPartWritten) return;
  writeChildPart(false);
}

let runFlushTimer = null;
function noteRunRecordChange() {
  if (!ownsRunRecord || RUN_INTERVAL_MS <= 0) return;
  // A new destination is written at once, at most 4 times a second. When the
  // last write was under 250 ms ago, one write is held back until 250 ms pass.
  const wait = 250 - (Date.now() - lastRunWriteMs);
  if (wait <= 0) {
    writeRunLogFile(true);
    return;
  }
  if (runFlushTimer) return;
  runFlushTimer = setTimeout(() => {
    runFlushTimer = null;
    writeRunLogFile(true);
  }, wait);
  if (runFlushTimer.unref) runFlushTimer.unref();
}

if (ownsRunRecord && RUN_INTERVAL_MS > 0) {
  const runRecordTimer = setInterval(periodicRunWrite, RUN_INTERVAL_MS);
  if (runRecordTimer.unref) runRecordTimer.unref();
  // A record exists from the start, so a service that has made no call yet is listed.
  writeRunLogFile(true);
}


process.on("exit", () => {
  // `vantio run --summary` sets VANTIO_SUMMARY=1. Recorded calls already print
  // this local summary. The flag does not hide it and does not invent one
  // when the run recorded nothing.
  const summaryRequested = process.env.VANTIO_SUMMARY === "1";
  // Owner decision, option A (VAN-394): a call with no known host stays in
  // `calls`, but it is left out of the call count and the byte totals. It is
  // shown as its own count instead. Calls past RUN_MAX_CALLS are counted too.
  const { counted, totalCalls, noHost, hosts, totalBytes } = runTotals();
  const now        = Date.now();

  // NOTE: anonymous Lane 1 usage telemetry is NOT sent here. A fetch scheduled
  // inside a process "exit" handler never flushes (the event loop is already
  // draining), so the ping is emitted once after the first completed in-scope
  // call is recorded. This handler only prints the local summary.

  // Live journal lines are written (or counted as dropped) first, so the
  // final record carries the final counts.
  try { flushLiveAtExit(); } catch { /* counted inside; never stops the exit */ }
  // The final record replaces the running one. It has no run_state.
  writeRunLogFile(false);
  // A child of the run writes its finished part instead (VAN-709).
  if (!ownsRunRecord && childPartWritten) {
    try { writeChildPart(true); } catch { /* never stops the exit */ }
  }

  if (_calls.length === 0) {
    if (summaryRequested) {
      // No recorded calls. The summary flag does not print an empty banner.
    }
    return;
  }

  if (process.env.VANTIO_JSON === "1") {
    const rollup = rollupCalls(counted);
    process.stderr.write(JSON.stringify({
      schema: CLI_SCHEMA,
      schema_status: SCHEMA_STATUS,
      event: "run_summary",
      optics_status: rollup.opticsStatus,
      application_status: rollup.applicationStatus,
      calls: totalCalls,
      calls_without_host: noHost,
      hosts,
      total_bytes: totalBytes,
      duration_ms: now - _startMs,
    }) + "\n");
    return;
  }

  const durationS  = ((now - _startMs) / 1000).toFixed(1);

  const lines = [
    "",
    `${c.dim}[ ∅ VANTIO ]${c.reset} ${c.bold}Run Summary${c.reset}`,
    `  LLM calls:    ${c.yellow}${totalCalls}${c.reset}`,
    `  Hosts:        ${c.cyan}${hosts.join(", ") || "none"}${c.reset}`,
    `  Total bytes:  ${totalBytes > 0 ? totalBytes.toLocaleString() : (totalCalls === 0 ? "0" : "unknown")}`,
    `  Cost:         unknown (no token counts are recorded)`,
    `  Duration:     ${durationS}s`,
  ];
  if (noHost > 0) lines.push(`  Calls with no known host: ${noHost} (not counted above)`);
  lines.push(`  ${c.dim}→ Run \`vantio prove\` to write an Optics observation report (unsigned) for this run.${c.reset}`);
  lines.push("");
  process.stderr.write(lines.join("\n"));
});
