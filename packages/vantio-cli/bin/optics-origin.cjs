"use strict";

// VAN-600: what a run record is. Every report and reader in this package asks
// these functions, so a record reads the same in prove (md, html, json), run
// --json and export. @vantio/optics-mcp keeps a copy in src/runs.js; a test in
// each package checks the same cases.
//
// origin       demo | real | unknown. Only an explicit `origin` field, or the
//              shape `vantio demo` wrote before that field existed, settles it.
//              Anything else is unknown and is never read as real traffic.
// scope        which runtimes and hooks wrote the record, and whether /proc
//              socket sampling was the only source.
// completeness complete | partial | unknown. Partial when the writer says it
//              truncated, dropped or deferred calls. Unknown while the run
//              is not finished, when the program was ended by a signal (a
//              hook cannot write calls made after its last write) unless the
//              hook recorded its final write (final_flush) and the signal is
//              not SIGKILL, when the
//              origin is unknown, when /proc sampling was the only source,
//              or when the record does not say (VAN-600, VAN-611). Complete
//              only when none of these hold.

const REPORT_TITLE = "Optics observation report";
const UNSIGNED_NOTE = "Unsigned. This report re-renders a local run file. It carries no signature or content hash, and it does not prove which program wrote the file.";
// The same sentence in Node and Python (vantio/_outcome.py ZERO_CALLS_TEXT).
const ZERO_CALLS_TEXT = "No supported calls were recorded.";
const NO_RECORD_NOTE = "A path with no record was not observed. It was not blocked and it is not shown to be safe.";

const ORIGINS = Object.freeze(["demo", "real", "unknown"]);
const DEMO_PROGRAM = "vantio-demo";
const DEMO_HOST = "optics-demo.invalid";

// Hooks each writer installs. A library that is not installed is not hooked.
const NODE_HOOKS = Object.freeze(["node_http", "node_https", "node_http2", "node_fetch", "undici", "node_net", "node_ws", "child_process_cli"]);

// A record `vantio demo` wrote before `origin` existed: the demo program name
// and only the demo host (the same rule as isDemoRun in VAN-590).
function legacyDemoShape(log) {
  if (log.program !== DEMO_PROGRAM || !Array.isArray(log.calls) || log.calls.length === 0) return false;
  return log.calls.every((call) => call && call.hostname === DEMO_HOST);
}

function runOrigin(log) {
  if (!log || typeof log !== "object") return "unknown";
  if (log.origin === "demo" || log.origin === "real") return log.origin;
  if (log.origin == null && legacyDemoShape(log)) return "demo";
  return "unknown";
}

function isDemoRun(log) {
  return runOrigin(log) === "demo";
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((v) => typeof v === "string" && v) : null;
}

function reportScope(log) {
  const scope = log && typeof log.scope === "object" && log.scope ? log.scope : null;
  const runtimes = scope ? stringList(scope.runtimes) : null;
  const hooks = scope ? stringList(scope.hooks) : null;
  let procSampling = scope && typeof scope.proc_sampling === "boolean" ? scope.proc_sampling : null;
  if (procSampling == null && log && log.socket_observation === "read_only_proc") procSampling = true;
  let procOnly = null;
  if (runtimes) procOnly = runtimes.length === 0 ? (procSampling === true) : false;
  return { runtimes, hooks, proc_sampling: procSampling, proc_sampling_only: procOnly };
}

function count(value) {
  return Number.isInteger(value) && value > 0 ? value : 0;
}

// The signal that ended the program, as `vantio run` wrote it. Null when the
// program exited on its own or the record does not say.
function exitSignal(log) {
  return log && typeof log.exit_signal === "string" && log.exit_signal ? log.exit_signal : null;
}

function reportExit(log) {
  const code = log && Number.isInteger(log.exit_code) ? log.exit_code : null;
  return { code, signal: exitSignal(log) };
}

// A hook that finished its final write at exit records final_flush: true.
// Then a program ended by SIGTERM (or another catchable signal) after that
// write left nothing out. SIGKILL never counts: nothing runs after it.
function flushedBeforeSignal(log, signal) {
  return log.final_flush === true && signal !== "SIGKILL";
}

function reportCompleteness(log, nowMs, runStateOf) {
  const src = log && typeof log === "object" ? log : {};
  const dropped = count(src.calls_dropped);
  const deferred = count(src.calls_deferred);
  const truncated = src.truncated === true;
  // VAN-709: child processes of the run whose calls may not all be in it.
  const children = count(src.child_processes_unfinished);
  const counts = { truncated, calls_dropped: dropped, calls_deferred: deferred, child_processes_unfinished: children };
  if (truncated || dropped > 0 || deferred > 0) return Object.assign({ state: "partial" }, counts);
  // VAN-709: a slower /proc sample where /proc was the only source for some
  // process (a native child, or a hook that did not confirm it loaded).
  if (typeof src.sampling_gap === "string" && src.sampling_gap) {
    const ms = Number.isInteger(src.sampler_interval_ms) ? src.sampler_interval_ms : "unknown ";
    return Object.assign({ state: "partial", reason: `sampling interval ${ms}ms` }, counts);
  }
  if (children > 0) {
    return Object.assign({
      state: "partial",
      reason: `${children} child process${children === 1 ? "" : "es"} of the run had not finished writing ${children === 1 ? "its" : "their"} calls, so calls may be missing`,
    }, counts);
  }
  const unknown = (reason) => Object.assign({ state: "unknown", reason }, counts);
  const state = runStateOf ? runStateOf(src, nowMs).state : (src.run_state == null ? "finished" : "running");
  if (state !== "finished") return unknown(`run ${state}`);
  const signal = exitSignal(src);
  if (signal && !flushedBeforeSignal(src, signal)) {
    return unknown(`program ended by ${signal}; calls made after the hook's last write are not in the record`);
  }
  if (runOrigin(src) === "unknown") return unknown("the record does not say where it came from");
  if (reportScope(src).proc_sampling_only === true) {
    return unknown("/proc sampling only; no runtime hook attached, so calls between samples are not seen");
  }
  if (typeof src.truncated !== "boolean") return unknown("the record does not say whether calls were left out");
  return Object.assign({ state: "complete" }, signal ? { signal } : {}, counts);
}

function scopeText(scope) {
  const runtimes = scope.runtimes == null ? "unknown" : (scope.runtimes.join(", ") || "none");
  const hooks = scope.hooks == null ? "unknown" : (scope.hooks.join(", ") || "none");
  const proc = scope.proc_sampling == null ? "unknown" : (scope.proc_sampling ? "yes" : "no");
  const only = scope.proc_sampling_only == null ? "unknown" : (scope.proc_sampling_only ? "yes" : "no");
  return { runtimes, hooks, proc, only };
}

function completenessText(c) {
  if (c.state === "partial") {
    if (c.reason) return `partial (${c.reason})`;
    return `partial (truncated: ${c.truncated ? "yes" : "no"}, dropped: ${c.calls_dropped}, deferred: ${c.calls_deferred})`;
  }
  if (c.state === "unknown") return `unknown (${c.reason})`;
  if (c.signal) return `complete (the writer says no recorded call was left out; the hook finished its final write before ${c.signal})`;
  return "complete (the writer says no recorded call was left out)";
}

// One line for run --json: "/proc sampling only", "hooks: node + /proc
// sampling", "hooks: python", or "unknown" when the record does not say.
function scopeLabel(scope) {
  if (!scope || scope.runtimes == null) return "unknown";
  if (scope.proc_sampling_only === true) return "/proc sampling only";
  if (scope.runtimes.length === 0) return "no hook attached";
  return `hooks: ${scope.runtimes.join(", ")}${scope.proc_sampling ? " + /proc sampling" : ""}`;
}

function exitText(exit) {
  if (exit.signal) return `ended by ${exit.signal}`;
  if (exit.code != null) return `exit code ${exit.code}`;
  return "unknown";
}

function originText(origin) {
  if (origin === "demo") return "demo (written by vantio demo, not real traffic)";
  if (origin === "real") return "real (written by an Optics hook during vantio run or shield())";
  return "unknown (the record does not say where it came from; it is not counted as real traffic)";
}

// The block every report format states.
function describeRecord(log, nowMs, runStateOf) {
  const origin = runOrigin(log);
  const scope = reportScope(log);
  const completeness = reportCompleteness(log, nowMs, runStateOf);
  const exit = reportExit(log);
  return { title: REPORT_TITLE, origin, scope, completeness, exit, signed: false, unsigned_note: UNSIGNED_NOTE };
}

function describeLines(info) {
  const s = scopeText(info.scope);
  return [
    ["Origin", originText(info.origin)],
    ["Runtimes attached", s.runtimes],
    ["Hooks attached", s.hooks],
    ["/proc sampling", s.proc],
    ["/proc sampling was the only source", s.only],
    ["Completeness", completenessText(info.completeness)],
    ["Program exit", exitText(info.exit)],
    ["Signature", "unsigned"],
  ];
}

// Outbound readers (export) leave demo and unknown-origin records out unless
// asked. Returns the kept logs and the counts left out.
function splitByOrigin(logs, options) {
  const opts = options || {};
  const kept = [];
  let demo = 0;
  let unknown = 0;
  for (const log of logs) {
    const origin = runOrigin(log);
    if (origin === "demo" && !opts.includeDemo) { demo += 1; continue; }
    if (origin === "unknown" && !opts.includeUnknown) { unknown += 1; continue; }
    kept.push(log);
  }
  return { kept, demo_runs_skipped: demo, unknown_origin_runs_skipped: unknown };
}

// VAN-600 (full test run 2): a view that rolls calls up (the prove Summary,
// discover, the end of `vantio run`) never reads SUCCESS for a record whose
// completeness is partial or unknown. It reads PARTIAL, the same token as
// `run --json`. Any other rollup token is kept.
function summaryOpticsStatus(rollupStatus, completeness) {
  if (rollupStatus !== "SUCCESS") return rollupStatus;
  return completeness && completeness.state === "complete" ? "SUCCESS" : "PARTIAL";
}

// The completeness wording prove uses, as one line: "Completeness: unknown
// (program ended by SIGKILL; ...)". Null for a complete record.
function completenessLine(completeness) {
  if (!completeness || completeness.state === "complete") return null;
  return `Completeness: ${completenessText(completeness)}`;
}

module.exports = {
  DEMO_HOST,
  DEMO_PROGRAM,
  NODE_HOOKS,
  NO_RECORD_NOTE,
  ORIGINS,
  REPORT_TITLE,
  UNSIGNED_NOTE,
  ZERO_CALLS_TEXT,
  completenessLine,
  describeLines,
  describeRecord,
  isDemoRun,
  reportCompleteness,
  reportExit,
  reportScope,
  runOrigin,
  scopeLabel,
  splitByOrigin,
  summaryOpticsStatus,
};
