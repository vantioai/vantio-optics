"use strict";

// Coverage map, new-destination flags, and monitoring export for local Optics records.
// Prompts, completions, bodies, headers, and query strings are not fields here.

const { createHash, randomBytes } = require("node:crypto");
const { homedir, hostname: osHostname, platform: osPlatform } = require("node:os");
const {
  appendFileSync,
  closeSync,
  constants: fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const { constants: bufferConstants } = require("node:buffer");
const { basename, dirname, join } = require("node:path");
const { request: httpRequest } = require("node:http");
const { request: httpsRequest } = require("node:https");
const dgram = require("node:dgram");
const net = require("node:net");
const { parseArgs } = require("node:util");

const { SCHEMA_STATUS, countedCalls, hasNoHostField, normalizeHttpStatus, parseArgsErrorLine, withSchema } = require("./optics-cx.cjs");
const { LLM_HOSTS, catalogInScope } = require("./llm-hosts.cjs");
const { canonicalIp, discoverUncovered } = require("./optics-proc.cjs");
const { deliverOtlpGrpc, grpcOrigin } = require("./optics-otlp-grpc.cjs");
const { isSpanId, isTraceId, parseTraceparent, randomSpanId, randomTraceId } = require("./optics-trace-context.cjs");
const semconv = require("./optics-otel-semconv.cjs");
const { maskLiveEvent, maskMcpRecord, maskRunLog, maskStoredPath, maskText } = require("./optics-mask.cjs");
const { RUN_RECORD_SCHEMA_VERSION, classifyRunRecord, isReadable, skippedLine } = require("./run-record.cjs");

let CLI_VERSION = null;
try {
  CLI_VERSION = require("../package.json").version || null;
} catch { /* version unknown: cli_version is null */ }
const { splitByOrigin } = require("./optics-origin.cjs");

const COVERAGE_SCHEMA = "vantio.optics.coverage.v1";
const ALLOWLIST_SCHEMA = "vantio.optics.allowlist.v1";
const SEEN_SCHEMA = "vantio.optics.seen_destinations.v1";
// v2 (VAN-588): `destination` is `host`, and a recorded call's optics_status
// is SUCCESS, as in every other command. Only export output uses this.
const EXPORT_SCHEMA = "vantio.optics.export.v2";
const ALERT_SCHEMA = "vantio.optics.new_destination.v1";
const LIVE_SCHEMA = "vantio.optics.live.v1";
const LIVE_BUFFER_MAX = 1000;
// live.jsonl is renamed to live.jsonl.1 once it reaches this size (VAN-590).
// VANTIO_LIVE_JOURNAL_MAX_BYTES changes it. One older file is kept.
const LIVE_JOURNAL_MAX_BYTES_DEFAULT = 64 * 1024 * 1024;
const LIVE_JOURNAL_MAX_BYTES_MIN = 4096;

// VAN-516 (#58): a demo run is not real history. It is known by the program
// name `vantio demo` writes and by its one demo host. `demo: true` alone does
// not count: a local writer can set that flag on a real run. This is the rule
// from #58; coverage, destinations and export use it too (VAN-590).
const DEMO_PROGRAM = "vantio-demo";
const DEMO_HOST = "optics-demo.invalid";

function isDemoRun(log) {
  if (!log || typeof log !== "object") return false;
  if (log.program !== DEMO_PROGRAM || !Array.isArray(log.calls) || log.calls.length === 0) return false;
  return log.calls.every((c) => c && c.hostname === DEMO_HOST);
}

const SINCE_VALUES = new Set(["all", "24h", "7d", "30d"]);
const ALLOWLIST_KEYS = new Set(["schema", "destinations", "mcp_tools", "alert_on_allowlist"]);
const SPAWN_TOOLS = Object.freeze({
  node_curl: "curl",
  node_wget: "wget",
  node_httpie: "httpie",
  node_aria2c: "aria2c",
  python_curl: "curl",
  python_wget: "wget",
  python_httpie: "httpie",
  python_aria2c: "aria2c",
});

const NOT_COVERED = Object.freeze([
  {
    id: "unwrapped_process",
    summary: "A process outside the wrap is marked not covered when the local process table shows it.",
  },
  {
    id: "browser",
    summary: "Browser paths stay outside this wrap.",
  },
  {
    id: "not_intercepted",
    summary: "A socket missed between samples, and a call on a process outside this wrap, is not recorded.",
  },
  {
    id: "other_machines",
    summary: "This command reads records on this system. It does not connect to other machines.",
  },
]);

const COVERAGE_HELP = `\
vantio coverage — processes and connections recorded on this system

Prints the processes and connections in the local Optics records (supported
calls only: what an Optics hook or /proc sampling recorded), and
whether each path is on the allowlist a person wrote. Paths on that list
are under authority. Paths that were seen and are not on the list are
outside authority. On Linux, the local process table and sockets are read
and a process outside the wrap is marked not covered. The read is local
and does not change the process.

The map is this system. A record that stored another hostname is shown
under that name. This command does not connect to other machines.

Prompts and completions are never stored.

Usage:
  vantio coverage [options]

Options:
  --since=all|24h|7d|30d   Window (default: all)
  --allowlist=<file>       Allowlist JSON. Default: ~/.vantio/allowlist.json when that file exists
  --json                   Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  --include-demo           Also read runs written by vantio demo (left out by default)
  -h, --help               Show this help

Exit status: 0 completed, including an empty result. 1 bad arguments, or an allowlist or other named file that cannot be read or parsed. 2 completed, but one or more run files could not be read or parsed and were skipped, one stderr line each.

Examples:
  vantio coverage
  vantio coverage --json
  vantio coverage --allowlist=./allowlist.json --since=7d
`;

const DESTINATIONS_HELP = `\
vantio destinations — flag a destination the first time a program connects to it

Reads local Optics records in time order. The first connection from a
program to a destination is flagged New destination, unless that
destination is on the allowlist. A later connection to the same
destination by the same program is not flagged again.

The memory is seen-destinations.json under VANTIO_HOME when that is set,
otherwise ~/.vantio. The first full run flags every destination that is
not on the allowlist. --since does not forget an older connection: a
destination used before the window is not flagged again. Set
alert_on_allowlist to true to flag an approved destination the first
time as well.

Prompts and completions are never stored. This command does not stop the call.

Usage:
  vantio destinations [options]

Options:
  --since=all|24h|7d|30d   Which new flags to report (default: all). The first-seen check still uses every local record.
  --allowlist=<file>       Allowlist JSON. Default: ~/.vantio/allowlist.json when that file exists
  --dry-run                Print flags and do not write the seen-destination file
  --json                   Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  --include-demo           Also read runs written by vantio demo (left out by default)
  -h, --help               Show this help

Exit status: 0 completed, including no new destination. 1 bad arguments, or an allowlist or other named file that cannot be read or parsed. 2 completed, but one or more run files could not be read or parsed and were skipped, one stderr line each.

Examples:
  vantio destinations
  vantio destinations --json
  vantio destinations --allowlist=./allowlist.json --dry-run
`;

const EXPORT_HELP = `\
vantio export — send recorded events to a tool you already run

Sends projected Optics events. Choose one or more destinations:

  --otlp=<base>            OTLP/HTTP JSON. POSTs /v1/traces, /v1/metrics, and /v1/logs
  --otlp-grpc=<url>        OTLP unary gRPC over HTTP/2. grpc:// is plaintext loopback
  --jsonl=<file|->         One JSON object per line
  --syslog=<file|-|url>    RFC 5424 lines. url is udp://host:port or tcp://host:port
  --webhook=<url>          POST a JSON envelope
  --follow                 Stream live events as they are recorded. Retries with backoff.

Plaintext http and grpc are accepted only for loopback. https and grpcs are
used for other hosts. Optics does not start a collector. --follow keeps a
bounded buffer and retries a failed send. A one-shot export still exits
non-zero when a destination does not accept the batch.

OTLP sends one span per recorded call. Each run is one trace with a root span,
and its calls are child spans. A run recorded by this version has random W3C
trace and span ids. A valid TRACEPARENT in the run's environment, or a valid
traceparent header on the call, is reused, so the spans join the app's trace.
An older record gets ids derived from its Optics trace id. The Optics trace id
is kept as vantio.trace_id. Attributes follow the OpenTelemetry GenAI and MCP
conventions, which are still in Development upstream.

Every event is marked verified: false (OTLP: vantio.verified=false), with
verification "unsigned", or "unverifiable" when it carries a signature that
this CLI cannot check. Treat exported events as unverified records.

Prompts and completions are never stored. Query strings are dropped.
A new destination flagged by the same rules as vantio destinations is included.
The seen-destination file is written only after every destination accepts the batch.

VANTIO_EXPORT_WEBHOOK_TOKEN, when set, is sent as a bearer token on the webhook.
The CLI does not print that value.

Usage:
  vantio export [options]

Options:
  --since=all|24h|7d|30d   Records to send (default: all)
  --allowlist=<file>       Same allowlist as vantio coverage and vantio destinations
  --dry-run                Build the batch and do not connect or write
  --json                   Unstable JSON summary on stdout
  --include-demo           Also send runs written by vantio demo (left out by default)
  --include-unknown        Also send runs whose origin is unknown (left out by default)
  -h, --help               Show this help

--json cannot be combined with --jsonl=- or --syslog=-.

A run record whose origin is not demo or real (for example, one written
before records carried an origin) is unknown. It is not read as real traffic,
and export leaves it out unless --include-unknown is given. --follow applies
the same rule to each live event and names what it left out on stderr.

Exit status: 0 when every selected destination accepted the batch, including an empty batch that is not sent. 1 bad arguments, an unreadable named file, or a destination that did not accept the batch. 2 the batch was accepted, but one or more run files could not be read or parsed and were skipped, one stderr line each.

Examples:
  vantio export --otlp=http://127.0.0.1:4318
  vantio export --jsonl=./optics.jsonl --syslog=udp://127.0.0.1:514
  vantio export --webhook=https://collector.example/optics
`;

function detailOf(err) {
  if (!err) return "failed";
  const message = err.message ? String(err.message) : String(err);
  return message.split("\n")[0] || "failed";
}

function fail(command, message) {
  process.stderr.write(`vantio ${command}: ${message}\n`);
  process.exit(1);
}

function parseArgsSafe(command, config) {
  try {
    return parseArgs(config);
  } catch (err) {
    fail(command, parseArgsErrorLine(command, err, config.options));
  }
  return { values: {}, positionals: [] };
}

function configHome() {
  return join(homedir(), ".vantio");
}

function primaryHome() {
  const extra = process.env.VANTIO_HOME;
  if (typeof extra === "string" && extra.trim()) return extra.trim();
  return configHome();
}

function dataRoots(env) {
  const home = configHome();
  const roots = [home];
  const raw = env && typeof env.VANTIO_HOME === "string" ? env.VANTIO_HOME : "";
  const extra = raw.trim();
  if (extra && extra !== home) roots.push(extra);
  return roots;
}

function programLabelFromArgv(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const interp = String(args[0] || "unknown").split(/[\\/]/).pop().replace(/\.exe$/i, "") || "unknown";
  const skipValue = new Set(["-e", "--eval", "-c", "--command"]);
  for (let i = 1; i < args.length; i += 1) {
    const part = String(args[i] || "");
    if (part === "-m" || part === "--module") {
      const name = String(args[i + 1] || "").split(/[\\/]/).pop();
      return name || interp;
    }
    if (skipValue.has(part)) {
      i += 1;
      continue;
    }
    if (!part || part.startsWith("-")) continue;
    const base = part.split(/[\\/]/).pop();
    if (base) return base;
  }
  return interp;
}

function cleanToken(value, max) {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > max || /[\r\n]/.test(text)) return null;
  return text;
}

function normalizeHost(value) {
  if (typeof value !== "string") return null;
  let host = value.trim();
  if (!host || host.length > 512) return null;
  if (host.includes("://") || host.includes("/") || host.includes("?") || host.includes("#") || host.includes("@")) {
    try {
      const parsed = new URL(host.includes("://") ? host : `https://${host}`);
      host = parsed.hostname;
    } catch {
      return null;
    }
  }
  host = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host || host.length > 253 || /[\s/?#]/.test(host)) return null;
  return host;
}

function stripPath(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  // Masked by pattern; a path that cannot be handled safely is omitted (VAN-592).
  return maskStoredPath(value) || null;
}

function cleanBytes(value) {
  const number = typeof value === "number" ? value : null;
  if (number == null || !Number.isFinite(number) || number < 0) return null;
  return Math.trunc(number);
}

function callBytes(call) {
  if (!call || typeof call !== "object") return null;
  if (call.bytes != null) return cleanBytes(call.bytes);
  if (call.bytes_observed != null) return cleanBytes(call.bytes_observed);
  return null;
}

function programFromLog(log) {
  const named = cleanToken(log && log.program, 256);
  if (named) return named;
  if (log && log.runtime === "python") return "python";
  if (log && log.node_version) return "node";
  return "unknown";
}

function cutoffFromSince(since, now) {
  if (!SINCE_VALUES.has(since)) return { error: `invalid --since value '${since}'. Use all, 24h, 7d, or 30d.` };
  if (since === "all") return { cutoff: null };
  const count = Number(since.slice(0, -1));
  const unit = since.endsWith("h") ? 3600000 : 86400000;
  return { cutoff: now - count * unit };
}

function inWindow(time, cutoff) {
  if (cutoff == null) return true;
  const parsed = Date.parse(time || "");
  if (!Number.isFinite(parsed)) return false;
  return parsed >= cutoff;
}

function emptyAllowlist() {
  return {
    schema: ALLOWLIST_SCHEMA,
    destinations: [],
    mcpTools: [],
    alertOnAllowlist: false,
  };
}

function parseAllowlistEntry(value, field) {
  if (typeof value === "string") {
    const destination = field === "destinations" ? normalizeHost(value) : cleanToken(value, 128);
    if (!destination) return { error: `${field} entry is empty or not a host or tool name` };
    if (field === "destinations" && destination === "*") return { error: "destination '*' is not an allowlist entry" };
    return { entry: { destination, alert: null } };
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: `${field} entry must be a string or an object` };
  }
  const raw = field === "destinations" ? value.destination : value.name;
  const destination = field === "destinations" ? normalizeHost(raw) : cleanToken(raw, 128);
  if (!destination) return { error: `${field} entry needs a ${field === "destinations" ? "destination" : "name"}` };
  if (value.alert != null && typeof value.alert !== "boolean") return { error: `${field} alert must be true or false` };
  const keys = Object.keys(value);
  const allowed = field === "destinations" ? new Set(["destination", "alert"]) : new Set(["name", "alert"]);
  for (const key of keys) {
    if (!allowed.has(key)) return { error: `${field} entry has unknown field '${key}'` };
  }
  return { entry: { destination, alert: value.alert == null ? null : value.alert } };
}

function parseAllowlist(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { error: "allowlist must be a JSON object" };
  }
  for (const key of Object.keys(value)) {
    if (!ALLOWLIST_KEYS.has(key)) return { error: `unknown field '${key}'` };
  }
  if (value.schema != null && value.schema !== ALLOWLIST_SCHEMA) {
    return { error: `schema must be ${ALLOWLIST_SCHEMA}` };
  }
  if (value.alert_on_allowlist != null && typeof value.alert_on_allowlist !== "boolean") {
    return { error: "alert_on_allowlist must be true or false" };
  }
  const allowlist = emptyAllowlist();
  allowlist.alertOnAllowlist = value.alert_on_allowlist === true;
  for (const field of ["destinations", "mcp_tools"]) {
    const list = value[field];
    if (list == null) continue;
    if (!Array.isArray(list)) return { error: `${field} must be an array` };
    for (const item of list) {
      const parsed = parseAllowlistEntry(item, field);
      if (parsed.error) return parsed;
      if (field === "destinations") allowlist.destinations.push(parsed.entry);
      else allowlist.mcpTools.push(parsed.entry);
    }
  }
  return { allowlist };
}

// Largest record file a reader accepts. It is the longest string Node can
// hold, so no file that could be read before is refused now.
const RECORD_FILE_MAX_BYTES = bufferConstants.MAX_STRING_LENGTH;

function fileError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Read a record file without hanging or running out of memory on hostile input.
// It opens only a regular file. With nofollow it refuses a symlink. O_NONBLOCK
// keeps a FIFO from blocking the open; the type check then refuses it.
// A path the operator named (explicit) may be any readable file, such as a
// pipe, but it is still read only up to the size cap.
function readRecordFile(path, options) {
  const opts = options || {};
  const maxBytes = opts.maxBytes || RECORD_FILE_MAX_BYTES;
  if (opts.nofollow && lstatSync(path).isSymbolicLink()) {
    throw fileError("ELOOP", "is a symbolic link");
  }
  const flags = fsConstants.O_RDONLY
    | (opts.explicit ? 0 : (fsConstants.O_NONBLOCK || 0))
    | (opts.nofollow ? (fsConstants.O_NOFOLLOW || 0) : 0);
  const fd = openSync(path, flags);
  try {
    const info = fstatSync(fd);
    if (!opts.explicit && !info.isFile()) throw fileError("EFTYPE", "is not a regular file");
    if (info.isFile() && info.size > maxBytes) throw fileError("EFBIG", `is larger than ${maxBytes} bytes`);
    const chunks = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(Math.min(1 << 20, maxBytes - total + 1));
      const read = readSync(fd, chunk, 0, chunk.length, null);
      if (read === 0) break;
      total += read;
      if (total > maxBytes) throw fileError("EFBIG", `is larger than ${maxBytes} bytes`);
      chunks.push(read === chunk.length ? chunk : chunk.subarray(0, read));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

function readJsonObject(path, options) {
  let text;
  try {
    text = readRecordFile(path, options);
  } catch (err) {
    return { error: err, missing: err && err.code === "ENOENT" };
  }
  try {
    // A run record from before VAN-592 is masked on read.
    return { json: maskRunLog(JSON.parse(text)) };
  } catch (err) {
    return { error: err, corrupt: true };
  }
}

function allowlistCandidates(explicitPath) {
  if (explicitPath) return [explicitPath];
  const paths = [join(primaryHome(), "allowlist.json")];
  const fallback = join(configHome(), "allowlist.json");
  if (!paths.includes(fallback)) paths.push(fallback);
  return paths;
}

function loadAllowlist(explicitPath) {
  const paths = allowlistCandidates(explicitPath);
  let sawMissing = true;
  for (const path of paths) {
    const loaded = readJsonObject(path, { explicit: Boolean(explicitPath) });
    if (loaded.missing) continue;
    sawMissing = false;
    if (loaded.error) return { error: `could not read allowlist ${path}: ${detailOf(loaded.error)}` };
    const parsed = parseAllowlist(loaded.json);
    if (parsed.error) return { error: `allowlist ${path}: ${parsed.error}` };
    return { allowlist: parsed.allowlist, path };
  }
  if (explicitPath && sawMissing) return { error: `allowlist file not found: ${explicitPath}` };
  return { allowlist: emptyAllowlist(), path: null };
}

function matchPattern(value, entry) {
  const pattern = entry.destination;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    if (!value.endsWith(suffix) || value.length <= suffix.length) return false;
    const label = value.slice(0, -suffix.length);
    return label.length > 0 && !label.includes(".");
  }
  return value === pattern;
}

function matchAllowlist(observation, allowlist) {
  if (!allowlist || !observation) return null;
  if (observation.kind === "mcp_tool") {
    return allowlist.mcpTools.find((entry) => entry.destination === observation.destination) || null;
  }
  const host = observation.destination;
  return allowlist.destinations.find((entry) => matchPattern(host, entry)) || null;
}

function entryAlerts(entry, alertOnAllowlist) {
  if (entry && typeof entry.alert === "boolean") return entry.alert;
  return alertOnAllowlist === true;
}

function readMachineId() {
  try {
    const text = readFileSync("/etc/machine-id", "utf8").trim();
    return /^[a-f0-9]{32}$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

// A run record that does not match its schema, or is from a newer schema, is
// left out and listed in `skipped` with its reason (VAN-593).
function listRunLogs(roots) {
  const logs = [];
  const skipped = [];
  const seen = new Set();
  for (const root of roots) {
    const dir = join(root, "runs");
    let names;
    try {
      names = readdirSync(dir);
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      return { error: `could not read ${dir}: ${detailOf(err)}` };
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const path = join(dir, name);
      if (seen.has(path)) continue;
      seen.add(path);
      const loaded = readJsonObject(path, { nofollow: true });
      if (loaded.error) {
        // VAN-404: one unreadable or cut-short record is skipped with one
        // line; the other records are still read.
        skipped.push({ path, kind: skipUnreadable(`could not read the file (${detailOf(loaded.error)})`) });
        continue;
      }
      const log = loaded.json;
      const kind = classifyRunRecord(log);
      if (kind.kind !== "other" && !isReadable(kind)) {
        // Any skipped record sets exit 2 (VAN-404, Zach Dec 3).
        if (!process.exitCode) process.exitCode = EXIT_SKIPPED;
        skipped.push({ path, kind });
        continue;
      }
      if (!log || log.vantio_run_log !== "1" || !Array.isArray(log.calls)) continue;
      logs.push(log);
    }
  }
  return { logs, skipped };
}

// VAN-583: the observe label WOULD_BLOCK was renamed WOULD_FLAG. A record
// written before the rename reads as WOULD_FLAG.
function normalizeMcpRecord(record) {
  if (!record || !record.decision || record.decision.action !== "WOULD_BLOCK") return record;
  return { ...record, decision: { ...record.decision, action: "WOULD_FLAG" } };
}

// VAN-404 (owner decision, option 3): a record that could not be read is
// skipped with one stderr line, the other records are still read, and the
// command exits 2.
const EXIT_SKIPPED = 2;

function skipUnreadable(reason) {
  if (!process.exitCode) process.exitCode = EXIT_SKIPPED;
  return { kind: "unreadable", reason };
}

function listMcpRecords(roots) {
  const records = [];
  const skipped = [];
  const seen = new Set();
  for (const root of roots) {
    const path = join(root, "mcp-observations.jsonl");
    if (seen.has(path)) continue;
    seen.add(path);
    let text;
    try {
      text = readRecordFile(path, { nofollow: true });
    } catch (err) {
      if (err && err.code === "ENOENT") continue;
      return { error: `could not read ${path}: ${detailOf(err)}` };
    }
    const lines = text.split(/\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (!lines[i].trim()) continue;
      let json;
      try {
        json = JSON.parse(lines[i]);
      } catch (err) {
        // A line cut short (VAN-404) is skipped; the other lines are read.
        skipped.push({ path: `${path}:${i + 1}`, kind: skipUnreadable(`could not read the line (${detailOf(err)})`) });
        continue;
      }
      if (json && json.schema === "vantio.mcp_observation.v1") records.push(maskMcpRecord(normalizeMcpRecord(json)));
    }
  }
  return { records, skipped };
}

function observationFromCall(log, call, seq, localHost) {
  const destination = normalizeHost(call && call.hostname);
  const time = cleanToken(call && call.ts, 64) || cleanToken(log.generated_at, 64) || cleanToken(log.started_at, 64);
  const callPid = Number.isInteger(call && call.pid) ? call.pid : null;
  const program = cleanToken(call && call.program, 256) || programFromLog(log);
  const pid = callPid != null ? callPid : (Number.isInteger(log.pid) ? log.pid : null);
  const ppid = callPid != null
    ? (Number.isInteger(call && call.ppid) ? call.ppid : null)
    : (Number.isInteger(log.ppid) ? log.ppid : null);
  return {
    seq,
    kind: "connection",
    program,
    pid,
    ppid,
    trace_id: cleanToken(log.trace_id, 128),
    started_at: cleanToken(log.started_at, 64),
    system_hostname: cleanToken(log.system_hostname, 253) || localHost,
    host_recorded: Boolean(cleanToken(log.system_hostname, 253)),
    runtime: cleanToken(log.runtime, 32) || (log.node_version ? "node" : null),
    destination: destination || "unknown",
    display: destination || "unknown",
    // VAN-394: a call with no known host is listed as a connection, but it
    // gets no destination row and is left out of the connection count. A log
    // from before option A is read as main read it: the call is `unknown`.
    no_host: !destination && hasNoHostField(log),
    method: cleanToken(call && call.method, 16),
    path: stripPath(call && call.path),
    bytes: callBytes(call),
    http_status: normalizeHttpStatus(call && (call.status != null ? call.status : call.httpStatus)),
    time,
    mediation: cleanToken(call && call.mediation, 64),
    provider: cleanToken(call && call.provider, 64),
    scheme: cleanToken(call && call.scheme, 16),
    port: Number.isInteger(call && call.port) && call.port > 0 && call.port < 65536 ? call.port : null,
    otel: otelFromRecord(log, call),
    // VAN-598: only whether the call carried a signature. The value is not kept.
    has_signature: hasSignatureValue(call && call.signature) ? true : undefined,
  };
}

// VAN-594: W3C ids written by the interceptor. Each id is kept only when it is
// valid hex of the right width and not all zeros. A record from before this
// change has none, and the export derives ids for it as before.
function otelFromRecord(log, call) {
  const run = log && typeof log.otel === "object" && log.otel ? log.otel : {};
  const parent = call && typeof call.otel_parent === "object" && call.otel_parent ? call.otel_parent : {};
  const header = isTraceId(parent.trace_id) && isSpanId(parent.span_id)
    ? { trace_id: parent.trace_id, span_id: parent.span_id }
    : null;
  return {
    run_trace_id: isTraceId(run.trace_id) ? run.trace_id : null,
    run_span_id: isSpanId(run.span_id) ? run.span_id : null,
    run_parent_span_id: isTraceId(run.trace_id) && isSpanId(run.parent_span_id) ? run.parent_span_id : null,
    span_id: isSpanId(call && call.span_id) ? call.span_id : null,
    header,
    run_started_at: cleanToken(log && log.started_at, 64),
    run_ended_at: cleanToken(log && log.generated_at, 64),
  };
}

function observationFromMcp(record, seq, localHost) {
  const tool = cleanToken(record && record.tool_name, 128);
  return {
    seq,
    kind: "mcp_tool",
    program: "mcp",
    pid: null,
    ppid: null,
    trace_id: null,
    started_at: null,
    system_hostname: localHost,
    host_recorded: false,
    runtime: "mcp",
    destination: tool || "",
    display: tool ? `mcp ${tool}` : "mcp (tool name not retained)",
    method: cleanToken(record && record.method, 64),
    path: null,
    bytes: null,
    http_status: null,
    // Every MCP record carries the time it was written (VAN-408).
    time: cleanToken(record && record.at, 64),
    mediation: null,
    provider: null,
    tool_name_retained: Boolean(tool),
  };
}

function treeRows(log, localHost) {
  const listed = Array.isArray(log.processes)
    ? log.processes.filter((proc) => proc && typeof proc === "object")
    : [];
  if (!listed.length) return [];
  const byPid = new Map();
  for (const proc of listed) {
    if (Number.isInteger(proc.pid)) byPid.set(proc.pid, proc);
  }
  return listed.map((proc) => {
    const parent = Number.isInteger(proc.ppid) ? byPid.get(proc.ppid) : null;
    return {
      kind: "process",
      program: cleanToken(proc.program, 256) || programFromLog(log),
      pid: Number.isInteger(proc.pid) ? proc.pid : null,
      ppid: Number.isInteger(proc.ppid) ? proc.ppid : null,
      parent_program: parent ? cleanToken(parent.program, 256) : null,
      trace_id: cleanToken(log.trace_id, 128),
      started_at: cleanToken(log.started_at, 64),
      system_hostname: cleanToken(log.system_hostname, 253) || localHost,
      host_recorded: Boolean(cleanToken(log.system_hostname, 253)),
      runtime: cleanToken(log.runtime, 32) || (log.node_version ? "node" : null),
      destination: "",
      display: "",
      method: null,
      path: null,
      bytes: null,
      http_status: null,
      time: cleanToken(log.started_at, 64) || cleanToken(log.generated_at, 64),
      mediation: null,
      provider: null,
    };
  });
}

function collectObservations(logs, mcpRecords, localHost, cutoff) {
  const observations = [];
  let seq = 0;
  let undatedExcluded = 0;
  for (const log of logs) {
    const calls = Array.isArray(log.calls) ? log.calls : [];
    const tree = treeRows(log, localHost);
    if (tree.length) {
      for (const row of tree) {
        row.seq = seq;
        seq += 1;
        if (!inWindow(row.time, cutoff)) {
          if (!row.time) undatedExcluded += 1;
          continue;
        }
        observations.push(row);
      }
    } else if (calls.length === 0 && inWindow(log.started_at || log.generated_at, cutoff)) {
      observations.push({
        seq,
        kind: "process",
        program: programFromLog(log),
        pid: Number.isInteger(log.pid) ? log.pid : null,
        ppid: Number.isInteger(log.ppid) ? log.ppid : null,
        parent_program: null,
        trace_id: cleanToken(log.trace_id, 128),
        started_at: cleanToken(log.started_at, 64),
        system_hostname: cleanToken(log.system_hostname, 253) || localHost,
        host_recorded: Boolean(cleanToken(log.system_hostname, 253)),
        runtime: cleanToken(log.runtime, 32) || (log.node_version ? "node" : null),
        destination: "",
        display: "",
        method: null,
        path: null,
        bytes: null,
        http_status: null,
        time: cleanToken(log.started_at, 64) || cleanToken(log.generated_at, 64),
        mediation: null,
        provider: null,
      });
      seq += 1;
    }
    for (const call of calls) {
      const observation = observationFromCall(log, call, seq, localHost);
      seq += 1;
      if (!inWindow(observation.time, cutoff)) {
        if (!observation.time) undatedExcluded += 1;
        continue;
      }
      observations.push(observation);
    }
  }
  for (const record of mcpRecords) {
    const observation = observationFromMcp(record, seq, localHost);
    seq += 1;
    if (!inWindow(observation.time, cutoff)) {
      if (!observation.time) undatedExcluded += 1;
      continue;
    }
    observations.push(observation);
  }
  return { observations, undatedExcluded };
}

function spawnProgram(mediation) {
  return SPAWN_TOOLS[mediation] || null;
}

function authorityFor(observation, allowlist) {
  if (observation.kind === "mcp_tool" && !observation.tool_name_retained) return "outside_authority";
  return matchAllowlist(observation, allowlist) ? "under_authority" : "outside_authority";
}

function buildCoverage(input) {
  const localHost = input.localHost || "unknown";
  const allowlist = input.allowlist || emptyAllowlist();
  const observations = input.observations || [];
  const systems = new Map();
  const processes = [];
  const processKeys = new Map();

  function systemBucket(name, recorded) {
    const key = name || localHost;
    if (!systems.has(key)) {
      systems.set(key, {
        hostname: key,
        host_source: recorded ? "record" : "command",
        platform: key === localHost ? (input.platform || null) : null,
        processes: [],
        connections: [],
        under_authority: [],
        outside_authority: [],
      });
    }
    return systems.get(key);
  }

  function addProcess(bucket, row, fromCall = false) {
    // VAN-611: one row per process ID in a run. The record names the program
    // (a.mjs) and its process list names the binary (node) for the same pid.
    const key = row.pid == null
      ? [bucket.hostname, row.program, "", row.trace_id || "", row.parent_program || ""].join("\n")
      : [bucket.hostname, "pid", row.pid, row.trace_id || ""].join("\n");
    const seen = processKeys.get(key);
    if (seen) {
      // Keep the name the calls use, so Processes and connections agree.
      if (fromCall && !seen.fromCall) {
        seen.fromCall = true;
        for (const target of seen.rows) target.program = row.program;
      }
      return;
    }
    const global = Object.assign({ system_hostname: bucket.hostname }, row);
    processKeys.set(key, { fromCall, rows: [row, global] });
    bucket.processes.push(row);
    processes.push(global);
  }

  const pathBuckets = new Map();
  const connections = [];
  let noHostCalls = 0;
  for (const observation of observations) {
    const bucket = systemBucket(observation.system_hostname, observation.host_recorded);
    if (observation.kind === "process") {
      addProcess(bucket, {
        program: observation.program,
        pid: observation.pid,
        ppid: observation.ppid,
        trace_id: observation.trace_id,
        started_at: observation.started_at || observation.time,
        runtime: observation.runtime,
        parent_program: observation.parent_program || null,
        covered: true,
        source: "run_log",
      });
      continue;
    }
    const authority = authorityFor(observation, allowlist);
    const connection = {
      program: observation.program,
      pid: observation.pid,
      trace_id: observation.trace_id,
      destination: observation.display,
      kind: observation.kind,
      method: observation.method,
      path: observation.path,
      bytes: observation.bytes,
      time: observation.time,
      authority,
      mediation: observation.mediation,
      system_hostname: bucket.hostname,
      // Only set on a call with no known host. Such an entry is not in
      // counts.connections.
      no_host: observation.no_host ? true : undefined,
      tool_name_retained: observation.kind === "mcp_tool" ? observation.tool_name_retained : undefined,
    };
    connections.push(connection);
    bucket.connections.push(connection);
    if (observation.kind !== "mcp_tool") {
      addProcess(bucket, {
        program: observation.program,
        pid: observation.pid,
        ppid: observation.ppid,
        trace_id: observation.trace_id,
        started_at: observation.started_at || observation.time,
        runtime: observation.runtime,
        parent_program: null,
        covered: true,
        source: "run_log",
      }, true);
    }
    if (observation.no_host) {
      noHostCalls += 1;
    } else {
      const pathKey = `${bucket.hostname}\n${observation.kind}\n${observation.display}`;
      if (!pathBuckets.has(pathKey)) {
        pathBuckets.set(pathKey, {
          system_hostname: bucket.hostname,
          destination: observation.display,
          kind: observation.kind,
          authority,
          programs: [],
          calls: 0,
          bytes: 0,
          first_time: observation.time,
          bytes_known: false,
          source: "record",
        });
      }
      const path = pathBuckets.get(pathKey);
      path.calls += 1;
      if (observation.bytes != null) {
        path.bytes += observation.bytes;
        path.bytes_known = true;
      }
      if (observation.program && !path.programs.includes(observation.program)) path.programs.push(observation.program);
      if (observation.time && (!path.first_time || observation.time < path.first_time)) path.first_time = observation.time;
    }

    const child = spawnProgram(observation.mediation);
    if (child) {
      addProcess(bucket, {
        program: child,
        pid: null,
        ppid: observation.pid,
        trace_id: observation.trace_id,
        started_at: observation.time,
        runtime: null,
        parent_program: observation.program,
        covered: true,
        source: "recorded_spawn",
      });
    }
  }

  for (const gap of input.procGaps || []) {
    const bucket = systemBucket(input.localHost, false);
    const observation = {
      kind: "connection",
      program: gap.program,
      destination: gap.destination,
      display: gap.destination,
    };
    const authority = authorityFor(observation, allowlist);
    const connection = {
      program: gap.program,
      pid: gap.pid,
      trace_id: null,
      destination: gap.destination,
      kind: "connection",
      method: null,
      path: null,
      bytes: null,
      time: null,
      authority,
      mediation: null,
      system_hostname: bucket.hostname,
      source: "proc",
      covered: false,
      reason: gap.reason,
    };
    connections.push(connection);
    bucket.connections.push(connection);
    const pathKey = `${bucket.hostname}\nproc\n${gap.destination}`;
    if (!pathBuckets.has(pathKey)) {
      pathBuckets.set(pathKey, {
        system_hostname: bucket.hostname,
        destination: gap.destination,
        kind: "connection",
        authority,
        programs: [],
        calls: 0,
        bytes: 0,
        first_time: null,
        bytes_known: false,
        source: "proc",
      });
    }
    const path = pathBuckets.get(pathKey);
    path.calls += 1;
    if (gap.program && !path.programs.includes(gap.program)) path.programs.push(gap.program);
    addProcess(bucket, {
      program: gap.program,
      pid: gap.pid,
      ppid: null,
      trace_id: null,
      started_at: null,
      runtime: null,
      parent_program: null,
      covered: false,
      source: "proc",
    });
  }

  for (const path of pathBuckets.values()) {
    const row = {
      destination: path.destination,
      kind: path.kind,
      programs: path.programs,
      calls: path.calls,
      bytes: path.bytes_known ? path.bytes : null,
      first_time: path.first_time,
      source: path.source || "record",
    };
    const bucket = systems.get(path.system_hostname);
    if (path.authority === "under_authority") bucket.under_authority.push(row);
    else bucket.outside_authority.push(row);
  }

  const systemList = [...systems.values()].map((bucket) => {
    bucket.under_authority.sort((a, b) => a.destination.localeCompare(b.destination));
    bucket.outside_authority.sort((a, b) => a.destination.localeCompare(b.destination));
    bucket.processes.sort((a, b) => String(a.started_at || "").localeCompare(String(b.started_at || "")) || a.program.localeCompare(b.program));
    return bucket;
  }).sort((a, b) => a.hostname.localeCompare(b.hostname));

  return {
    schema: COVERAGE_SCHEMA,
    system: {
      hostname: localHost,
      platform: input.platform || null,
      machine_id: input.machineId || null,
      scope: "this_system",
    },
    since: input.since || "all",
    allowlist: {
      path: input.allowlistPath || null,
      destinations: allowlist.destinations.map((entry) => entry.destination),
      mcp_tools: allowlist.mcpTools.map((entry) => entry.destination),
      alert_on_allowlist: allowlist.alertOnAllowlist,
    },
    systems: systemList,
    processes,
    connections,
    not_covered: NOT_COVERED.map((row) => ({ id: row.id, summary: row.summary })).concat(input.procNote ? [input.procNote] : []),
    proc: input.proc || { readable: false },
    undated_excluded: input.undatedExcluded || 0,
    run_records: input.runRecords || { running: 0, unfinished: 0 },
    counts: {
      processes: processes.length,
      connections: connections.length - noHostCalls,
      calls_without_host: noHostCalls,
      under_authority: systemList.reduce((sum, bucket) => sum + bucket.under_authority.length, 0),
      outside_authority: systemList.reduce((sum, bucket) => sum + bucket.outside_authority.length, 0),
    },
  };
}

function formatPathRow(row) {
  const programs = row.programs.length ? row.programs.join(", ") : "unknown";
  const bytes = row.bytes == null ? "size not recorded" : `${row.bytes} bytes`;
  const time = row.first_time || "time not recorded";
  return `  ${row.destination}\n    program ${programs}  calls ${row.calls}  ${bytes}  first ${time}`;
}

function formatCoverageText(coverage) {
  const lines = [
    "Vantio Optics | Coverage map",
    "Prompts and completions are never stored.",
    "",
    `System: ${coverage.system.hostname} (${coverage.system.platform || "unknown"})`,
  ];
  if (coverage.system.machine_id) lines.push(`Machine id: ${coverage.system.machine_id}`);
  lines.push("Scope: this system. Processes that never entered the wrap are named below and are not listed as covered.");
  lines.push("");
  if (coverage.systems.length === 0) {
    lines.push("Under authority");
    lines.push("  None recorded.");
    lines.push("");
    lines.push("Outside authority");
    lines.push("  None recorded.");
    lines.push("");
    lines.push("Processes");
    lines.push("  None recorded.");
  }
  for (const system of coverage.systems) {
    if (coverage.systems.length > 1 || system.hostname !== coverage.system.hostname) {
      lines.push(`Recorded system: ${system.hostname}`);
    }
    lines.push("Under authority");
    if (system.under_authority.length === 0) lines.push("  None recorded.");
    else {
      for (const row of system.under_authority) lines.push(formatPathRow(row));
      lines.push("  These paths are on the list a person approved.");
    }
    lines.push("");
    lines.push("Outside authority");
    if (system.outside_authority.length === 0) lines.push("  None recorded.");
    else {
      for (const row of system.outside_authority) lines.push(formatPathRow(row));
      lines.push("  These paths are still outside that list.");
    }
    lines.push("");
    lines.push("Processes");
    if (system.processes.length === 0) lines.push("  None recorded.");
    for (const processRow of system.processes) {
      const parent = processRow.parent_program ? `, from ${processRow.parent_program}` : "";
      const pid = processRow.pid == null ? "pid not recorded" : `pid ${processRow.pid}`;
      const covered = processRow.covered === false ? "  not covered" : "";
      lines.push(`  ${processRow.program}${parent}  ${pid}  ${processRow.started_at || "time not recorded"}${covered}`);
    }
    lines.push("");
  }
  lines.push("Not covered");
  for (const row of coverage.not_covered) lines.push(`  ${row.summary}`);
  if (coverage.undated_excluded) lines.push(`Undated records outside this window: ${coverage.undated_excluded}`);
  const records = coverage.run_records || {};
  if (records.running) lines.push(`Run records still running: ${records.running}. Their calls so far are included.`);
  if (records.unfinished) {
    lines.push(`Run records unfinished: ${records.unfinished}. No recent update, so the program may have crashed or been killed. The last update is included.`);
  }
  lines.push("");
  lines.push(`Processes seen: ${coverage.counts.processes}`);
  lines.push(`Connections seen: ${coverage.counts.connections}`);
  if (coverage.counts.calls_without_host > 0) {
    lines.push(`Calls with no known host: ${coverage.counts.calls_without_host} (not counted above)`);
  }
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function sortObservations(observations) {
  return observations.slice().sort((left, right) => {
    const leftTime = Date.parse(left.time || "");
    const rightTime = Date.parse(right.time || "");
    const leftKey = Number.isFinite(leftTime) ? leftTime : Number.POSITIVE_INFINITY;
    const rightKey = Number.isFinite(rightTime) ? rightTime : Number.POSITIVE_INFINITY;
    if (leftKey !== rightKey) return leftKey - rightKey;
    return left.seq - right.seq;
  });
}

function pairKey(observation) {
  return `${observation.kind}\n${observation.program}\n${observation.destination}`;
}

function evaluateNewDestinations(observations, seenPairs, allowlist) {
  const seen = new Map();
  for (const pair of seenPairs || []) {
    if (!pair || typeof pair.destination !== "string" || typeof pair.program !== "string") continue;
    const key = `${pair.kind || "connection"}\n${pair.program}\n${pair.destination}`;
    seen.set(key, pair);
  }
  const alerts = [];
  for (const observation of sortObservations(observations)) {
    if (!observation.destination || observation.destination === "unknown") continue;
    if (observation.kind === "mcp_tool" && !observation.tool_name_retained) continue;
    const key = pairKey(observation);
    if (seen.has(key)) continue;
    const match = matchAllowlist(observation, allowlist);
    const alert = match ? entryAlerts(match, allowlist.alertOnAllowlist) : true;
    const pair = {
      kind: observation.kind,
      program: observation.program,
      destination: observation.destination,
      display: observation.display,
      first_ts: observation.time,
      trace_id: observation.trace_id,
      alerted: alert,
    };
    seen.set(key, pair);
    if (!alert) continue;
    alerts.push({
      schema: ALERT_SCHEMA,
      flag: "new_destination",
      flag_label: "New destination",
      destination: observation.display,
      program: observation.program,
      first_connection: observation.time,
      trace_id: observation.trace_id,
      authority: match ? "under_authority" : "outside_authority",
      kind: observation.kind,
    });
  }
  return { alerts, pairs: [...seen.values()] };
}

function formatDestinationText(alerts) {
  if (!alerts.length) {
    return "Vantio Optics | New destination\nPrompts and completions are never stored.\n\nNo new destination was recorded. A destination with no record was not observed.\n";
  }
  const lines = [
    "Vantio Optics | New destination",
    "Prompts and completions are never stored.",
    "",
  ];
  for (const alert of alerts) {
    lines.push("Flag");
    lines.push(`  ${alert.flag_label}`);
    lines.push("Destination");
    lines.push(`  ${alert.destination}`);
    lines.push("Program");
    lines.push(`  ${alert.program}`);
    lines.push("First connection");
    lines.push(`  ${alert.first_connection || "time not recorded"}`);
    if (alert.trace_id) {
      lines.push("Trace id");
      lines.push(`  ${alert.trace_id}`);
    }
    lines.push("");
  }
  return `${lines.join("\n")}\n`;
}

function loadSeenFile(path) {
  const loaded = readJsonObject(path);
  if (loaded.missing) return { missing: true };
  if (loaded.error) return { error: `could not read ${path}: ${detailOf(loaded.error)}` };
  const json = loaded.json;
  if (!json || typeof json !== "object" || !Array.isArray(json.pairs)) {
    return { error: `seen destinations ${path}: expected an object with pairs` };
  }
  if (json.schema != null && json.schema !== SEEN_SCHEMA) {
    return { error: `seen destinations ${path}: schema must be ${SEEN_SCHEMA}` };
  }
  return { pairs: json.pairs };
}

function loadSeen() {
  const paths = seenCandidates();
  for (let i = 0; i < paths.length; i += 1) {
    const loaded = loadSeenFile(paths[i]);
    if (loaded.missing) continue;
    return Object.assign(loaded, { path: paths[i] });
  }
  return { pairs: [] };
}

// Each writer uses its own temp name (pid plus random), so two writers never
// rename each other's half-written file (VAN-584).
function writeJsonAtomic(path, value) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

// ── running run records ──────────────────────────────────────────────────────
// A long-lived program keeps a run record on disk while it runs. The record
// carries run_state "running". The final record at exit has no run_state.
// A reader that finds "running" checks generated_at against update_interval_ms.
const RUN_RECORD_INTERVAL_DEFAULT_MS = 5000;
const RUN_RECORD_INTERVAL_MIN_MS = 1000;
const RUN_RECORD_INTERVAL_MAX_MS = 3600000;
const RUN_RECORD_GRACE_MIN_MS = 15000;
let runTmpSeq = 0;

// VANTIO_RUN_RECORD_INTERVAL_MS: milliseconds between updates of the running
// record. Values below 1000 are raised to 1000. "0" or "off" turns the
// running record off. Anything unreadable falls back to the default.
function runRecordIntervalMs(rawValue) {
  const raw = rawValue === undefined ? process.env.VANTIO_RUN_RECORD_INTERVAL_MS : rawValue;
  if (raw == null || String(raw).trim() === "") return RUN_RECORD_INTERVAL_DEFAULT_MS;
  const text = String(raw).trim().toLowerCase();
  if (text === "off" || text === "0") return 0;
  if (!/^[0-9]+$/.test(text)) return RUN_RECORD_INTERVAL_DEFAULT_MS;
  const value = Number(text);
  return Math.min(RUN_RECORD_INTERVAL_MAX_MS, Math.max(RUN_RECORD_INTERVAL_MIN_MS, value));
}

// The /proc sample interval `vantio run` uses. Default 20 ms. A whole number
// of ms from VANTIO_PROC_SAMPLE_INTERVAL_MS (10 to 5000) overrides it.
const PROC_SAMPLE_INTERVAL_DEFAULT_MS = 20;

function procSampleIntervalMs(rawValue) {
  const raw = rawValue === undefined ? process.env.VANTIO_PROC_SAMPLE_INTERVAL_MS : rawValue;
  const text = raw == null ? "" : String(raw).trim();
  if (!/^[0-9]+$/.test(text)) return PROC_SAMPLE_INTERVAL_DEFAULT_MS;
  return Math.min(5000, Math.max(10, Number(text)));
}

// A slower /proc sample can miss a short socket. It matters where /proc is
// the only source: a native child process (not Node or Python), or a program
// whose runtime hook did not confirm it loaded (for example Python without the
// SDK). Then the record says why it is partial (VAN-584, VAN-709). Returns
// null when the sample interval is the default or nothing relies on /proc.
function samplingGap(log, input) {
  const interval = input.samplerIntervalMs;
  if (!Number.isInteger(interval) || interval <= PROC_SAMPLE_INTERVAL_DEFAULT_MS) return null;
  const runtimes = log.scope && Array.isArray(log.scope.runtimes) ? log.scope.runtimes : [];
  if (!input.runtime || !runtimes.includes(input.runtime)) return "hook_not_confirmed";
  const nativeChild = (input.processes || []).some((proc) => proc && proc.pid !== input.pid && !programRuntime(proc.program));
  return nativeChild ? "native_child" : null;
}

function programRuntime(name) {
  const base = basename(String(name || "")).toLowerCase();
  if (base === "node" || base === "nodejs") return "node";
  if (base === "python" || base === "python3" || /^python3\.\d+$/.test(base)) return "python";
  return null;
}

// VANTIO_RUN_RECORD_MAX_CALLS: the most calls one run record lists (VAN-590).
// Default 100000. ASCII digits, at least 1. Anything else gives the default.
// Past the limit the record keeps counting calls, bytes and hosts in its
// summary, sets truncated: true, and lists no more calls. The Python SDK uses
// the same rule.
const RUN_RECORD_MAX_CALLS_DEFAULT = 100000;

function runRecordMaxCalls(rawValue) {
  const raw = rawValue === undefined ? process.env.VANTIO_RUN_RECORD_MAX_CALLS : rawValue;
  const text = raw == null ? "" : String(raw).trim();
  if (!/^[0-9]+$/.test(text)) return RUN_RECORD_MAX_CALLS_DEFAULT;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) return RUN_RECORD_MAX_CALLS_DEFAULT;
  return value;
}

// A running record that has not changed is not rewritten on every tick. It is
// rewritten after this long, so its generated_at stays inside the grace that
// runStateOf allows and the run is not read as unfinished.
function runRecordHeartbeatMs(interval) {
  return Math.max(RUN_RECORD_GRACE_MIN_MS, interval * 3) / 2;
}

// "finished": no run_state marker (or the word "finished"). "running": marked
// and updated recently. "unfinished": marked, but no update for 3 intervals (at
// least 15 seconds). The program may have crashed or been killed. The last
// update is kept. Any other run_state value is read like "running": a marker
// this reader does not know is never taken as finished.
function runStateOf(log, nowMs) {
  if (!log || typeof log !== "object" || log.run_state == null || log.run_state === "finished") {
    return { state: "finished", age_ms: null };
  }
  const interval = Number(log.update_interval_ms) > 0 ? Number(log.update_interval_ms) : RUN_RECORD_INTERVAL_DEFAULT_MS;
  const grace = Math.max(RUN_RECORD_GRACE_MIN_MS, interval * 3);
  const stamp = Date.parse(log.generated_at);
  if (Number.isNaN(stamp)) return { state: "unfinished", age_ms: null };
  const age = Math.max(0, (nowMs == null ? Date.now() : nowMs) - stamp);
  return { state: age <= grace ? "running" : "unfinished", age_ms: age };
}

function describeRunState(info) {
  if (!info || info.state === "finished") return "";
  if (info.state === "running") return "still running";
  const age = info.age_ms == null ? "an unknown time" : `${Math.round(info.age_ms / 1000)}s`;
  return `unfinished, no update for ${age}; the program may have crashed or been killed`;
}

// Temp file, then rename. A reader sees the old file or the new file, never
// half of one. By default the temp file sits next to the target and its name
// does not end in .json. With { finalRecord: true } the temp file is
// runs/.tmp/<pid>-<n>-<name>.json: a path inside the runs directory that ends
// in .json, so a hook on fs.writeFileSync that watches run records still sees
// the write. Readers list runs/ without descending into .tmp.
function writeRunFileAtomic(path, value, options) {
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  runTmpSeq += 1;
  let tmp = `${path}.${process.pid}.${runTmpSeq}.tmp`;
  if (options && options.finalRecord) {
    const holder = join(dir, ".tmp");
    mkdirSync(holder, { recursive: true, mode: 0o700 });
    tmp = join(holder, `${process.pid}-${runTmpSeq}-${basename(path)}`);
  }
  try {
    writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    try { rmSync(tmp, { force: true }); } catch { /* temp already gone */ }
    throw err;
  }
}

function otelHex(seed, width) {
  const hex = createHash("sha256").update(String(seed)).digest("hex").slice(0, width);
  return /^0+$/.test(hex) ? `1${"0".repeat(width - 1)}` : hex;
}

function unixNano(iso) {
  const ms = Date.parse(iso || "");
  if (!Number.isFinite(ms)) return "0";
  return `${ms}000000`;
}

function attribute(key, value) {
  if (value == null) return null;
  if (typeof value === "number") return { key, value: { intValue: String(value) } };
  return { key, value: { stringValue: String(value) } };
}

function attributesOf(pairs) {
  return pairs.map(([key, value]) => attribute(key, value)).filter(Boolean);
}

// VAN-594: one trace per run, with a root span; each call is a child span. A
// call whose own request carried a valid traceparent is a child of that span
// instead. Records without interceptor ids keep the derived ids used before.
function otelIdsFor(observation) {
  const otel = observation.otel || {};
  const legacyTrace = otelHex(observation.trace_id || `${observation.program}\n${observation.seq}`, 32);
  const legacySpan = otelHex(`${observation.trace_id}\nobservation\n${observation.seq}`, 16);
  if (observation.kind !== "connection") {
    return { trace_id: legacyTrace, span_id: legacySpan, parent_span_id: null, run: null };
  }
  const runTrace = otel.run_trace_id || legacyTrace;
  const runSpan = otel.run_span_id || otelHex(`${runTrace}\nrun`, 16);
  return {
    trace_id: otel.header ? otel.header.trace_id : runTrace,
    span_id: otel.span_id || legacySpan,
    parent_span_id: otel.header ? otel.header.span_id : runSpan,
    run: {
      trace_id: runTrace,
      span_id: runSpan,
      parent_span_id: otel.run_parent_span_id || null,
      started_at: otel.run_started_at || null,
      ended_at: otel.run_ended_at || null,
    },
  };
}

function exportEventFromObservation(observation, allowlist, alertKeys, flaggedAlready) {
  const ids = otelIdsFor(observation);
  const authority = authorityFor(observation, allowlist);
  const key = pairKey(observation);
  const flagged = alertKeys.has(key) && !flaggedAlready.has(key);
  if (flagged) flaggedAlready.add(key);
  return {
    schema: EXPORT_SCHEMA,
    kind: "observation",
    time: observation.time,
    program: observation.program,
    destination: observation.display,
    target_kind: observation.kind === "mcp_tool" ? "mcp_tool" : "connection",
    method: observation.method,
    path: observation.path,
    bytes: observation.bytes,
    http_status: observation.http_status,
    // VAN-394: a call with no known host is not given the observed word.
    optics_status: observation.no_host ? "NOT_OBSERVED" : "SUCCESS",
    // Set only on a call with no known host, as in coverage --json.
    no_host: observation.no_host ? true : undefined,
    authority,
    trace_id: observation.trace_id,
    otel_trace_id: ids.trace_id,
    otel_span_id: ids.span_id,
    otel_parent_span_id: ids.parent_span_id,
    otel_run: ids.run,
    source_kind: observation.kind,
    tool_name: observation.kind === "mcp_tool" && observation.tool_name_retained ? observation.destination : null,
    scheme: observation.scheme || null,
    port: observation.port == null ? null : observation.port,
    flag: flagged ? "new_destination" : null,
    flag_label: flagged ? "New destination" : null,
    mediation: observation.mediation,
    pid: observation.pid,
    provider: observation.provider,
    system_hostname: observation.system_hostname,
    has_signature: observation.has_signature ? true : undefined,
  };
}

function exportEventFromAlert(alert, observation) {
  // The alert log record points at the span of the call that it is about.
  const ids = observation ? otelIdsFor(observation) : null;
  return {
    schema: EXPORT_SCHEMA,
    kind: "new_destination",
    time: alert.first_connection,
    program: alert.program,
    destination: alert.destination,
    target_kind: alert.kind === "mcp_tool" ? "mcp_tool" : "connection",
    method: observation ? observation.method : null,
    path: observation ? observation.path : null,
    bytes: observation ? observation.bytes : null,
    http_status: observation ? observation.http_status : null,
    optics_status: "SUCCESS",
    authority: alert.authority,
    trace_id: alert.trace_id,
    otel_trace_id: ids ? ids.trace_id : otelHex(alert.trace_id || `${alert.program}\n${alert.destination}`, 32),
    otel_span_id: ids ? ids.span_id : otelHex(`${alert.trace_id}\nnew_destination\n${alert.destination}`, 16),
    flag: "new_destination",
    flag_label: "New destination",
    mediation: observation ? observation.mediation : null,
    pid: observation ? observation.pid : null,
    provider: observation ? observation.provider : null,
    system_hostname: observation ? observation.system_hostname : null,
    has_signature: observation && observation.has_signature ? true : undefined,
  };
}

function buildExportBundle(observations, alerts, allowlist) {
  const ordered = sortObservations(observations);
  const alertKeys = new Set();
  for (const alert of alerts) {
    const sample = ordered.find((observation) => (
      observation.display === alert.destination
      && observation.program === alert.program
      && observation.kind === alert.kind
    ));
    if (sample) alertKeys.add(pairKey(sample));
  }
  const flaggedAlready = new Set();
  const events = [];
  for (const observation of ordered) {
    if (observation.kind === "process") continue;
    events.push(exportEventFromObservation(observation, allowlist, alertKeys, flaggedAlready));
  }
  for (const alert of alerts) {
    const sample = ordered.find((observation) => (
      observation.display === alert.destination
      && observation.program === alert.program
      && observation.kind === alert.kind
    ));
    events.push(exportEventFromAlert(alert, sample || null));
  }
  return events;
}

function resourceAttributes(resource) {
  return attributesOf([
    ["service.name", "vantio.optics"],
    ["host.name", resource.hostname || null],
    ["host.id", resource.machineId || null],
    ["os.type", resource.platform || null],
  ]);
}

function attributeValue(value) {
  if (typeof value === "boolean") return { boolValue: value };
  if (typeof value === "number") return { intValue: String(value) };
  return { stringValue: String(value) };
}

function pairsToAttributes(pairs) {
  return pairs.filter(([, value]) => value != null).map(([key, value]) => ({ key, value: attributeValue(value) }));
}

// Semantic-convention fields of one exported call (VAN-594). Shared by the
// span and the log record.
function semconvPairs(event) {
  if (event.source_kind === "mcp_tool") {
    const method = event.method || null;
    const tool = method === "tools/call" ? event.tool_name : null;
    return [
      ["mcp.method.name", method],
      ["gen_ai.operation.name", method === "tools/call" ? "execute_tool" : null],
      ["gen_ai.tool.name", tool],
    ];
  }
  const provider = semconv.providerName(event.provider);
  const port = event.port != null ? event.port : semconv.defaultPort(event.scheme);
  return [
    ["server.port", event.no_host ? null : port],
    ...semconv.httpMethodPairs(event.method),
    ["url.path", semconv.maskUrlPath(event.path)],
    ["gen_ai.provider.name", provider],
    ["gen_ai.operation.name", provider ? semconv.operationName(event.path) : null],
    ["gen_ai.request.model", provider ? semconv.requestModel(event.path) : null],
    ["error.type", event.http_status != null && event.http_status >= 400 ? String(event.http_status) : null],
  ];
}

function eventAttributes(event) {
  // VAN-394: a call with no known host has no `server.address`. It is marked
  // `vantio.no_host`, and it is left out of the byte metric (see otlpPayloads).
  // An MCP tool record names a tool, not a host, so it has no `server.address`.
  const mcp = event.source_kind === "mcp_tool";
  const attributes = pairsToAttributes([
    ["server.address", event.no_host || mcp ? null : event.destination],
    ...semconvPairs(event),
    ["http.response.status_code", event.http_status],
    ["vantio.program", event.program],
    ["vantio.trace_id", event.trace_id],
    ["vantio.authority", event.authority],
    ["vantio.flag", event.flag],
    ["vantio.bytes", event.bytes],
    ["vantio.provider", event.provider],
    ["vantio.mediation", event.mediation],
    ["vantio.destination", mcp ? event.destination : null],
    ["vantio.no_host", event.no_host ? true : null],
  ]);
  const check = exportVerification(event);
  attributes.push({ key: "vantio.verified", value: { boolValue: check.verified } });
  attributes.push({ key: "vantio.verification", value: { stringValue: check.verification } });
  return attributes;
}

function spanName(event) {
  if (event.source_kind === "mcp_tool" && event.method) {
    return (event.method === "tools/call" && event.tool_name ? `${event.method} ${event.tool_name}` : event.method).slice(0, 128);
  }
  const provider = semconv.providerName(event.provider);
  const operation = provider ? semconv.operationName(event.path) : null;
  if (operation) {
    const model = semconv.requestModel(event.path);
    return (model ? `${operation} ${model}` : operation).slice(0, 128);
  }
  return (event.no_host ? `${event.method || "connect"} (no host)` : `${event.method || "connect"} ${event.destination}`).slice(0, 128);
}

function laterTime(left, right) {
  if (!left) return right || null;
  if (!right) return left;
  return Date.parse(right) > Date.parse(left) ? right : left;
}

function earlierTime(left, right) {
  if (!left) return right || null;
  if (!right) return left;
  return Date.parse(right) < Date.parse(left) ? right : left;
}

// One root span per run that has at least one exported call.
function runRootSpans(observations) {
  const roots = new Map();
  for (const event of observations) {
    const run = event.otel_run;
    if (!run) continue;
    const key = `${run.trace_id}\n${run.span_id}`;
    const row = roots.get(key) || {
      run,
      program: event.program,
      trace_id: event.trace_id,
      pid: event.pid,
      start: run.started_at,
      end: run.ended_at,
    };
    row.start = earlierTime(row.start, event.time);
    row.end = laterTime(row.end, event.time);
    roots.set(key, row);
  }
  return [...roots.values()].map((row) => {
    const span = {
      traceId: row.run.trace_id,
      spanId: row.run.span_id,
      name: `vantio run ${row.program || "unknown"}`.slice(0, 128),
      kind: 1,
      startTimeUnixNano: unixNano(row.start),
      endTimeUnixNano: unixNano(row.end || row.start),
      attributes: pairsToAttributes([
        ["vantio.program", row.program],
        ["vantio.trace_id", row.trace_id],
        ["process.pid", row.pid],
        // The export writes the root span itself. It carries no signature,
        // so it is unverified like every other exported span (VAN-598).
        ["vantio.verified", false],
        ["vantio.verification", exportVerification(null).verification],
      ]),
      status: { code: 0 },
    };
    if (row.run.parent_span_id) span.parentSpanId = row.run.parent_span_id;
    return span;
  });
}

function hasSignatureValue(value) {
  return value != null && value !== "";
}

// VAN-598 (VAN-166, observe-only option): every event is exported and none is
// dropped. The CLI has no way to verify an observation signature, so every
// event is `verified: false`: "unsigned" when it has no signature, and
// "unverifiable" when it carries one. No input field can make it true.
function exportVerification(event) {
  const signed = Boolean(event && (event.has_signature || hasSignatureValue(event.signature)));
  return { verified: false, verification: signed ? "unverifiable" : "unsigned" };
}

function otlpPayloads(events, resource) {
  const observations = events.filter((event) => event.kind === "observation");
  const spans = observations.map((event) => {
    const start = unixNano(event.time);
    const span = {
      traceId: event.otel_trace_id,
      spanId: event.otel_span_id,
      name: spanName(event),
      kind: 3,
      startTimeUnixNano: start,
      endTimeUnixNano: start,
      attributes: eventAttributes(event),
      status: {
        code: event.http_status == null ? 0 : (event.http_status >= 400 ? 2 : 1),
      },
    };
    if (event.otel_parent_span_id) span.parentSpanId = event.otel_parent_span_id;
    return span;
  });
  // Call spans come first, so an existing reader of spans[0] still sees a call.
  spans.push(...runRootSpans(observations));
  const totals = new Map();
  for (const event of observations) {
    if (event.bytes == null || event.no_host) continue;
    const key = `${event.destination}\n${event.program}`;
    const row = totals.get(key) || {
      destination: event.destination,
      program: event.program,
      bytes: 0,
      time: event.time,
    };
    row.bytes += event.bytes;
    if (event.time && (!row.time || event.time > row.time)) row.time = event.time;
    totals.set(key, row);
  }
  const points = [...totals.values()].map((row) => ({
    timeUnixNano: unixNano(row.time),
    asInt: String(row.bytes),
    attributes: attributesOf([
      ["server.address", row.destination],
      ["vantio.program", row.program],
    ]),
  }));
  const logRecords = events.map((event) => ({
    timeUnixNano: unixNano(event.time),
    observedTimeUnixNano: unixNano(event.time),
    severityNumber: event.flag === "new_destination" && event.kind === "new_destination" ? 13 : 9,
    severityText: event.flag === "new_destination" && event.kind === "new_destination" ? "WARN" : "INFO",
    body: { stringValue: event.kind === "new_destination" ? "New destination" : "Observed" },
    attributes: eventAttributes(event),
    traceId: event.otel_trace_id,
    spanId: event.otel_span_id,
  }));
  const resourceBlock = { attributes: resourceAttributes(resource || {}) };
  const scope = {
    name: "vantio.optics",
    version: CLI_VERSION || "unknown",
    attributes: pairsToAttributes(semconv.scopeAttributes()),
  };
  return {
    traces: {
      resourceSpans: [{
        resource: resourceBlock,
        scopeSpans: [{ scope, schemaUrl: semconv.SCHEMA_URL, spans }],
      }],
    },
    metrics: {
      resourceMetrics: [{
        resource: resourceBlock,
        scopeMetrics: [{
          scope: { name: "vantio.optics" },
          metrics: [{
            name: "vantio.optics.bytes",
            unit: "By",
            gauge: { dataPoints: points },
          }],
        }],
      }],
    },
    logs: {
      resourceLogs: [{
        resource: resourceBlock,
        scopeLogs: [{ scope: { name: "vantio.optics" }, logRecords }],
      }],
    },
  };
}

function publicExportEvent(event) {
  return {
    schema: event.schema,
    kind: event.kind,
    time: event.time,
    program: event.program,
    // VAN-588: an MCP tool is named in `tool`, never in `host`.
    host: event.target_kind === "mcp_tool" ? null : event.destination,
    tool: event.target_kind === "mcp_tool" ? event.destination : null,
    method: event.method,
    path: event.path,
    bytes: event.bytes,
    http_status: event.http_status,
    optics_status: event.optics_status,
    authority: event.authority,
    trace_id: event.trace_id,
    otel_trace_id: event.otel_trace_id,
    flag: event.flag,
    flag_label: event.flag_label,
    mediation: event.mediation,
    pid: event.pid,
    system_hostname: event.system_hostname,
    no_host: event.no_host ? true : undefined,
    ...exportVerification(event),
  };
}

// VAN-588: key names for coverage and destinations `--json` output. `host` is
// the destination host of a call; `system_hostname` is the machine. An MCP
// tool row (`kind` `mcp_tool`) names a tool, not a host: it gets `tool`, and
// `host` is null. The `allowlist` echo keeps the allowlist file's own keys.
// A per-item `schema` is dropped: the document's top-level `schema` covers it.
const OUTPUT_KEY_RENAMES = Object.freeze({
  destination: "host",
  hostname: "system_hostname",
  host_source: "system_hostname_source",
});

function outputKeys(value, key) {
  if (key === "allowlist") return value;
  if (Array.isArray(value)) return value.map((item) => outputKeys(item, null));
  if (!value || typeof value !== "object") return value;
  const out = {};
  const tool = value.kind === "mcp_tool";
  for (const [name, item] of Object.entries(value)) {
    if (name === "schema") continue;
    if (tool && name === "destination") {
      out.host = null;
      out.tool = item;
      continue;
    }
    out[OUTPUT_KEY_RENAMES[name] || name] = outputKeys(item, name);
  }
  return out;
}

function formatJsonLines(events) {
  return events.map((event) => `${JSON.stringify(publicExportEvent(event))}\n`).join("");
}

function syslogToken(value, fallback) {
  const text = cleanToken(value, 255);
  if (!text) return fallback;
  return text.replace(/[^\x21-\x7e]/g, "_");
}

function formatSyslogLines(events, meta) {
  const host = syslogToken(meta && meta.hostname, "localhost");
  return events.map((event) => {
    const alert = event.kind === "new_destination";
    const severity = alert ? 4 : 6;
    const pri = 16 * 8 + severity;
    const time = syslogToken(event.time, "-");
    const proc = event.pid == null ? "-" : String(event.pid);
    const msgid = alert ? "new_destination" : "observation";
    return `<${pri}>1 ${time} ${host} vantio ${proc} ${msgid} - ${JSON.stringify(publicExportEvent(event))}\n`;
  }).join("");
}

function assertExportUrl(raw, label) {
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`${label} URL is not valid`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`${label} URL must be http or https`);
  }
  if (parsed.username || parsed.password) throw new Error(`${label} URL must not contain credentials`);
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
    if (!loopback) throw new Error(`${label} refuses plaintext to a remote host`);
  }
  return parsed;
}

function joinUrl(base, suffix) {
  const url = new URL(base);
  const prefix = url.pathname.replace(/\/$/, "");
  url.pathname = `${prefix}${suffix}`;
  url.search = "";
  url.hash = "";
  return url;
}

function postJson(url, body, headers) {
  const payload = Buffer.from(JSON.stringify(body));
  const lib = url.protocol === "https:" ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = lib({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: "POST",
      headers: Object.assign({
        "content-type": "application/json",
        "content-length": String(payload.length),
      }, headers || {}),
      timeout: 10000,
    }, (res) => {
      res.on("data", () => {});
      res.on("end", () => resolve({ status: res.statusCode || 0 }));
    });
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.end(payload);
  });
}

function parseSyslogTarget(value) {
  if (value == null || value === "" || value === "-") return { kind: "stdio" };
  if (!String(value).includes("://")) return { kind: "file", path: String(value) };
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error("syslog target is not a valid URL or file path");
  }
  if (parsed.username || parsed.password) throw new Error("syslog URL must not contain credentials");
  if (parsed.protocol !== "udp:" && parsed.protocol !== "tcp:") {
    throw new Error("syslog URL must be udp or tcp, or a file path");
  }
  if (!parsed.port) throw new Error("syslog URL needs a port");
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("syslog port is not valid");
  return { kind: parsed.protocol === "udp:" ? "udp" : "tcp", host: parsed.hostname, port };
}

function writeLines(target, text) {
  if (target === "-") {
    process.stdout.write(text);
    return;
  }
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  appendFileSync(target, text, { mode: 0o600 });
}

function sendUdp(host, port, text) {
  const lines = String(text).split("\n").filter((line) => line.length > 0);
  const family = host.includes(":") ? "udp6" : "udp4";
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket(family);
    let settled = false;
    const timer = setTimeout(() => {
      finish(new Error("syslog udp timeout"));
    }, 10000);
    let index = 0;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* already closed */ }
      if (err) reject(err);
      else resolve();
    };
    const next = (err) => {
      if (err) {
        finish(err);
        return;
      }
      if (index >= lines.length) {
        finish();
        return;
      }
      const line = lines[index];
      index += 1;
      socket.send(Buffer.from(`${line}\n`), port, host, next);
    };
    socket.once("error", finish);
    next();
  });
}

function sendTcp(host, port, text) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error("syslog tcp timeout"));
    }, 10000);
    socket.once("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.once("connect", () => {
      socket.end(text, () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });
}

// VAN-605: a file or stdout target returns after the write. It used to fall
// through to sendTcp with no host and exit 1 after a good write.
function writeSyslog(target, text) {
  if (target.kind === "stdio") return writeLines("-", text);
  if (target.kind === "file") return writeLines(target.path, text);
  if (target.kind === "udp") return sendUdp(target.host, target.port, text);
  return sendTcp(target.host, target.port, text);
}

function sinkDone(completed, name) {
  return completed instanceof Set && completed.has(name);
}

function sinkMark(completed, name) {
  if (completed instanceof Set) completed.add(name);
}

async function deliverExport(events, options) {
  const sinks = [];
  const completed = options.completed;
  const syslogText = options.syslog
    ? formatSyslogLines(events, { hostname: options.resource && options.resource.hostname })
    : "";
  const syslogTarget = options.syslog ? parseSyslogTarget(options.syslog) : null;
  if (options.otlpGrpc && !sinkDone(completed, "otlp-grpc")) {
    const payloads = otlpPayloads(events, options.resource);
    await deliverOtlpGrpc(options.otlpGrpc, payloads, completed);
    sinkMark(completed, "otlp-grpc");
    sinks.push("otlp-grpc");
  }
  if (options.otlp && !sinkDone(completed, "otlp")) {
    assertExportUrl(options.otlp, "otlp");
    const payloads = otlpPayloads(events, options.resource);
    const signals = [
      ["traces", payloads.traces],
      ["metrics", payloads.metrics],
      ["logs", payloads.logs],
    ];
    for (const [signal, body] of signals) {
      const key = `otlp:${signal}`;
      if (sinkDone(completed, key)) continue;
      const response = await postJson(joinUrl(options.otlp, `/v1/${signal}`), body);
      if (response.status < 200 || response.status > 299) {
        throw new Error(`otlp ${signal} returned ${response.status}`);
      }
      sinkMark(completed, key);
    }
    sinkMark(completed, "otlp");
    sinks.push("otlp");
  }
  if (options.webhook && !sinkDone(completed, "webhook")) {
    assertExportUrl(options.webhook, "webhook");
    const headers = {};
    if (options.webhookToken) headers.authorization = `Bearer ${options.webhookToken}`;
    const response = await postJson(new URL(options.webhook), {
      schema: EXPORT_SCHEMA,
      schema_status: SCHEMA_STATUS,
      events: events.map(publicExportEvent),
    }, headers);
    if (response.status < 200 || response.status > 299) {
      throw new Error(`webhook returned ${response.status}`);
    }
    sinkMark(completed, "webhook");
    sinks.push("webhook");
  }
  if (syslogTarget && (syslogTarget.kind === "udp" || syslogTarget.kind === "tcp") && !sinkDone(completed, "syslog")) {
    await writeSyslog(syslogTarget, syslogText);
    sinkMark(completed, "syslog");
    sinks.push("syslog");
  }
  if (options.jsonl && !sinkDone(completed, "jsonl")) {
    writeLines(options.jsonl, formatJsonLines(events));
    sinkMark(completed, "jsonl");
    sinks.push("jsonl");
  }
  if (syslogTarget && syslogTarget.kind !== "udp" && syslogTarget.kind !== "tcp" && !sinkDone(completed, "syslog")) {
    writeSyslog(syslogTarget, syslogText);
    sinkMark(completed, "syslog");
    sinks.push("syslog");
  }
  return sinks;
}

// Every destination is checked before anything is read or sent. A URL that
// is refused never becomes valid, so --follow must not retry it, and a
// one-shot export must not send to one destination and then refuse the next
// (VAN-409). deliverExport() still checks each one again before it sends.
function checkExportSinks(sinks) {
  if (sinks.otlp) assertExportUrl(sinks.otlp, "otlp");
  if (sinks.webhook) assertExportUrl(sinks.webhook, "webhook");
  if (sinks.otlpGrpc) {
    try {
      grpcOrigin(sinks.otlpGrpc);
    } catch (err) {
      if (err instanceof TypeError) throw new Error("otlp grpc URL is not valid");
      throw err;
    }
  }
  if (sinks.syslog) parseSyslogTarget(sinks.syslog);
}

function alertsInWindow(alerts, cutoff) {
  if (cutoff == null) return alerts;
  return alerts.filter((alert) => inWindow(alert.first_connection, cutoff));
}

function loadBundle(since, explicitAllowlist, now, includeDemo = false, originFilter = null) {
  const window = cutoffFromSince(since, now);
  if (window.error) return { error: window.error };
  const allow = loadAllowlist(explicitAllowlist);
  if (allow.error) return { error: allow.error };
  const roots = dataRoots(process.env);
  const logs = listRunLogs(roots);
  if (logs.error) return { error: logs.error };
  // VAN-590: demo runs are left out of coverage, destinations and export,
  // the same as discover and search (#58), unless --include-demo is given.
  let demoRunsSkipped = 0;
  if (!includeDemo) {
    const real = logs.logs.filter((log) => !isDemoRun(log));
    demoRunsSkipped = logs.logs.length - real.length;
    logs.logs = real;
  }
  // VAN-600: export passes an origin filter. Demo and unknown-origin runs stay out.
  const originSplit = originFilter ? splitByOrigin(logs.logs, originFilter) : null;
  if (originSplit) logs.logs = originSplit.kept;
  const mcp = listMcpRecords(roots);
  if (mcp.error) return { error: mcp.error };
  const localHost = osHostname();
  const runRecords = { running: 0, unfinished: 0 };
  for (const log of logs.logs) {
    const state = runStateOf(log, now).state;
    if (state === "running") runRecords.running += 1;
    else if (state === "unfinished") runRecords.unfinished += 1;
  }
  const all = collectObservations(logs.logs, mcp.records, localHost, null);
  const collected = window.cutoff == null
    ? all
    : collectObservations(logs.logs, mcp.records, localHost, window.cutoff);
  return {
    allowlist: allow.allowlist,
    allowlistPath: allow.path,
    observations: collected.observations,
    allObservations: all.observations,
    undatedExcluded: collected.undatedExcluded,
    runRecords,
    skippedRecords: logs.skipped.concat(mcp.skipped || []),
    cutoff: window.cutoff,
    localHost,
    platform: osPlatform(),
    machineId: readMachineId(),
    since,
    demoRunsSkipped,
    originSkipped: originSplit
      ? { demo_runs_skipped: originSplit.demo_runs_skipped, unknown_origin_runs_skipped: originSplit.unknown_origin_runs_skipped }
      : null,
  };
}

// One stderr line per skipped run record (VAN-593), also with --json
// (VAN-404): stdout still carries only the JSON.
function reportSkipped(cmd, bundle) {
  for (const item of bundle.skippedRecords || []) {
    process.stderr.write(skippedLine(cmd, item.path, item.kind));
  }
}

// Plain-text output names the left-out demo runs on stderr, so stdout (for
// example `export --jsonl=-`) carries only the command's own output.
function noteDemoSkipped(command, count) {
  if (count > 0) {
    process.stderr.write(`vantio ${command}: left out ${count} demo run(s) from vantio demo. Show them with --include-demo.\n`);
  }
}

function coverageCommand(args) {
  const { values } = parseArgsSafe("coverage", {
    args,
    options: {
      since: { type: "string", default: "all" },
      allowlist: { type: "string" },
      json: { type: "boolean", default: false },
      "include-demo": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(COVERAGE_HELP);
    return;
  }
  const bundle = loadBundle(values.since, values.allowlist, Date.now(), values["include-demo"]);
  if (bundle.error) fail("coverage", bundle.error);
  reportSkipped("coverage", bundle, values.json);
  const proc = procGapsForCoverage(bundle);
  const coverage = buildCoverage({
    observations: bundle.observations,
    allowlist: bundle.allowlist,
    allowlistPath: bundle.allowlistPath,
    localHost: bundle.localHost,
    platform: bundle.platform,
    machineId: bundle.machineId,
    since: bundle.since,
    undatedExcluded: bundle.undatedExcluded,
    runRecords: bundle.runRecords,
    procGaps: proc.processes,
    proc: { readable: proc.readable },
    procNote: proc.readable ? null : { id: "proc_unreadable", summary: proc.reason },
  });
  if (values.json) {
    const out = Object.assign({ command: "coverage" }, outputKeys(coverage, null), { skipped_records: bundle.skippedRecords.length, demo_runs_skipped: bundle.demoRunsSkipped });
    process.stdout.write(`${JSON.stringify(withSchema(out), null, 2)}\n`);
    return;
  }
  noteDemoSkipped("coverage", bundle.demoRunsSkipped);
  process.stdout.write(formatCoverageText(coverage));
}

function seenPath() {
  return join(primaryHome(), "seen-destinations.json");
}

function seenCandidates() {
  const paths = [seenPath()];
  const fallback = join(configHome(), "seen-destinations.json");
  if (!paths.includes(fallback)) paths.push(fallback);
  return paths;
}

function destinationsCommand(args) {
  const { values } = parseArgsSafe("destinations", {
    args,
    options: {
      since: { type: "string", default: "all" },
      allowlist: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "include-demo": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(DESTINATIONS_HELP);
    return;
  }
  const bundle = loadBundle(values.since, values.allowlist, Date.now(), values["include-demo"]);
  if (bundle.error) fail("destinations", bundle.error);
  reportSkipped("destinations", bundle, values.json);
  const path = seenPath();
  // Read, evaluate and write under the seen lock, so a live call's update is
  // not lost (VAN-584). A dry run only reads.
  const evaluate = () => {
    const seen = loadSeen();
    if (seen.error) return { error: seen.error };
    const result = evaluateNewDestinations(bundle.allObservations, seen.pairs, bundle.allowlist);
    if (!values["dry-run"]) {
      try {
        writeJsonAtomic(path, { schema: SEEN_SCHEMA, pairs: result.pairs });
      } catch (err) {
        return { error: `could not write ${path}: ${detailOf(err)}` };
      }
    }
    return result;
  };
  let evaluated;
  try {
    evaluated = values["dry-run"] ? evaluate() : withSeenLock(evaluate);
  } catch (err) {
    fail("destinations", detailOf(err));
  }
  if (evaluated.error) fail("destinations", evaluated.error);
  evaluated.alerts = alertsInWindow(evaluated.alerts, bundle.cutoff);
  const report = withSchema({
    command: "destinations",
    dry_run: values["dry-run"] === true,
    alerts: outputKeys(evaluated.alerts, null),
    skipped_records: bundle.skippedRecords.length,
    demo_runs_skipped: bundle.demoRunsSkipped,
  });
  if (values.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  noteDemoSkipped("destinations", bundle.demoRunsSkipped);
  process.stdout.write(formatDestinationText(evaluated.alerts));
}

function validateWebhookToken(token) {
  if (token == null || token === "") return "";
  if (typeof token !== "string" || /[\r\n]/.test(token) || token.length > 4096) {
    return { error: "webhook token is not valid" };
  }
  return token;
}

function webhookToken() {
  const token = validateWebhookToken(process.env.VANTIO_EXPORT_WEBHOOK_TOKEN);
  if (token && typeof token === "object") fail("export", token.error);
  return token;
}

async function exportCommand(args) {
  const { values } = parseArgsSafe("export", {
    args,
    options: {
      otlp: { type: "string" },
      "otlp-grpc": { type: "string" },
      jsonl: { type: "string" },
      syslog: { type: "string" },
      webhook: { type: "string" },
      since: { type: "string", default: "all" },
      allowlist: { type: "string" },
      follow: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      "include-demo": { type: "boolean", default: false },
      "include-unknown": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) {
    process.stdout.write(EXPORT_HELP);
    return;
  }
  const sinks = resolveExportSinks(values);
  const sinksRequested = Object.keys(sinks);
  if (sinksRequested.length === 0) {
    fail("export", "no destination. Set --otlp, --otlp-grpc, --jsonl, --syslog, or --webhook.");
  }
  if (values.follow && values["dry-run"]) fail("export", "--follow cannot be combined with --dry-run");
  if (values.follow && values.json) fail("export", "--follow cannot be combined with --json");
  if (values.json && (values.jsonl === "-" || values.syslog === "-")) {
    fail("export", "--json cannot be combined with stdout --jsonl or --syslog");
  }
  if (values.jsonl === "-" && values.syslog === "-") {
    fail("export", "--jsonl=- and --syslog=- both write to stdout");
  }
  // VAN-588: when stdout carries the events, the one-line status goes to
  // stderr so stdout stays one event per line.
  const statusOut = sinks.jsonl === "-" || sinks.syslog === "-" ? process.stderr : process.stdout;
  try {
    checkExportSinks(sinks);
  } catch (err) {
    fail("export", detailOf(err));
  }
  if (values.follow) {
    await runFollowExport(sinks, {
      includeDemo: values["include-demo"],
      includeUnknown: values["include-unknown"],
    });
    return;
  }
  // Export: the origin rule (VAN-600) decides demo and unknown-origin runs,
  // so the demo-only filter (VAN-590) is not applied twice.
  const bundle = loadBundle(values.since, values.allowlist, Date.now(), true, {
    includeDemo: values["include-demo"],
    includeUnknown: values["include-unknown"],
  });
  if (bundle.error) fail("export", bundle.error);
  reportSkipped("export", bundle, values.json);
  const skipped = bundle.originSkipped;
  // Plain text names left-out runs on stderr, so stdout stays the export.
  if (!values.json && skipped.demo_runs_skipped + skipped.unknown_origin_runs_skipped > 0) {
    process.stderr.write(`vantio export: left out ${skipped.demo_runs_skipped} demo run(s) and ${skipped.unknown_origin_runs_skipped} run(s) of unknown origin. Send them with --include-demo or --include-unknown.\n`);
  }
  const path = seenPath();
  const seen = loadSeen();
  if (seen.error) fail("export", seen.error);
  const evaluated = evaluateNewDestinations(bundle.allObservations, seen.pairs, bundle.allowlist);
  evaluated.alerts = alertsInWindow(evaluated.alerts, bundle.cutoff);
  const events = buildExportBundle(bundle.observations, evaluated.alerts, bundle.allowlist);
  const resource = {
    hostname: bundle.localHost,
    platform: bundle.platform,
    machineId: bundle.machineId,
  };
  if (values["dry-run"] || events.length === 0) {
    const report = withSchema({
      command: "export",
      event_schema: EXPORT_SCHEMA,
      dry_run: values["dry-run"] === true,
      events: events.length,
      alerts: evaluated.alerts.length,
      sinks: sinksRequested,
      delivered: false,
      skipped_records: bundle.skippedRecords.length,
      ...skipped,
    });
    if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    else if (events.length === 0) statusOut.write("No events.\n");
    else statusOut.write(`Dry run. ${events.length} event(s), ${evaluated.alerts.length} new destination flag(s). Nothing was sent.\n`);
    return;
  }
  let delivered;
  try {
    delivered = await deliverExport(events, Object.assign({
      webhookToken: sinks.webhook ? webhookToken() : "",
      resource,
    }, sinks));
  } catch (err) {
    fail("export", detailOf(err));
  }
  // Re-read under the seen lock after delivery and merge, so pairs that live
  // calls added while the export was sending are kept (VAN-584).
  let saved;
  try {
    saved = withSeenLock(() => {
      const fresh = loadSeen();
      if (fresh.error) return { error: fresh.error };
      const merged = evaluateNewDestinations(bundle.allObservations, fresh.pairs, bundle.allowlist);
      try {
        writeJsonAtomic(path, { schema: SEEN_SCHEMA, pairs: merged.pairs });
      } catch (err) {
        return { error: `could not write ${path}: ${detailOf(err)}` };
      }
      return {};
    });
  } catch (err) {
    saved = { error: `could not write ${path}: ${detailOf(err)}` };
  }
  if (saved.error) fail("export", saved.error);
  const report = withSchema({
    command: "export",
    event_schema: EXPORT_SCHEMA,
    dry_run: false,
    events: events.length,
    alerts: evaluated.alerts.length,
    sinks: delivered,
    delivered: true,
    skipped_records: bundle.skippedRecords.length,
    ...skipped,
  });
  if (values.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else statusOut.write(`Exported ${events.length} event(s) to ${delivered.join(", ")}.\n`);
}

function connectionDepth(conn, byPid) {
  let depth = 0;
  let current = conn && Number.isInteger(conn.pid) ? conn.pid : null;
  const seen = new Set();
  while (current != null && !seen.has(current)) {
    seen.add(current);
    depth += 1;
    const proc = byPid.get(current);
    const parent = proc && Number.isInteger(proc.ppid) ? proc.ppid : null;
    if (parent == null || !byPid.has(parent)) break;
    current = parent;
  }
  return depth;
}

function runLogFile(traceId) {
  const safe = String(traceId || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  return join(primaryHome(), "runs", `${safe}.json`);
}

// VAN-709: a child process or worker thread of a `vantio run` that loaded a
// hook (Node or Python) does not own the run record. It writes its calls to a
// part file next to the record, runs/<trace>.json.child-<pid>[-t<thread>].
// The name does not end in .json, so no reader lists it. `vantio run` merges
// the parts into the final record. A part that still says "running", or that
// cannot be read, means calls may be missing: the record counts it in
// child_processes_unfinished and reads partial.
const CHILD_PART_MARK = ".json.child-";

function childPartFile(traceId, pid, threadId) {
  const base = runLogFile(traceId);
  return `${base.slice(0, -".json".length)}${CHILD_PART_MARK}${pid}${threadId ? `-t${threadId}` : ""}`;
}

function mergeChildParts(traceId) {
  const record = runLogFile(traceId);
  const dir = dirname(record);
  const prefix = `${basename(record).slice(0, -".json".length)}${CHILD_PART_MARK}`;
  const out = { calls: [], unfinished: 0, merged: 0 };
  let names = [];
  try { names = readdirSync(dir).filter((name) => name.startsWith(prefix)); } catch { return out; }
  for (const name of names.sort()) {
    const path = join(dir, name);
    const loaded = readJsonObject(path, { nofollow: true });
    const part = loaded.json;
    if (loaded.error || !part || part.vantio_child_record !== "1" || part.trace_id !== traceId || !Array.isArray(part.calls)) {
      out.unfinished += 1;
      continue;
    }
    const pid = Number.isInteger(part.pid) ? part.pid : null;
    for (const call of part.calls) {
      if (!call || typeof call !== "object") continue;
      out.calls.push(Object.assign({}, call, {
        pid: Number.isInteger(call.pid) ? call.pid : pid,
        ppid: Number.isInteger(call.ppid) ? call.ppid : (Number.isInteger(part.ppid) ? part.ppid : null),
        program: cleanToken(call.program, 256) || cleanToken(part.program, 256),
      }));
    }
    if (part.state === "finished" && !(Number.isInteger(part.calls_dropped) && part.calls_dropped > 0)) out.merged += 1;
    else out.unfinished += 1;
    try { rmSync(path, { force: true }); } catch { /* left for the next run to ignore */ }
  }
  return out;
}

// Totals the runtime wrote, kept true after child calls were added (VAN-709).
function addChildCallsToSummary(summary, added) {
  const counted = countedCalls(added);
  if (counted.length === 0) return;
  if (summary.total_bytes !== undefined) {
    const sizes = counted.map((call) => call.bytes);
    summary.total_bytes = Number.isInteger(summary.total_bytes) && sizes.every((n) => Number.isInteger(n))
      ? summary.total_bytes + sizes.reduce((a, n) => a + n, 0)
      : null;
  }
  const failed = (call) => Boolean(call.error) || call.ok === false;
  if (Number.isInteger(summary.errors)) summary.errors += counted.filter(failed).length;
  if (Array.isArray(summary.providers)) {
    summary.providers = [...new Set([...summary.providers, ...counted.map((call) => call.provider).filter(Boolean)])];
  }
  if (summary.by_host && typeof summary.by_host === "object") {
    for (const call of counted) {
      const row = summary.by_host[call.hostname] || (summary.by_host[call.hostname] = { calls: 0, bytes: 0, errors: 0 });
      row.calls += 1;
      row.bytes += Number.isInteger(call.bytes) ? call.bytes : 0;
      row.errors += failed(call) ? 1 : 0;
    }
  }
  if (summary.by_provider && typeof summary.by_provider === "object") {
    for (const call of counted) {
      const key = call.provider || "unknown";
      const row = summary.by_provider[key] || (summary.by_provider[key] = { calls: 0, bytes: 0 });
      row.calls += 1;
      row.bytes += Number.isInteger(call.bytes) ? call.bytes : 0;
    }
  }
}

function wrappedScope(prior, procSampling) {
  const list = (value) => (Array.isArray(value) ? value.filter((v) => typeof v === "string" && v) : []);
  const before = prior && typeof prior === "object" ? prior : {};
  return {
    runtimes: list(before.runtimes),
    hooks: list(before.hooks),
    proc_sampling: procSampling === true || before.proc_sampling === true,
  };
}

// VAN-594: the run's W3C ids in a record `vantio run` writes. A record a
// runtime hook already wrote keeps its own ids. Otherwise a valid TRACEPARENT
// is reused and an invalid one is ignored, as in the Node and Python writers.
function wrappedRunOtel(existing, env) {
  const prior = existing && existing.otel && typeof existing.otel === "object" ? existing.otel : null;
  if (prior && isTraceId(prior.trace_id) && isSpanId(prior.span_id)) return prior;
  const parent = parseTraceparent(env && env.TRACEPARENT);
  return {
    trace_id: parent ? parent.trace_id : randomTraceId(),
    span_id: randomSpanId(),
    parent_span_id: parent ? parent.span_id : null,
  };
}

function recordWrappedRun(input) {
  const traceId = input.traceId;
  const path = runLogFile(traceId);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  let existing = null;
  if (existsSync(path)) {
    const loaded = readJsonObject(path, { nofollow: true });
    if (loaded.error) throw new Error(`could not read ${path}: ${detailOf(loaded.error)}`);
    if (loaded.json && loaded.json.vantio_run_log === "1") existing = loaded.json;
  }
  const calls = existing && Array.isArray(existing.calls) ? existing.calls.map((call) => ({ ...call })) : [];
  const listedBefore = calls.length;
  // VAN-709: calls from child processes and worker threads, at the final write.
  const children = input.running ? null : mergeChildParts(traceId);
  if (children) for (const call of children.calls) calls.push(call);
  const seenDest = new Set(calls.map((call) => normalizeHost(call.hostname)).filter(Boolean));
  // Sockets that a call above already records by name. The interceptor and
  // the Python SDK list them as remote_addresses (VAN-407).
  const recordedSockets = new Set();
  for (const call of calls) {
    if (!call || !Array.isArray(call.remote_addresses)) continue;
    for (const remote of call.remote_addresses) {
      if (!remote || typeof remote.address !== "string" || !Number.isInteger(remote.port)) continue;
      recordedSockets.add(`${canonicalIp(remote.address)}|${remote.port}`);
    }
  }
  const byPid = new Map();
  for (const proc of input.processes || []) {
    if (proc && Number.isInteger(proc.pid)) byPid.set(proc.pid, proc);
  }
  const ordered = (input.connections || []).slice().sort((left, right) => (
    connectionDepth(right, byPid) - connectionDepth(left, byPid)
  ));
  const stamp = new Date().toISOString();
  for (const conn of ordered) {
    const destination = normalizeHost(conn.destination) || cleanToken(conn.destination, 253);
    if (!destination || seenDest.has(destination)) continue;
    if (typeof conn.ip === "string" && recordedSockets.has(`${canonicalIp(conn.ip)}|${conn.port}`)) continue;
    seenDest.add(destination);
    calls.push({
      hostname: destination,
      provider: null,
      method: null,
      path: null,
      scheme: null,
      request_bytes: null,
      bytes: 0,
      status: null,
      ok: null,
      content_type: null,
      duration_ms: null,
      action: "OBSERVED",
      ts: stamp,
      mediation: "proc_socket",
      port: Number.isInteger(conn.port) ? conn.port : null,
      pid: Number.isInteger(conn.pid) ? conn.pid : null,
      ppid: Number.isInteger(conn.ppid) ? conn.ppid : null,
      program: cleanToken(conn.program, 256),
    });
  }
  // VAN-594: a call seen only from /proc gets its own span id, a child of the
  // run's root span. A row that already has one keeps it across writes.
  for (const call of calls) {
    if (call.mediation === "proc_socket" && !isSpanId(call.span_id)) call.span_id = randomSpanId();
  }
  const processes = [];
  const seenPid = new Set();
  const root = {
    pid: Number.isInteger(input.pid) ? input.pid : null,
    ppid: Number.isInteger(input.ppid) ? input.ppid : null,
    program: cleanToken(input.program, 256) || "unknown",
  };
  if (root.pid != null) {
    processes.push(root);
    seenPid.add(root.pid);
  }
  for (const proc of input.processes || []) {
    if (proc.pid == null || seenPid.has(proc.pid)) continue;
    seenPid.add(proc.pid);
    processes.push({
      pid: proc.pid,
      ppid: Number.isInteger(proc.ppid) ? proc.ppid : null,
      program: cleanToken(proc.program, 256) || "unknown",
    });
  }
  // VAN-590: a truncated record lists only some of its calls. Its summary
  // already counts the rest, so the calls added here are added to it.
  const prior = existing && existing.truncated === true && existing.summary
    && Number.isInteger(existing.summary.total_calls) && Number.isInteger(existing.summary.calls_without_host)
    ? existing.summary
    : null;
  const added = calls.slice(listedBefore);
  const countedNow = prior
    ? prior.total_calls + countedCalls(added).length
    : countedCalls(calls).length;
  const noHostNow = prior
    ? prior.calls_without_host + (added.length - countedCalls(added).length)
    : calls.length - countedCalls(calls).length;
  const hosts = prior && Array.isArray(prior.hosts)
    ? [...new Set([...prior.hosts, ...seenDest])]
    : [...seenDest];
  const log = Object.assign({}, existing || {}, {
    vantio_run_log: "1",
    // A record this run did not start keeps its version. A legacy record stays
    // legacy (VAN-593); a new one is schema v3.
    schema_version: existing ? (existing.schema_version || 2) : RUN_RECORD_SCHEMA_VERSION,
    plane: "optics",
    data_note: "Metadata only. Prompts and completions are never stored.",
    trace_id: traceId,
    program: (existing && existing.program) || root.program,
    pid: (existing && existing.pid) || root.pid,
    ppid: existing && existing.ppid != null ? existing.ppid : root.ppid,
    system_hostname: (existing && existing.system_hostname) || osHostname(),
    platform: (existing && existing.platform) || osPlatform(),
    started_at: (existing && existing.started_at) || input.startedAt || stamp,
    generated_at: stamp,
    calls,
    processes,
    // The same counting rule as the runtime that wrote the file (VAN-394): a
    // call with no known host is left out of the count and counted apart.
    summary: Object.assign({}, existing && existing.summary, {
      total_calls: countedNow,
      calls_without_host: noHostNow,
      hosts,
    }),
    socket_observation: "read_only_proc",
    // VAN-600: `vantio run` started this program, so the record is real
    // traffic unless the writer already said otherwise. Scope keeps the
    // runtime hooks that wrote the file and adds /proc sampling.
    origin: (existing && existing.origin) || "real",
    scope: wrappedScope(existing && existing.scope, input.procSampling),
    truncated: existing && typeof existing.truncated === "boolean" ? existing.truncated : false,
    otel: wrappedRunOtel(existing, input.env || process.env),
  });
  // Fields schema v3 requires, for a record that no runtime wrote (a program
  // Optics only saw from /proc). A runtime's own values are kept.
  if (log.cli_version === undefined) log.cli_version = CLI_VERSION;
  if (children) {
    if (children.calls.length) addChildCallsToSummary(log.summary, children.calls);
    log.child_processes_unfinished = children.unfinished;
  }
  if (!input.running && Number.isInteger(input.samplerIntervalMs)) {
    log.sampler_interval_ms = input.samplerIntervalMs;
    log.sampling_gap = samplingGap(log, input);
  }
  if (log.summary.total_bytes === undefined) {
    // What readers already derive from the calls: a sum, or null when a size is unknown.
    const sizes = countedCalls(calls).map((call) => call.bytes);
    log.summary.total_bytes = sizes.every((n) => Number.isInteger(n)) ? sizes.reduce((a, n) => a + n, 0) : null;
  }
  if (!log.residual || typeof log.residual !== "object") {
    log.residual = { note: "Metadata only. Destinations seen from /proc while the program ran. Bodies and header values are not read." };
  }
  const wasRunning = Boolean(existing && existing.run_state === "running");
  if (input.running) {
    log.run_state = "running";
    log.update_interval_ms = Number.isInteger(input.updateIntervalMs) ? input.updateIntervalMs : RUN_RECORD_INTERVAL_DEFAULT_MS;
  } else {
    // The program is over. This record replaces a running one if there was one.
    delete log.run_state;
    delete log.update_interval_ms;
    const started = Date.parse(log.started_at);
    if (wasRunning && !Number.isNaN(started)) log.duration_ms = Math.max(0, Date.parse(stamp) - started);
    if (Object.prototype.hasOwnProperty.call(input, "exitCode") || input.signal) {
      log.exit_code = Number.isInteger(input.exitCode) ? input.exitCode : null;
      log.exit_signal = input.signal || null;
    }
  }
  if (log.duration_ms === undefined) {
    const began = Date.parse(log.started_at);
    log.duration_ms = Number.isNaN(began) ? null : Math.max(0, Date.parse(stamp) - began);
  }
  writeRunFileAtomic(path, log);
  return { path, log };
}

function readProcGaps(observations, options) {
  const covered = [];
  for (const observation of observations || []) {
    if (observation.pid == null || !observation.program) continue;
    covered.push({ pid: observation.pid, program: observation.program });
  }
  const opts = options || {};
  const procRoot = opts.procRoot || (process.platform === "linux" ? "/proc" : null);
  if (!procRoot) {
    return {
      readable: false,
      reason: "This system has no local process table to read.",
      processes: [],
    };
  }
  return discoverUncovered({
    procRoot,
    hostsPath: opts.hostsPath || "/etc/hosts",
    covered,
    selfPid: opts.selfPid != null ? opts.selfPid : process.pid,
    isAiHost: opts.isAiHost || ((host, port) => catalogInScope(host, port, LLM_HOSTS)),
  });
}

function procGapsForCoverage(bundle, options) {
  const source = bundle && Array.isArray(bundle.allObservations)
    ? bundle.allObservations
    : (bundle && bundle.observations) || [];
  return readProcGaps(source, options);
}

function localClock(value) {
  const date = value instanceof Date ? value : new Date(value || Date.now());
  if (Number.isNaN(date.getTime())) return null;
  const part = (number) => String(number).padStart(2, "0");
  return `${part(date.getHours())}:${part(date.getMinutes())}:${part(date.getSeconds())}`;
}

function formatLiveAlert(event) {
  return [
    "New destination",
    `  First connection: ${event.clock || "time not recorded"}`,
    `  Destination: ${event.destination}`,
    `  Program: ${event.program}`,
    "",
  ].join("\n");
}

function liveJournalPath() {
  return join(primaryHome(), "live.jsonl");
}

// VANTIO_LIVE_JOURNAL_MAX_BYTES: ASCII digits, at least 4096. Anything else
// gives the default (64 MiB). The Python SDK uses the same rule.
function liveJournalMaxBytes(value) {
  const raw = String(value == null ? process.env.VANTIO_LIVE_JOURNAL_MAX_BYTES || "" : value).trim();
  if (!/^[0-9]+$/.test(raw)) return LIVE_JOURNAL_MAX_BYTES_DEFAULT;
  const n = Number(raw);
  if (!Number.isSafeInteger(n)) return LIVE_JOURNAL_MAX_BYTES_DEFAULT;
  return Math.max(LIVE_JOURNAL_MAX_BYTES_MIN, n);
}

// The lock is held only while seen-destinations.json is rewritten, which takes
// milliseconds. A lock older than this was left by a process that died while
// holding it (SIGKILL, OOM), and is taken over (VAN-386).
const SEEN_LOCK_STALE_MS = 10000;
// A busy lock on a live call is retried from a timer, never on the caller's
// stack. The first retry is quick; later ones back off to this ceiling.
const SEEN_RETRY_MAX_MS = 50;
// At process exit, pending first sightings may wait this long for the lock.
const SEEN_EXIT_BUDGET_MS = 500;
// A waiting sighting is dropped (and reported) after this long. A stale lock
// is taken over after SEEN_LOCK_STALE_MS, so this is longer than that.
const SEEN_PENDING_BUDGET_MS = SEEN_LOCK_STALE_MS + 5000;

function pauseSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    /* no Atomics: fall back to retrying at once */
  }
}

// The pid that holds a lock, from the `owner` file its holder writes inside
// the lock directory (Node and Python). Null when there is no such file.
function lockOwner(lock) {
  try {
    const text = readFileSync(join(lock, "owner"), "utf8").trim();
    return /^[0-9]+$/.test(text) ? text : null;
  } catch {
    return null;
  }
}

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !(err && err.code === "ESRCH");
  }
}

// A lock is stale when its holder is gone: its owner pid is not running on
// this host (SIGKILL, OOM). With no owner file it is stale after
// SEEN_LOCK_STALE_MS (VAN-386); with a live owner, after LOCK_OWNER_STALE_MS,
// in case the pid was reused.
const LOCK_OWNER_STALE_MS = 60000;

function takeStaleLock(lock) {
  const owner = lockOwner(lock);
  const ownerDead = owner != null && Number(owner) !== process.pid && !pidAlive(Number(owner));
  const limit = owner != null ? LOCK_OWNER_STALE_MS : SEEN_LOCK_STALE_MS;
  if (!ownerDead) {
    let mtime;
    try {
      mtime = statSync(lock).mtimeMs;
    } catch {
      return true; // gone already: try mkdir again
    }
    if (Date.now() - mtime <= limit) return false;
  }
  // Move it aside first, so two processes cannot both delete and recreate it.
  const aside = `${lock}.stale-${process.pid}-${Date.now()}`;
  try {
    renameSync(lock, aside);
  } catch {
    return true; // another process moved it first
  }
  try {
    // Between our check and our rename, another process may have taken over
    // and made a fresh lock. If what we moved is not the stale one, put it back.
    const still = lockOwner(aside) === owner
      && (ownerDead || Date.now() - statSync(aside).mtimeMs > limit);
    if (!still) {
      try { renameSync(aside, lock); } catch { /* it re-created one; ours is extra */ }
      return false;
    }
  } catch {
    return true;
  }
  try { rmSync(aside, { recursive: true, force: true }); } catch { /* best effort */ }
  return true;
}

function seenLockPath() {
  return join(primaryHome(), "seen.lock");
}

// One attempt, no waiting. True when this process now holds the lock. The
// holder's pid goes in `owner`, so a lock left by a killed process is taken
// over at once instead of after SEEN_LOCK_STALE_MS. Used for seen.lock and
// journal.lock.
function tryTakeSeenLock(lock) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      mkdirSync(lock);
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      if (!takeStaleLock(lock)) return false;
      continue;
    }
    try { writeFileSync(join(lock, "owner"), String(process.pid)); } catch { /* the age rule still applies */ }
    return true;
  }
  return false;
}

function releaseSeenLock(lock) {
  try { rmSync(lock, { recursive: true }); } catch { /* lock already gone */ }
}

// Waits for the lock. Used by CLI commands (destinations, export) and at
// process exit, never on a live call's path. A CLI command waits up to the
// stale-lock age, after which a dead holder's lock is taken over.
function withSeenLock(fn, budgetMs) {
  const budget = Number.isFinite(budgetMs) ? budgetMs : SEEN_LOCK_STALE_MS;
  mkdirSync(primaryHome(), { recursive: true, mode: 0o700 });
  const lock = seenLockPath();
  const started = Date.now();
  while (!tryTakeSeenLock(lock)) {
    if (Date.now() - started > budget) throw new Error("seen destination file is busy");
    pauseSync(5);
  }
  try {
    return fn();
  } finally {
    releaseSeenLock(lock);
  }
}

// Per-process state for live calls (VAN-584). A destination this process has
// already recorded takes no lock and does not touch seen-destinations.json.
const liveState = {
  known: new Map(), // `${home}\0${pairKey}` -> authority
  pending: [], // first sightings waiting for a busy lock, in call order
  pendingKeys: new Set(),
  retryTimer: null,
  retryAttempt: 0,
  journal: [], // { home, line } not yet appended to live.jsonl, in call order
  journalTimer: null,
  journalRetry: false,
  gaps: new Map(), // home -> lines dropped and not yet noted in that journal
  // Lines that never reached live.jsonl, by reason. Reported at exit.
  dropped: { queue_full: 0, exit_timeout: 0, write_error: 0, sighting_failed: 0 },
  deferred: 0, // first sightings queued because the seen lock was busy
  exitFlushed: false,
  exitHooked: false,
};

function liveObservation(host, call, meta) {
  const source = meta || {};
  const when = call.ts || new Date().toISOString();
  return {
    seq: 0,
    kind: "connection",
    program: source.program || "unknown",
    destination: host,
    display: host,
    time: when,
    trace_id: source.trace_id || null,
    pid: Number.isInteger(source.pid) ? source.pid : null,
    method: cleanToken(call.method, 16),
    path: stripPath(call.path),
    bytes: callBytes(call),
    http_status: normalizeHttpStatus(call.status != null ? call.status : call.httpStatus),
    mediation: cleanToken(call.mediation, 64),
    provider: cleanToken(call.provider, 64),
    system_hostname: cleanToken(source.system_hostname, 253),
    // VAN-600: where the line came from, like the run record.
    origin: source.origin === "real" || source.origin === "demo" ? source.origin : null,
  };
}

function liveEvent(observation, alert, authority) {
  return {
    schema: LIVE_SCHEMA,
    kind: alert ? "new_destination" : "observation",
    flag: alert ? "new_destination" : null,
    flag_label: alert ? "New destination" : null,
    clock: localClock(observation.time),
    time: observation.time,
    program: observation.program,
    destination: observation.display,
    trace_id: observation.trace_id,
    pid: observation.pid,
    method: observation.method,
    path: observation.path,
    bytes: observation.bytes,
    http_status: observation.http_status,
    authority,
    system_hostname: observation.system_hostname,
    // VAN-600: a live line says where it came from, like the run record.
    ...(observation.origin ? { origin: observation.origin } : {}),
  };
}

// ── live.jsonl: one lock for every append and every rotation ────────────────
// (VAN-584 + VAN-590.) Node and Python append to live.jsonl, and rotate it,
// only while holding <home>/journal.lock. The file is opened by path under
// the lock, so no line lands in a file that was already renamed to
// live.jsonl.1, and two writers never rotate at once. The lock is only ever
// tried once on a call's path; it is waited for only at exit and by readers
// that register (below). The seen lock is never held while waiting for it.
//
// Readers that follow the journal (`export --follow`, `tail --follow`) write
// their position to <home>/live.readers/<pid>.json. A writer does not rotate
// over a live.jsonl.1 that a running reader has not finished: the journal
// grows past the limit instead, up to liveJournalHoldBytes(). Past
// that it is rotated anyway, and the lines the slowest reader had not read
// are counted in a `journal_gap` line at the top of the new file.
//
// Lines that are dropped on purpose are counted, never silent: a full queue
// and a forced rotation write a `journal_gap` line with the count, and every
// drop (also a lock still busy at exit, or a write error) is reported on
// stderr at exit.
const LIVE_JOURNAL_FLUSH_MS = 250;
const LIVE_JOURNAL_BATCH = 64;
const LIVE_JOURNAL_QUEUE_MAX = 10000;
const LIVE_JOURNAL_RETRY_MS = 5;
const LIVE_JOURNAL_EXIT_BUDGET_MS = 2000;
const LIVE_JOURNAL_HOLD_FACTOR = 4;
const LIVE_JOURNAL_HOLD_MIN_BYTES = 4 * 1024 * 1024;

// How far live.jsonl may grow while a reader finishes live.jsonl.1: four
// times the limit, and at least 4 MiB, so a small limit does not outrun a
// reader that polls every 200 ms. Python uses the same rule.
function liveJournalHoldBytes() {
  return Math.max(liveJournalMaxBytes() * LIVE_JOURNAL_HOLD_FACTOR, LIVE_JOURNAL_HOLD_MIN_BYTES);
}
const LIVE_READERS_DIR = "live.readers";

function journalLockPath(home) {
  return join(home, "journal.lock");
}

// Takes the journal lock of `home`, waiting up to budgetMs (0: one try).
function takeJournalLock(home, budgetMs) {
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = journalLockPath(home);
  const started = Date.now();
  while (!tryTakeSeenLock(lock)) {
    if (!(budgetMs > 0) || Date.now() - started > budgetMs) return null;
    pauseSync(2);
  }
  return lock;
}

function journalGapLine(reason, count) {
  return `${JSON.stringify({
    schema: LIVE_SCHEMA,
    kind: "journal_gap",
    reason,
    lines_dropped: count,
    time: new Date().toISOString(),
    pid: process.pid,
  })}\n`;
}

// Readers following this home's journal now: [{ pid, ino, offset }]. A file
// left by a reader that is no longer running is removed.
function liveReaders(home) {
  const dir = join(home, LIVE_READERS_DIR);
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const readers = [];
  for (const name of names) {
    const match = /^([0-9]+)\.json$/.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (!pidAlive(pid)) {
      try { rmSync(join(dir, name), { force: true }); } catch { /* another writer removed it */ }
      continue;
    }
    try {
      const cursor = JSON.parse(readFileSync(join(dir, name), "utf8"));
      if (typeof cursor.ino === "string" && Number.isSafeInteger(cursor.offset)) {
        readers.push({ pid, ino: cursor.ino, offset: cursor.offset });
      }
    } catch { /* half-written by a rename-less writer: skip this round */ }
  }
  return readers;
}

function countNewlines(path, from) {
  let fd;
  let count = 0;
  try {
    fd = openSync(path, "r");
    const buf = Buffer.alloc(1 << 20);
    let at = Math.max(0, from);
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, at);
      if (n <= 0) break;
      for (let i = 0; i < n; i += 1) if (buf[i] === 0x0a) count += 1;
      at += n;
    }
  } catch {
    /* unreadable: count what was read */
  } finally {
    if (fd != null) try { closeSync(fd); } catch { /* closed */ }
  }
  return count;
}

// Caller holds the journal lock. live.jsonl has `size` bytes and is full.
// Returns the new file's size, or -1 when the rotation is held for a reader.
function rotateJournalLocked(home, path, size) {
  const older = `${path}.1`;
  let olderIno = null;
  try {
    olderIno = statSync(older, { bigint: true }).ino.toString();
  } catch { /* no older file */ }
  let lost = 0;
  let behind = [];
  if (olderIno != null) {
    behind = liveReaders(home).filter((reader) => reader.ino === olderIno);
    if (behind.length) {
      if (size < liveJournalHoldBytes()) return -1;
      lost = countNewlines(older, Math.min(...behind.map((reader) => reader.offset)));
    }
  }
  renameSync(path, older);
  if (lost === 0) return 0;
  // The readers left behind now start at the top of the new live.jsonl.1, so
  // it is held for them again, and they reach the gap line after it.
  let movedIno = null;
  try { movedIno = statSync(older, { bigint: true }).ino.toString(); } catch { /* renamed again */ }
  for (const reader of behind) {
    if (movedIno == null) break;
    try {
      writeJsonAtomic(join(home, LIVE_READERS_DIR, `${reader.pid}.json`), { pid: reader.pid, ino: movedIno, offset: 0 });
    } catch { /* that reader is not held for */ }
  }
  const gap = journalGapLine("rotation_forced", lost);
  appendFileSync(path, gap, { mode: 0o600 });
  return Buffer.byteLength(gap);
}

// Caller holds the journal lock. Appends `lines` in order. The size is
// checked before each line, so a file passes the limit by at most one line.
function appendJournalLocked(home, lines) {
  const path = join(home, "live.jsonl");
  const max = liveJournalMaxBytes();
  let size = 0;
  try {
    size = statSync(path).size;
  } catch { /* no journal yet */ }
  let held = false;
  let chunk = "";
  for (const line of lines) {
    if (!held && size >= max) {
      if (chunk) appendFileSync(path, chunk, { mode: 0o600 });
      chunk = "";
      const next = rotateJournalLocked(home, path, size);
      if (next < 0) held = true;
      else size = next;
    }
    chunk += line;
    size += Buffer.byteLength(line);
  }
  if (chunk) appendFileSync(path, chunk, { mode: 0o600 });
}

function noteJournalDrop(reason, count, home) {
  if (!(count > 0)) return;
  liveState.dropped[reason] += count;
  if (home != null) liveState.gaps.set(home, (liveState.gaps.get(home) || 0) + count);
}

// Writes the queued lines, home by home. budgetMs 0 tries each lock once.
// Returns false when a lock was busy and lines are still queued.
function flushLiveJournal(budgetMs) {
  if (liveState.journalTimer) {
    clearTimeout(liveState.journalTimer);
    liveState.journalTimer = null;
  }
  while (liveState.journal.length || liveState.gaps.size) {
    const home = liveState.journal.length ? liveState.journal[0].home : liveState.gaps.keys().next().value;
    let count = 0;
    while (count < liveState.journal.length && liveState.journal[count].home === home) count += 1;
    let lock;
    try {
      lock = takeJournalLock(home, budgetMs);
    } catch {
      liveState.journal.splice(0, count);
      liveState.gaps.delete(home);
      noteJournalDrop("write_error", count, null);
      continue;
    }
    if (!lock) return false;
    const batch = liveState.journal.splice(0, count).map((item) => item.line);
    const gap = liveState.gaps.get(home) || 0;
    liveState.gaps.delete(home);
    try {
      if (gap > 0) batch.push(journalGapLine("queue_full", gap));
      appendJournalLocked(home, batch);
    } catch {
      noteJournalDrop("write_error", count, null);
    } finally {
      releaseSeenLock(lock);
    }
  }
  return true;
}

function writeLiveJournalBatch() {
  liveState.journalTimer = null;
  liveState.journalRetry = !flushLiveJournal(0);
  if (liveState.journal.length || liveState.gaps.size) scheduleLiveJournal();
}

// Flushed by an unref'd timer every LIVE_JOURNAL_FLUSH_MS, at once when
// LIVE_JOURNAL_BATCH lines wait, and at exit. A busy lock is retried soon.
function scheduleLiveJournal() {
  let wait;
  if (liveState.journalRetry) wait = LIVE_JOURNAL_RETRY_MS;
  else if (liveState.journal.length >= LIVE_JOURNAL_BATCH) wait = 0;
  else wait = LIVE_JOURNAL_FLUSH_MS;
  if (liveState.journalTimer) {
    if (wait !== 0) return;
    clearTimeout(liveState.journalTimer);
  }
  liveState.journalTimer = setTimeout(writeLiveJournalBatch, wait);
  if (liveState.journalTimer.unref) liveState.journalTimer.unref();
}

function queueLiveJournal(home, event) {
  if (liveState.journal.length >= LIVE_JOURNAL_QUEUE_MAX) {
    noteJournalDrop("queue_full", 1, home);
  } else {
    liveState.journal.push({ home, line: `${JSON.stringify(event)}\n` });
  }
  scheduleLiveJournal();
}

function liveJournalStats() {
  const d = liveState.dropped;
  return {
    queued: liveState.journal.length,
    dropped: Object.assign({}, d),
    // Run-record fields (VAN-584 + VAN-590, read by VAN-600).
    calls_deferred: liveState.deferred,
    journal_lines_dropped: d.queue_full + d.exit_timeout + d.write_error,
  };
}

// Caller holds the seen lock. Reads the files, writes seen-destinations.json
// only when the pair is not there yet, and appends the journal line.
function recordFirstSighting(observation, cacheKey, flushNow = true) {
  const allow = loadAllowlist(null);
  if (allow.error) throw new Error(allow.error);
  const seen = loadSeen();
  if (seen.error) throw new Error(seen.error);
  const key = pairKey(observation);
  const already = seen.pairs.some((pair) => pair
    && typeof pair.program === "string"
    && typeof pair.destination === "string"
    && `${pair.kind || "connection"}\n${pair.program}\n${pair.destination}` === key);
  const evaluated = evaluateNewDestinations([observation], seen.pairs, allow.allowlist);
  // Skip the write only when the primary file already holds the pair. A pair
  // found in the ~/.vantio fallback is still copied to the primary file.
  if (!already || seen.path !== seenPath()) {
    writeJsonAtomic(seenPath(), { schema: SEEN_SCHEMA, pairs: evaluated.pairs });
  }
  const alert = evaluated.alerts[0] || null;
  const authority = alert ? alert.authority : authorityFor(observation, allow.allowlist);
  liveState.known.set(cacheKey, authority);
  const event = liveEvent(observation, alert, authority);
  // Queued behind earlier lines, so the journal keeps call order, and written
  // now when the journal lock is free (one try; else the timer retries).
  queueLiveJournal(primaryHome(), event);
  if (flushNow) flushQueuedNow();
  return event;
}

// One try for the journal lock; when it is busy, the timer retries soon.
function flushQueuedNow() {
  if (!flushLiveJournal(0)) {
    liveState.journalRetry = true;
    scheduleLiveJournal();
  }
}

// Caller holds the seen lock of `home`, and VANTIO_HOME names it.
function takePending(home) {
  const items = liveState.pending.filter((item) => item.home === home);
  liveState.pending = liveState.pending.filter((item) => item.home !== home);
  liveState.pendingKeys = new Set(liveState.pending.map((item) => item.cacheKey));
  return items;
}

function drainPendingLocked(home) {
  const items = takePending(home);
  const done = [];
  for (const item of items) {
    try {
      // A later call to a destination recorded earlier in this drain needs
      // no second read or write of the seen file.
      if (liveState.known.has(item.cacheKey)) {
        const event = liveEvent(item.observation, null, liveState.known.get(item.cacheKey));
        queueLiveJournal(home, event);
        done.push({ item, event, error: null });
        continue;
      }
      done.push({ item, event: recordFirstSighting(item.observation, item.cacheKey, false), error: null });
    } catch (err) {
      done.push({ item, event: null, error: err });
    }
  }
  flushQueuedNow();
  return done;
}

function reportPending(done) {
  for (const { item, event, error } of done) {
    if (error) noteJournalDrop("sighting_failed", 1, null);
    if (typeof item.onLater !== "function") continue;
    try { item.onLater(event, error); } catch { /* the reporter must not throw */ }
  }
}

// Each home's lock is tried once per round, so a lock held in one home does
// not hold up sightings for another.
function retryPending() {
  liveState.retryTimer = null;
  const oldest = new Map();
  for (const item of liveState.pending) if (!oldest.has(item.home)) oldest.set(item.home, item.queuedAt);
  let progressed = false;
  for (const [home, queuedAt] of oldest) {
    const lock = join(home, "seen.lock");
    let held = false;
    try {
      held = tryTakeSeenLock(lock);
    } catch (err) {
      reportPending(takePending(home).map((item) => ({ item, event: null, error: err })));
      continue;
    }
    if (!held) {
      if (Date.now() - queuedAt > SEEN_PENDING_BUDGET_MS) {
        const busy = new Error("seen destination file is busy");
        reportPending(takePending(home).map((item) => ({ item, event: null, error: busy })));
      }
      continue;
    }
    progressed = true;
    let done;
    const previous = process.env.VANTIO_HOME;
    try {
      process.env.VANTIO_HOME = home;
      done = drainPendingLocked(home);
    } finally {
      if (previous == null) delete process.env.VANTIO_HOME;
      else process.env.VANTIO_HOME = previous;
      releaseSeenLock(lock);
    }
    reportPending(done);
  }
  liveState.retryAttempt = progressed ? 0 : liveState.retryAttempt + 1;
  if (liveState.pending.length) schedulePendingRetry();
}

function schedulePendingRetry() {
  if (liveState.retryTimer) return;
  const wait = Math.min(SEEN_RETRY_MAX_MS, 2 ** Math.min(liveState.retryAttempt, 6));
  liveState.retryTimer = setTimeout(retryPending, wait);
  if (liveState.retryTimer.unref) liveState.retryTimer.unref();
}

// Runs once: from the interceptor's exit handler (so the run record gets the
// final counts) or from this module's own exit hook, whichever is first.
function flushLiveAtExit() {
  if (liveState.exitFlushed) return;
  liveState.exitFlushed = true;
  if (liveState.retryTimer) {
    clearTimeout(liveState.retryTimer);
    liveState.retryTimer = null;
  }
  while (liveState.pending.length) {
    const home = liveState.pending[0].home;
    const previous = process.env.VANTIO_HOME;
    let done;
    try {
      process.env.VANTIO_HOME = home;
      done = withSeenLock(() => drainPendingLocked(home), SEEN_EXIT_BUDGET_MS);
    } catch (err) {
      done = takePending(home).map((item) => ({ item, event: null, error: err }));
    } finally {
      if (previous == null) delete process.env.VANTIO_HOME;
      else process.env.VANTIO_HOME = previous;
    }
    reportPending(done);
  }
  if (!flushLiveJournal(LIVE_JOURNAL_EXIT_BUDGET_MS)) {
    noteJournalDrop("exit_timeout", liveState.journal.length, null);
    liveState.journal = [];
    liveState.gaps.clear();
  }
  reportJournalDrops();
}

// One stderr line at exit when any journal line was dropped, with the count
// for each reason.
function reportJournalDrops() {
  const counts = Object.entries(liveState.dropped).filter(([, n]) => n > 0);
  if (!counts.length) return;
  const total = counts.reduce((sum, [, n]) => sum + n, 0);
  const detail = counts.map(([reason, n]) => `${reason}=${n}`).join(", ");
  try {
    process.stderr.write(`[ ∅ VANTIO ] live journal: ${total} line(s) not written (${detail})\n`);
  } catch { /* stderr closed */ }
}

function hookLiveExit() {
  if (liveState.exitHooked) return;
  liveState.exitHooked = true;
  process.on("exit", flushLiveAtExit);
}

// Returns the live event at once when it can. A destination this process has
// seen before takes no lock and does not write seen-destinations.json. A first
// sighting tries the lock once; when it is busy, the call is not held up: the
// sighting waits in a queue retried from a timer, `onLater(event, error)` gets
// the result, and the return value is `{ deferred: true }`.
function noteLiveCall(call, meta, onLater) {
  if (!call || typeof call !== "object") return null;
  const host = normalizeHost(call.hostname);
  if (!host) return null;
  const observation = liveObservation(host, call, meta);
  const home = primaryHome();
  const cacheKey = `${home}\0${pairKey(observation)}`;
  hookLiveExit();
  if (liveState.known.has(cacheKey) && !liveState.pendingKeys.has(cacheKey)) {
    const event = liveEvent(observation, null, liveState.known.get(cacheKey));
    queueLiveJournal(home, event);
    return event;
  }
  const defer = () => {
    liveState.deferred += 1;
    liveState.pending.push({ observation, cacheKey, home, onLater, queuedAt: Date.now() });
    liveState.pendingKeys.add(cacheKey);
    schedulePendingRetry();
    return { deferred: true, flag: null };
  };
  // Keep call order behind sightings already waiting for this home.
  if (liveState.pending.some((item) => item.home === home)) return defer();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const lock = join(home, "seen.lock");
  if (!tryTakeSeenLock(lock)) return defer();
  try {
    return recordFirstSighting(observation, cacheKey);
  } finally {
    releaseSeenLock(lock);
  }
}

function noteWrappedSocket(conn, meta, onLater) {
  if (!conn || typeof conn !== "object") return null;
  const destination = normalizeHost(conn.destination) || cleanToken(conn.destination, 253);
  if (!destination) return null;
  return noteLiveCall({
    hostname: destination,
    bytes: 0,
    ts: new Date().toISOString(),
    mediation: "proc_socket",
  }, {
    program: cleanToken(conn.program, 256) || "unknown",
    trace_id: meta && meta.trace_id,
    pid: Number.isInteger(conn.pid) ? conn.pid : null,
    system_hostname: meta && meta.system_hostname,
    origin: "real",
  }, onLater);
}

function envText(value) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

function resolveExportSinks(values) {
  const sinks = {};
  const otlp = values.otlp || envText(process.env.VANTIO_EXPORT_OTLP);
  const otlpGrpc = values["otlp-grpc"] || envText(process.env.VANTIO_EXPORT_OTLP_GRPC);
  const jsonl = values.jsonl || envText(process.env.VANTIO_EXPORT_JSONL);
  const syslog = values.syslog || envText(process.env.VANTIO_EXPORT_SYSLOG);
  const webhook = values.webhook || envText(process.env.VANTIO_EXPORT_WEBHOOK);
  if (otlp) sinks.otlp = otlp;
  if (otlpGrpc) sinks.otlpGrpc = otlpGrpc;
  if (jsonl) sinks.jsonl = jsonl;
  if (syslog) sinks.syslog = syslog;
  if (webhook) sinks.webhook = webhook;
  return sinks;
}

function backoffMs(attempt) {
  const step = Number.isFinite(attempt) && attempt > 0 ? attempt : 0;
  return Math.min(10000, 250 * (2 ** step));
}

function createFollowBuffer(max) {
  const limit = max || LIVE_BUFFER_MAX;
  const items = [];
  let dropped = 0;
  return {
    push(event) {
      items.push(event);
      while (items.length > limit) {
        items.shift();
        dropped += 1;
      }
      return dropped;
    },
    drain(count) {
      return items.splice(0, count || items.length);
    },
    size() {
      return items.length;
    },
    dropped() {
      return dropped;
    },
  };
}

function liveToExportEvent(event) {
  const trace = event.trace_id || `${event.program}\n${event.destination}`;
  return {
    schema: EXPORT_SCHEMA,
    kind: event.kind === "new_destination" ? "new_destination" : "observation",
    time: event.time,
    program: event.program,
    destination: event.destination,
    method: event.method || null,
    path: event.path || null,
    bytes: event.bytes == null ? null : event.bytes,
    http_status: event.http_status == null ? null : event.http_status,
    optics_status: "SUCCESS",
    authority: event.authority || "outside_authority",
    trace_id: event.trace_id || null,
    otel_trace_id: otelHex(trace, 32),
    otel_span_id: otelHex(`${trace}\n${event.time || ""}\n${event.destination}`, 16),
    flag: event.flag || null,
    flag_label: event.flag_label || null,
    mediation: null,
    pid: event.pid == null ? null : event.pid,
    provider: null,
    system_hostname: event.system_hostname || null,
  };
}

// VAN-710: the live line for the first call to a new destination is also that
// call. A one-shot export sends such a call as a flagged observation plus a
// new_destination event; --follow does the same, so every call has its span.
function liveToExportEvents(event) {
  const observation = liveToExportEvent(Object.assign({}, event, { kind: "observation" }));
  if (event.kind !== "new_destination") return [observation];
  const trace = event.trace_id || `${event.program}\n${event.destination}`;
  const alert = Object.assign(liveToExportEvent(event), {
    otel_span_id: otelHex(`${trace}\nnew_destination\n${event.destination}`, 16),
  });
  return [observation, alert];
}

// Reads the complete lines after `offset` (a byte offset) and returns the new
// byte offset. The file is split on the newline byte, not on decoded text, so
// a line with non-ASCII text moves the offset by its UTF-8 length (VAN-590).
// A partial last line is left for the next read.
//
// `ino` is the file id (a string) from the last read. When live.jsonl was
// renamed to live.jsonl.1 since then, the rest of the old file is read first,
// then the new file from its start. Files are read through one descriptor
// each, so a rotation between two reads cannot mix two files' bytes.
// `maxEvents` (optional) caps the lines returned; the offset then stops after
// the last line returned, in the old file when that is where it stopped.
const LIVE_READ_BYTES = 1 << 20;

function readLiveChunk(path, offset, ino, maxEvents) {
  const limit = Number.isSafeInteger(maxEvents) && maxEvents > 0 ? maxEvents : Infinity;
  const events = [];
  let fd;
  try {
    fd = openSync(path, "r");
  } catch (err) {
    return { events, offset, ino, error: err && err.code === "ENOENT" ? null : err };
  }
  try {
    const info = fstatSync(fd, { bigint: true });
    const id = info.ino.toString();
    let start = offset;
    if (ino != null && id !== String(ino)) {
      start = 0;
      let ofd;
      try {
        ofd = openSync(`${path}.1`, "r");
        const old = fstatSync(ofd, { bigint: true });
        const oldId = old.ino.toString();
        // The file last read is gone (a forced rotation): live.jsonl.1 is
        // then newer than it and is read from its start.
        if (oldId === String(ino) || (oldId !== id && !liveFileExists(String(ino), path))) {
          if (oldId !== String(ino)) offset = 0;
          ino = oldId;
          let at = offset;
          const end = Number(old.size);
          while (at < end && events.length < limit) {
            const used = readLiveLines(ofd, at, end, events, limit);
            if (used === 0) break;
            at += used;
          }
          if (at < end && events.length >= limit) return { events, offset: at, ino: String(ino), error: null };
        }
      } catch { /* no older file: nothing left to read from it */ } finally {
        if (ofd != null) try { closeSync(ofd); } catch { /* closed */ }
      }
    }
    const size = Number(info.size);
    if (size < start) start = 0;
    let at = start;
    while (at < size && events.length < limit) {
      const used = readLiveLines(fd, at, size, events, limit);
      if (used === 0) break;
      at += used;
    }
    return { events, offset: at, ino: id, error: null };
  } catch (err) {
    return { events, offset, ino, error: err };
  } finally {
    try { closeSync(fd); } catch { /* closed */ }
  }
}

// Parses complete lines of fd[start, end), at most LIVE_READ_BYTES at a time
// and until `events` holds `limit` items. Returns the bytes consumed: up to
// and including the last newline byte used.
function readLiveLines(fd, start, end, events, limit) {
  const length = Math.min(end - start, LIVE_READ_BYTES);
  const buf = Buffer.alloc(length);
  let got = 0;
  while (got < length) {
    const n = readSync(fd, buf, got, length - got, start + got);
    if (n === 0) break;
    got += n;
  }
  let consumed = 0;
  let newline = buf.indexOf(0x0a, 0);
  while (newline >= 0 && newline < got && events.length < (limit || Infinity)) {
    const line = buf.toString("utf8", consumed, newline).trim();
    consumed = newline + 1;
    newline = buf.indexOf(0x0a, consumed);
    if (!line) continue;
    try {
      events.push(maskLiveEvent(JSON.parse(line)));
    } catch (err) {
      events.push({ error: err, raw: maskText(line.slice(0, 80)) });
    }
  }
  if (consumed === 0 && got === LIVE_READ_BYTES) {
    // One line longer than a whole read: skip it as a bad line.
    events.push({ error: new Error("line too long"), raw: "" });
    return got;
  }
  return consumed;
}

// Registers a reader of this home's journal: its position is written to
// live.readers/<pid>.json, so writers do not rotate away a file it has not
// finished. Starts at the end of the journal (created when missing), taken
// under the journal lock so no rotation happens in between.
function openLiveReader() {
  const home = primaryHome();
  const path = join(home, "live.jsonl");
  const dir = join(home, LIVE_READERS_DIR);
  const file = join(dir, `${process.pid}.json`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let saved = null;
  const save = (ino, offset) => {
    if (ino == null) return;
    const key = `${ino}:${offset}`;
    if (key === saved) return;
    try {
      writeJsonAtomic(file, { pid: process.pid, ino: String(ino), offset });
      saved = key;
    } catch { /* writers then do not wait for this reader */ }
  };
  let lock = null;
  try {
    lock = takeJournalLock(home, SEEN_LOCK_STALE_MS);
  } catch { /* read without registering under the lock */ }
  let ino;
  let offset = 0;
  try {
    appendFileSync(path, "", { mode: 0o600 });
    const info = statSync(path, { bigint: true });
    ino = info.ino.toString();
    offset = Number(info.size);
    save(ino, offset);
  } catch {
    offset = 0;
  } finally {
    if (lock) releaseSeenLock(lock);
  }
  const close = () => {
    try { rmSync(file, { force: true }); } catch { /* gone */ }
  };
  process.once("exit", close);
  return { path, ino, offset, save, close };
}

// True when `ino` is still one of the two journal files.
function liveFileExists(ino, path) {
  for (const name of [path, `${path}.1`]) {
    try {
      if (statSync(name, { bigint: true }).ino.toString() === ino) return true;
    } catch { /* missing */ }
  }
  return false;
}

function isJournalGap(event) {
  return Boolean(event) && event.kind === "journal_gap";
}

function journalGapText(event) {
  const count = Number.isSafeInteger(event.lines_dropped) ? event.lines_dropped : "some";
  return `${count} live line(s) were not written to the journal (${event.reason || "unknown"})`;
}

// VAN-581. Printed once to stderr when a `vantio run` records no calls.
const ZERO_CALL_HINT =
  "[ ∅ VANTIO ] 0 calls recorded. Only known AI hosts are recorded by default. " +
  "To add hosts, set VANTIO_EXTRA_LLM_HOSTS=host1,host2.\n";

function liveJournalOffset() {
  try {
    return statSync(liveJournalPath()).size;
  } catch {
    return 0;
  }
}

// VAN-581. Calls the processes of one run recorded in-process: the run
// record's calls that did not come from the process table, plus live journal
// lines for this trace id written after `journalOffset`. The journal also
// holds calls from child processes that do not own the run record. Returns
// null when either file cannot be read, so the caller prints nothing.
function inProcessCallCount(traceId, journalOffset) {
  let count = 0;
  const loaded = readJsonObject(runLogFile(traceId));
  if (loaded.error && !loaded.missing) return null;
  if (loaded.json && Array.isArray(loaded.json.calls)) {
    count += loaded.json.calls.filter((call) => call && call.mediation !== "proc_socket").length;
  }
  const chunk = readLiveChunk(liveJournalPath(), journalOffset);
  if (chunk.error) return null;
  for (const event of chunk.events) {
    if (event && event.trace_id === traceId) count += 1;
  }
  return count;
}

function watchLiveJournal(onEvent) {
  const reader = openLiveReader();
  let { offset, ino } = reader;
  const timer = setInterval(() => {
    for (let round = 0; round < 64; round += 1) {
      const chunk = readLiveChunk(reader.path, offset, ino, LIVE_BUFFER_MAX);
      offset = chunk.offset;
      ino = chunk.ino;
      reader.save(ino, offset);
      if (chunk.error) {
        onEvent({ error: chunk.error });
        return;
      }
      for (const event of chunk.events) onEvent(event);
      if (chunk.events.length < LIVE_BUFFER_MAX) return;
    }
  }, 200);
  return () => {
    clearInterval(timer);
    reader.close();
  };
}

async function stepFollowExport(state) {
  if (state.pending.length === 0) state.pending = state.buffer.drain(100);
  if (state.pending.length === 0) {
    // At most what the buffer holds, so reading never overflows it. One line
    // can export two events (VAN-710: a first call is its observation plus a
    // new_destination alert), so read at most half the buffer in lines.
    const chunk = readLiveChunk(state.path, state.offset, state.ino, Math.floor(LIVE_BUFFER_MAX / 2));
    state.offset = chunk.offset;
    state.ino = chunk.ino;
    if (state.reader) state.reader.save(state.ino, state.offset);
    state.readError = chunk.error || null;
    if (!chunk.error) {
      for (const event of chunk.events) {
        if (event.error) {
          state.badLine = true;
          continue;
        }
        if (isJournalGap(event)) {
          state.gaps.push(event);
          continue;
        }
        // VAN-600: the same origin rule as a one-shot export. A live line
        // with no origin (an older writer) is unknown.
        const origin = event.origin === "real" || event.origin === "demo" ? event.origin : "unknown";
        const filter = state.originFilter || {};
        if (origin === "demo" && !filter.includeDemo) { state.skippedDemo = (state.skippedDemo || 0) + 1; continue; }
        if (origin === "unknown" && !filter.includeUnknown) { state.skippedUnknown = (state.skippedUnknown || 0) + 1; continue; }
        for (const exported of liveToExportEvents(event)) state.dropped = state.buffer.push(exported);
      }
    }
    state.pending = state.buffer.drain(100);
  }
  if (state.pending.length === 0) return "idle";
  try {
    await deliverExport(state.pending, state.deliverOptions);
    state.pending = [];
    state.deliverOptions.completed = new Set();
    state.attempt = 0;
    return "sent";
  } catch (err) {
    state.lastError = err;
    return "retry";
  }
}

async function runFollowExport(sinks, originFilter) {
  const buffer = createFollowBuffer(LIVE_BUFFER_MAX);
  const resource = {
    hostname: osHostname(),
    platform: osPlatform(),
    machineId: readMachineId(),
  };
  const token = sinks.webhook ? webhookToken() : "";
  const reader = openLiveReader();
  const state = {
    path: reader.path,
    offset: reader.offset,
    ino: reader.ino,
    reader,
    gaps: [],
    buffer,
    pending: [],
    attempt: 0,
    dropped: 0,
    deliverOptions: Object.assign({ webhookToken: token, resource, completed: new Set() }, sinks),
    readError: null,
    badLine: false,
    lastError: null,
    originFilter: originFilter || {},
    skippedDemo: 0,
    skippedUnknown: 0,
  };
  let announced = 0;
  let announcedSkips = 0;
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  process.stderr.write("[ ∅ VANTIO ] Following live events (Ctrl+C to stop)…\n");
  while (!stopped) {
    const outcome = await stepFollowExport(state);
    if (state.readError) {
      process.stderr.write(`vantio export: could not read live events: ${detailOf(state.readError)}\n`);
      state.readError = null;
    }
    if (state.badLine) {
      process.stderr.write("vantio export: skipped a live line that is not JSON\n");
      state.badLine = false;
    }
    for (const gap of state.gaps.splice(0)) process.stderr.write(`vantio export: ${journalGapText(gap)}\n`);
    if (state.skippedDemo + state.skippedUnknown > announcedSkips) {
      process.stderr.write(`vantio export: left out ${state.skippedDemo} demo event(s) and ${state.skippedUnknown} event(s) of unknown origin so far. Send them with --include-demo or --include-unknown.\n`);
      announcedSkips = state.skippedDemo + state.skippedUnknown;
    }
    if (state.dropped > announced) {
      process.stderr.write(`vantio export: buffer full, dropped ${droppedDelta(announced, state.dropped)}\n`);
      announced = state.dropped;
    }
    if (outcome === "idle") {
      await new Promise((resolve) => setTimeout(resolve, 200));
      continue;
    }
    if (outcome === "retry") {
      const wait = backoffMs(state.attempt);
      state.attempt += 1;
      process.stderr.write(`vantio export: ${detailOf(state.lastError)}. Retrying in ${wait}ms\n`);
      await new Promise((resolve) => setTimeout(resolve, wait));
    }
  }
  // Lines written before the stop are still sent, once.
  for (let round = 0; round < 1000; round += 1) {
    if (state.pending.length === 0 && await stepFollowExport(state) !== "sent") break;
    if (state.pending.length) break;
  }
  for (const gap of state.gaps.splice(0)) process.stderr.write(`vantio export: ${journalGapText(gap)}\n`);
  if (state.pending.length) {
    try {
      await deliverExport(state.pending, state.deliverOptions);
    } catch (err) {
      fail("export", detailOf(err));
    }
  }
  state.reader.close();
}

function droppedDelta(announced, dropped) {
  return dropped - announced;
}

module.exports = {
  ALLOWLIST_SCHEMA,
  COVERAGE_HELP,
  DESTINATIONS_HELP,
  EXPORT_HELP,
  EXPORT_SCHEMA,
  NOT_COVERED,
  SEEN_SCHEMA,
  assertExportUrl,
  buildCoverage,
  buildExportBundle,
  checkExportSinks,
  collectObservations,
  coverageCommand,
  deliverExport,
  destinationsCommand,
  evaluateNewDestinations,
  exportCommand,
  backoffMs,
  createFollowBuffer,
  formatCoverageText,
  formatDestinationText,
  formatJsonLines,
  formatLiveAlert,
  formatSyslogLines,
  inProcessCallCount,
  liveJournalOffset,
  listMcpRecords,
  isDemoRun,
  isJournalGap,
  journalGapText,
  liveToExportEvents,
  flushLiveJournal,
  flushLiveAtExit,
  liveJournalMaxBytes,
  liveJournalStats,
  liveJournalPath,
  localClock,
  noteLiveCall,
  normalizeMcpRecord,
  noteWrappedSocket,
  otlpPayloads,
  parseAllowlist,
  parseSyslogTarget,
  primaryHome,
  programLabelFromArgv,
  publicExportEvent,
  procGapsForCoverage,
  readLiveChunk,
  readRecordFile,
  recordWrappedRun,
  RUN_RECORD_INTERVAL_DEFAULT_MS,
  RUN_RECORD_MAX_CALLS_DEFAULT,
  describeRunState,
  runRecordHeartbeatMs,
  runRecordIntervalMs,
  runRecordMaxCalls,
  runStateOf,
  stepFollowExport,
  writeRunFileAtomic,
  childPartFile,
  mergeChildParts,
  procSampleIntervalMs,
  samplingGap,
  validateWebhookToken,
  watchLiveJournal,
  ZERO_CALL_HINT,
};
