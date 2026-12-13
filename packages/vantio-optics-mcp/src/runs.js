/**
 * Local Optics run-log helpers (read-only).
 * Mirrors ~/.vantio/runs written by `vantio run` / interceptor.
 */
import { closeSync, constants as fsConstants, fstatSync, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { constants as bufferConstants } from "node:buffer";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { classifyRunRecord, isReadable, skippedLine } from "./run-record.js";

// Same file as @vantio/cli bin/optics-mask.cjs (a test checks the bytes).
// Records written before VAN-592 were not masked, so they are masked on read.
const { maskRunLog } = createRequire(import.meta.url)("./optics-mask.cjs");

// Largest run file read. It is the longest string Node can hold.
const RUN_FILE_MAX_BYTES = bufferConstants.MAX_STRING_LENGTH;

function fileError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

// Open only a regular file, never through a symlink. O_NONBLOCK keeps a FIFO
// from blocking the open; the type check then refuses it.
function readRunFile(path, maxBytes = RUN_FILE_MAX_BYTES) {
  const link = lstatSync(path);
  if (link.isSymbolicLink()) throw fileError("ELOOP", "is a symbolic link");
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(path, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw fileError("EFTYPE", "is not a regular file");
    if (info.size > maxBytes) throw fileError("EFBIG", `is larger than ${maxBytes} bytes`);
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
    return { text: Buffer.concat(chunks, total).toString("utf8"), mtimeMs: info.mtimeMs };
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

function isRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// The calls of a run, keeping only entries that are objects.
export function runCalls(log) {
  return Array.isArray(log?.calls) ? log.calls.filter(isRecord) : [];
}

// The summary of a run when it is an object, else an empty object.
export function runSummary(log) {
  return isRecord(log?.summary) ? log.summary : {};
}

// Read one run file. Returns null for JSON that is not a run log, and
// { skipped } for a run record that does not match its schema or is from a
// newer schema (VAN-593), or for a file that cannot be read or is not valid
// JSON, such as a record cut short (VAN-404).
function readRunLog(path) {
  let text;
  let mtimeMs;
  let log;
  try {
    ({ text, mtimeMs } = readRunFile(path));
    log = JSON.parse(text);
  } catch (err) {
    const detail = err && err.message ? String(err.message).split("\n")[0] : "unknown error";
    return { skipped: { kind: "unreadable", reason: `could not read the file (${detail})` } };
  }
  try {
    if (!isRecord(log) || log.vantio_run_log !== "1") return null;
    const kind = classifyRunRecord(log);
    if (!isReadable(kind)) return { skipped: kind };
    return { log: maskRunLog(log), mtimeMs };
  } catch {
    return null;
  }
}

// Markdown text: a line break becomes a space, and each mark that can start
// inline markup, an HTML tag, or a table cell is escaped. Every backslash is
// escaped too, so an escaped pipe can never be turned back into a cell edge.
export function mdText(value) {
  return String(value ?? "").replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>|~&!]/g, (ch) => `\\${ch}`);
}

// A code span only for text that needs no escaping; anything else is escaped text.
export function mdCode(value) {
  const text = String(value ?? "").replace(/[\r\n]+/g, " ");
  if (text && text.trim() === text && /^[^`|\\]*$/.test(text)) return `\`${text}\``;
  return mdText(text);
}

export function runsDir(root = process.env.VANTIO_HOME || join(homedir(), ".vantio")) {
  return join(root, "runs");
}

// Same rule as the CLI (runStateOf in @vantio/cli). A record with run_state
// "running" is a program that has not exited. If its last update is older than
// 3 intervals (at least 15 s), it is "unfinished": the program may have crashed
// or been killed, and the record is its last update. Any other run_state value
// is read like "running": an unknown marker is never taken as finished.
export function runStateOf(log, nowMs = Date.now()) {
  if (!log || log.run_state == null || log.run_state === "finished") return "finished";
  const interval = Number(log.update_interval_ms) > 0 ? Number(log.update_interval_ms) : 5000;
  const stamp = Date.parse(log.generated_at);
  if (Number.isNaN(stamp)) return "unfinished";
  return Math.max(0, nowMs - stamp) <= Math.max(15000, interval * 3) ? "running" : "unfinished";
}

// A run record that does not match its schema, or is from a newer schema, is
// left out with one stderr line, and counted in `entries.skipped_records`
// (VAN-593). stderr is not the MCP channel: stdout carries the protocol.
// The machine a run was recorded on. Writers set system_hostname. An older
// record may carry machine instead (VAN-590).
export function runMachine(log) {
  for (const value of [log?.system_hostname, log?.machine]) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

export function listRunLogs(dir = runsDir()) {
  let names;
  try {
    names = readdirSync(dir).filter((n) => n.endsWith(".json"));
  } catch {
    const none = [];
    none.skipped_records = 0;
    return none;
  }

  const entries = [];
  let skipped = 0;
  for (const name of names) {
    const path = join(dir, name);
    try {
      const read = readRunLog(path);
      if (!read) continue;
      if (read.skipped) {
        skipped += 1;
        process.stderr.write(skippedLine(path, read.skipped));
        continue;
      }
      const { log } = read;
      const calls = logCountedCalls(log);
      const summary = runSummary(log);
      entries.push({
        path,
        trace_id: log.trace_id || name.replace(/\.json$/, ""),
        pid: log.pid ?? null,
        machine: runMachine(log),
        started_at: log.started_at ?? null,
        generated_at: log.generated_at ?? null,
        duration_ms: log.duration_ms ?? null,
        run_state: runStateOf(log),
        origin: runOrigin(log),
        total_calls: summary.total_calls ?? calls.length,
        total_bytes: summary.total_bytes ?? calls.reduce((a, c) => a + (c.bytes || 0), 0),
        hosts: Array.isArray(summary.hosts)
          ? summary.hosts
          : [...new Set(calls.map((c) => c.hostname).filter(Boolean))],
        mtime_ms: read.mtimeMs,
      });
    } catch {
      // skip corrupt
    }
  }

  entries.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  entries.skipped_records = skipped;
  return entries;
}

function loaded(entry) {
  const read = readRunLog(entry.path);
  if (!read || read.skipped) return { error: "unreadable", message: `Run '${entry.trace_id}' could not be read. Use optics_list_runs.` };
  return { log: read.log, path: entry.path };
}

// Owner decision, option A (VAN-394): a call with no known host is listed,
// but it is left out of the call count and the byte totals. This package
// does not depend on @vantio/cli, so this is a copy of countedCalls in the
// CLI's optics-cx.cjs. A test in the CLI keeps the two in step.
export function countedCalls(calls) {
  return calls.filter((c) => c && c.hostname);
}

// A log written before option A has no `calls_without_host` in its summary.
// It is read as main read it: every call counts, and no no-host count or line
// is shown. Copies of hasNoHostField and logCountedCalls in optics-cx.cjs.
export function hasNoHostField(log) {
  return typeof runSummary(log).calls_without_host === "number";
}

export function logCountedCalls(log) {
  const calls = runCalls(log);
  return hasNoHostField(log) ? countedCalls(calls) : calls;
}

// VAN-600: what a run record is. This package does not depend on @vantio/cli,
// so this is a copy of optics-origin.cjs in the CLI. Tests in both packages
// check the same cases.
export const REPORT_TITLE = "Optics observation report";
export const UNSIGNED_NOTE = "Unsigned. This report re-renders a local run file. It carries no signature or content hash, and it does not prove which program wrote the file.";
export const ZERO_CALLS_TEXT = "No supported calls were recorded.";
export const NO_RECORD_NOTE = "A path with no record was not observed. It was not blocked and it is not shown to be safe.";
const DEMO_PROGRAM = "vantio-demo";
const DEMO_HOST = "optics-demo.invalid";

export function runOrigin(log) {
  if (!log || typeof log !== "object") return "unknown";
  if (log.origin === "demo" || log.origin === "real") return log.origin;
  if (log.origin == null && log.program === DEMO_PROGRAM && Array.isArray(log.calls) && log.calls.length > 0
    && log.calls.every((c) => c && c.hostname === DEMO_HOST)) return "demo";
  return "unknown";
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string" && v) : null;
}

export function reportScope(log) {
  const scope = log && typeof log.scope === "object" && log.scope ? log.scope : null;
  const runtimes = scope ? stringList(scope.runtimes) : null;
  const hooks = scope ? stringList(scope.hooks) : null;
  let procSampling = scope && typeof scope.proc_sampling === "boolean" ? scope.proc_sampling : null;
  if (procSampling == null && log && log.socket_observation === "read_only_proc") procSampling = true;
  let procOnly = null;
  if (runtimes) procOnly = runtimes.length === 0 ? procSampling === true : false;
  return { runtimes, hooks, proc_sampling: procSampling, proc_sampling_only: procOnly };
}

function positive(value) {
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export function reportCompleteness(log, nowMs = Date.now()) {
  const src = log && typeof log === "object" ? log : {};
  const counts = {
    truncated: src.truncated === true,
    calls_dropped: positive(src.calls_dropped),
    calls_deferred: positive(src.calls_deferred),
    // VAN-709: child processes whose calls may not all be in the record.
    child_processes_unfinished: positive(src.child_processes_unfinished),
  };
  if (counts.truncated || counts.calls_dropped > 0 || counts.calls_deferred > 0) return { state: "partial", ...counts };
  // VAN-709: a slower /proc sample where /proc was the only source for some process.
  if (typeof src.sampling_gap === "string" && src.sampling_gap) {
    const ms = Number.isInteger(src.sampler_interval_ms) ? src.sampler_interval_ms : "unknown ";
    return { state: "partial", reason: `sampling interval ${ms}ms`, ...counts };
  }
  if (counts.child_processes_unfinished > 0) {
    const n = counts.child_processes_unfinished;
    return {
      state: "partial",
      reason: `${n} child process${n === 1 ? "" : "es"} of the run had not finished writing ${n === 1 ? "its" : "their"} calls, so calls may be missing`,
      ...counts,
    };
  }
  const unknown = (reason) => ({ state: "unknown", reason, ...counts });
  const state = runStateOf(src, nowMs);
  if (state !== "finished") return unknown(`run ${state}`);
  // VAN-611: a signal, an unknown origin or /proc sampling alone never reads
  // complete. A signal other than SIGKILL may, when the hook recorded that it
  // finished its final write (final_flush), as in the CLI's optics-origin.cjs.
  const signal = exitSignal(src);
  if (signal && !(src.final_flush === true && signal !== "SIGKILL")) {
    return unknown(`program ended by ${signal}; calls made after the hook's last write are not in the record`);
  }
  if (runOrigin(src) === "unknown") return unknown("the record does not say where it came from");
  if (reportScope(src).proc_sampling_only === true) {
    return unknown("/proc sampling only; no runtime hook attached, so calls between samples are not seen");
  }
  if (typeof src.truncated !== "boolean") return unknown("the record does not say whether calls were left out");
  return { state: "complete", ...(signal ? { signal } : {}), ...counts };
}

function exitSignal(log) {
  return log && typeof log.exit_signal === "string" && log.exit_signal ? log.exit_signal : null;
}

export function reportExit(log) {
  const code = log && Number.isInteger(log.exit_code) ? log.exit_code : null;
  return { code, signal: exitSignal(log) };
}

export function describeRecord(log, nowMs = Date.now()) {
  return {
    title: REPORT_TITLE,
    origin: runOrigin(log),
    scope: reportScope(log),
    completeness: reportCompleteness(log, nowMs),
    exit: reportExit(log),
    signed: false,
    unsigned_note: UNSIGNED_NOTE,
  };
}

function recordRows(info) {
  const s = info.scope;
  const list = (v) => (v == null ? "unknown" : v.join(", ") || "none");
  const yesNo = (v) => (v == null ? "unknown" : v ? "yes" : "no");
  const c = info.completeness;
  const completeness = c.state === "partial" && c.reason ? `partial (${c.reason})`
    : c.state === "partial"
    ? `partial (truncated: ${c.truncated ? "yes" : "no"}, dropped: ${c.calls_dropped}, deferred: ${c.calls_deferred})`
    : c.state === "unknown" ? `unknown (${c.reason})`
      : c.signal ? `complete (the writer says no recorded call was left out; the hook finished its final write before ${c.signal})`
        : "complete (the writer says no recorded call was left out)";
  const origin = info.origin === "demo"
    ? "demo (written by vantio demo, not real traffic)"
    : info.origin === "real"
      ? "real (written by an Optics hook during vantio run or shield())"
      : "unknown (the record does not say where it came from; it is not counted as real traffic)";
  return [
    ["Origin", origin],
    ["Runtimes attached", list(s.runtimes)],
    ["Hooks attached", list(s.hooks)],
    ["/proc sampling", yesNo(s.proc_sampling)],
    ["/proc sampling was the only source", yesNo(s.proc_sampling_only)],
    ["Completeness", completeness],
    ["Program exit", info.exit.signal ? `ended by ${info.exit.signal}` : info.exit.code != null ? `exit code ${info.exit.code}` : "unknown"],
    ["Signature", "unsigned"],
  ];
}

export function loadRun(traceOrPrefix, dir = runsDir()) {
  const entries = listRunLogs(dir);
  if (!entries.length) return { error: "no_runs", message: "No Optics run logs in ~/.vantio/runs/. Run: vantio run <agent>" };

  if (!traceOrPrefix || traceOrPrefix === "latest") {
    return loaded(entries[0]);
  }

  // VAN-590: an exact trace id, or a prefix that matches one run. A fragment
  // from the middle or the end of an id does not match. A leading 0x and
  // letter case are ignored. An empty id (for example "0x") matches nothing.
  const bare = (id) => String(id).toLowerCase().replace(/^0x/, "");
  const needle = bare(traceOrPrefix);
  if (!needle) {
    return {
      error: "not_found",
      message: `No run matching '${traceOrPrefix}'. Pass a trace_id or its prefix. Use optics_list_runs.`,
    };
  }
  const exact = entries.find((e) => e.trace_id === traceOrPrefix)
    || entries.find((e) => bare(e.trace_id) === needle);
  if (exact) return loaded(exact);
  const matches = entries.filter((e) => bare(e.trace_id).startsWith(needle));
  if (!matches.length) {
    return {
      error: "not_found",
      message: `No run matching '${traceOrPrefix}'. Use optics_list_runs.`,
    };
  }
  if (matches.length > 1) {
    return {
      error: "ambiguous",
      message: `'${traceOrPrefix}' matches ${matches.length} runs. Pass a longer trace_id.`,
      candidates: matches.slice(0, 8).map((m) => m.trace_id),
    };
  }
  return loaded(matches[0]);
}

export function proveMarkdown(log) {
  const calls = runCalls(log);
  const counted = logCountedCalls(log);
  const summary = runSummary(log);
  // For a log from before option A every call counts, so there is no note.
  const noHost = calls.length - counted.length;
  const totalCalls = summary.total_calls ?? counted.length;
  const totalBytes = summary.total_bytes ?? counted.reduce((a, c) => a + (c.bytes || 0), 0);
  const hosts = Array.isArray(summary.hosts)
    ? summary.hosts
    : [...new Set(calls.map((c) => c.hostname).filter(Boolean))];

  const providers = Array.isArray(summary.providers)
    ? summary.providers
    : [...new Set(calls.map((c) => c.provider).filter(Boolean))];

  const rows = calls
    .map((c, i) => {
      const act = String(c.action || "OBSERVED").toUpperCase();
      const mp = [c.method, c.path].filter(Boolean).join(" ") || "—";
      const cells = [c.hostname || "—", c.provider || "—", mp, c.status ?? "—", c.duration_ms ?? "—", act, c.bytes ?? "—", c.ts || "—"];
      return `| ${i + 1} | ${cells.map(mdText).join(" | ")} |`;
    })
    .join("\n");

  const info = describeRecord(log);

  return [
    `# ${REPORT_TITLE}`,
    "",
    "**Plane:** Observe (Vantio Optics)",
    "",
    "> Developer egress data log — metadata only. No prompts or completions.",
    "",
    `**${UNSIGNED_NOTE}**`,
    "",
    "## What this record is",
    "",
    "| Field | Value |",
    "| --- | --- |",
    ...recordRows(info).map(([k, v]) => `| ${k} | ${v} |`),
    "",
    "## Run",
    "",
    `| Field | Value |`,
    `| --- | --- |`,
    `| Trace ID | ${mdCode(log.trace_id || "—")} |`,
    `| Machine | ${mdText(runMachine(log) || "—")} |`,
    `| PID | ${mdText(log.pid ?? "—")} |`,
    `| Node | ${mdText(log.node_version || "—")} |`,
    `| Platform | ${mdText(log.platform || "—")} ${mdText(log.arch || "")} |`,
    `| Started | ${mdText(log.started_at || "—")} |`,
    `| Run state | ${runStateOf(log)} |`,
    `| Duration | ${mdText(log.duration_ms != null ? `${log.duration_ms} ms` : "—")} |`,
    `| CLI | ${mdText(log.cli_version || "—")} |`,
    `| Schema | ${mdText(log.schema_version ?? 1)} |`,
    "",
    "## Summary",
    "",
    `- Total calls: **${mdText(totalCalls)}**`,
    `- Total bytes: **${mdText(Number(totalBytes).toLocaleString())}**`,
    `- Hosts: ${hosts.length ? hosts.map(mdCode).join(", ") : "—"}`,
    `- Providers: ${providers.length ? providers.map(mdCode).join(", ") : "—"}`,
    // A record with no error count says nothing about errors: unknown, not 0.
    `- Errors / non-OK: **${mdText(Number.isInteger(summary.errors) ? summary.errors : "unknown")}**`,
    "- Cost: unknown (no token counts are recorded)",
    "",
    `## Calls (${calls.length})`,
    "",
    "| # | Host | Provider | Method path | Status | Duration ms | Action | Bytes | Timestamp |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    rows || "| — | — | — | — | — | — | — | — | — |",
    "",
    ...(calls.length === 0 ? [`${ZERO_CALLS_TEXT} ${NO_RECORD_NOTE}`, ""] : []),
    ...(noHost > 0 ? [`Calls with no known host: ${noHost} (listed above, not counted in the summary)`, ""] : []),
    "## Residual (honest)",
    "",
    // VAN-600: no present-tense enforcement claim in the report.
    "Optics records metadata on the attach path. Paths outside it (curl, raw sockets, unwrapped processes) leave no record here. A path with no record was not observed. Optics observes only. Phantom Engine is in development (Roadmap).",
    "",
    "https://vantio.ai/optics",
    "",
  ].join("\n");
}

export function discoverLocal(sinceMs = 7 * 24 * 60 * 60 * 1000, dir = runsDir(), options = {}) {
  const cutoff = Date.now() - sinceMs;
  const hostMap = new Map();
  // A call with no known host gets no row. It is counted on its own, and the
  // count is returned as `calls_without_host` on the list (VAN-394).
  let noHostCalls = 0;
  // VAN-516 / VAN-611: demo runs stay out unless asked; unknown-origin runs
  // are kept and counted apart (the CLI's discover does the same).
  let demoRunsSkipped = 0;
  let unknownOriginRuns = 0;

  for (const entry of listRunLogs(dir)) {
    if ((entry.mtime_ms || 0) < cutoff) continue;
    const read = readRunLog(entry.path);
    if (!read || read.skipped) continue;
    const origin = runOrigin(read.log);
    if (origin === "demo" && !options.includeDemo) {
      demoRunsSkipped += 1;
      continue;
    }
    if (origin === "unknown") unknownOriginRuns += 1;
    const optionA = hasNoHostField(read.log);
    for (const c of runCalls(read.log)) {
      if (!c.hostname && optionA) {
        noHostCalls += 1;
        continue;
      }
      // A log from before option A: a call with no host is `unknown`, as before.
      const host = typeof c.hostname === "string" && c.hostname ? c.hostname : "unknown";
      const row = hostMap.get(host) || {
        hostname: host,
        calls: 0,
        observed: 0,
        allowed: 0,
        blocked: 0,
        redacted: 0,
        bytes: 0,
        last_seen: null,
      };
      row.calls += 1;
      row.bytes += Number.isFinite(c.bytes) ? c.bytes : 0;
      const act = String(c.action || "OBSERVED").toUpperCase();
      if (act.includes("BLOCK")) row.blocked += 1;
      else if (act.includes("REDACT")) row.redacted += 1;
      else if (act.includes("ALLOW")) row.allowed += 1;
      else row.observed += 1;
      const ts = c.ts || entry.generated_at || entry.started_at;
      if (ts && (!row.last_seen || ts > row.last_seen)) row.last_seen = ts;
      hostMap.set(host, row);
    }
  }

  const hosts = [...hostMap.values()].sort((a, b) => b.calls - a.calls);
  hosts.calls_without_host = noHostCalls;
  hosts.demo_runs_skipped = demoRunsSkipped;
  hosts.unknown_origin_runs = unknownOriginRuns;
  return hosts;
}

// VAN-601 / VAN-611: no prices (Optics does not read the shared pricing
// config), no present-tense claim for an unshipped product.
export const UPGRADE_PATH = {
  brand: "Vantio Optics",
  plane: "Observe",
  fence: "This MCP is read-only. It cannot block, redact, cap spend, or change policy.",
  next: [
    {
      brand: "Vantio Phantom Engine",
      status: "Roadmap",
      unlocks: "Phantom Engine is in development (Roadmap). Optics observes only and does not depend on it.",
      url: "https://vantio.ai/phantom",
    },
    {
      brand: "Vantio Enterprise",
      status: "Contact Vantio",
      unlocks: "Support and deployment help for larger teams. Contact Vantio.",
      url: "https://vantio.ai/enterprise",
    },
  ],
};
