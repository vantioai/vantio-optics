/**
 * Local Optics run-log helpers (read-only).
 * Mirrors ~/.vantio/runs written by `vantio run` / interceptor.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { classifyRunRecord, isReadable, skippedLine } from "./run-record.js";

// Same file as @vantio/cli bin/optics-mask.cjs (a test checks the bytes).
// Records written before VAN-592 were not masked, so they are masked on read.
const { maskRunLog } = createRequire(import.meta.url)("./optics-mask.cjs");

function readRunLog(path) {
  return maskRunLog(JSON.parse(readFileSync(path, "utf8")));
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
      // Records written before VAN-592 are masked on read.
      const log = readRunLog(path);
      const kind = classifyRunRecord(log);
      if (kind.kind === "other") continue;
      if (!isReadable(kind)) {
        skipped += 1;
        process.stderr.write(skippedLine(path, kind));
        continue;
      }
      const st = statSync(path);
      const calls = logCountedCalls(log);
      const summary = log.summary || {};
      entries.push({
        path,
        trace_id: log.trace_id || name.replace(/\.json$/, ""),
        pid: log.pid ?? null,
        machine: runMachine(log),
        started_at: log.started_at ?? null,
        generated_at: log.generated_at ?? null,
        duration_ms: log.duration_ms ?? null,
        run_state: runStateOf(log),
        total_calls: summary.total_calls ?? calls.length,
        total_bytes: summary.total_bytes ?? calls.reduce((a, c) => a + (c.bytes || 0), 0),
        hosts: Array.isArray(summary.hosts)
          ? summary.hosts
          : [...new Set(calls.map((c) => c.hostname).filter(Boolean))],
        mtime_ms: st.mtimeMs,
      });
    } catch {
      // skip corrupt
    }
  }

  entries.sort((a, b) => (b.mtime_ms || 0) - (a.mtime_ms || 0));
  entries.skipped_records = skipped;
  return entries;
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
  return typeof log?.summary?.calls_without_host === "number";
}

export function logCountedCalls(log) {
  const calls = Array.isArray(log?.calls) ? log.calls : [];
  return hasNoHostField(log) ? countedCalls(calls) : calls;
}

export function loadRun(traceOrPrefix, dir = runsDir()) {
  const entries = listRunLogs(dir);
  if (!entries.length) return { error: "no_runs", message: "No Optics run logs in ~/.vantio/runs/. Run: vantio run <agent>" };

  if (!traceOrPrefix || traceOrPrefix === "latest") {
    return { log: readRunLog(entries[0].path), path: entries[0].path };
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
  if (exact) return { log: readRunLog(exact.path), path: exact.path };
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
  return { log: readRunLog(matches[0].path), path: matches[0].path };
}

export function proveMarkdown(log) {
  const calls = Array.isArray(log.calls) ? log.calls : [];
  const counted = logCountedCalls(log);
  const summary = log.summary || {};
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
      const act = (c.action || "OBSERVED").toUpperCase();
      const mp = [c.method, c.path].filter(Boolean).join(" ") || "—";
      return `| ${i + 1} | ${c.hostname || "—"} | ${c.provider || "—"} | ${mp} | ${c.status ?? "—"} | ${c.duration_ms ?? "—"} | ${act} | ${c.bytes ?? "—"} | ${c.ts || "—"} |`;
    })
    .join("\n");

  return [
    "# Vantio Optics — Run Proof",
    "",
    "**Plane:** Observe (Vantio Optics) · **Workflow:** Sight Loop",
    "",
    "> Developer egress data log — metadata only. No prompts or completions.",
    "",
    "## Run",
    "",
    `| Field | Value |`,
    `| --- | --- |`,
    `| Trace ID | \`${log.trace_id || "—"}\` |`,
    `| Machine | ${runMachine(log) || "—"} |`,
    `| PID | ${log.pid ?? "—"} |`,
    `| Node | ${log.node_version || "—"} |`,
    `| Platform | ${log.platform || "—"} ${log.arch || ""} |`,
    `| Started | ${log.started_at || "—"} |`,
    `| Run state | ${runStateOf(log)} |`,
    `| Duration | ${log.duration_ms != null ? `${log.duration_ms} ms` : "—"} |`,
    `| CLI | ${log.cli_version || "—"} |`,
    `| Schema | ${log.schema_version ?? 1} |`,
    "",
    "## Summary",
    "",
    `- Total calls: **${totalCalls}**`,
    `- Total bytes: **${Number(totalBytes).toLocaleString()}**`,
    `- Hosts: ${hosts.length ? hosts.map((h) => `\`${h}\``).join(", ") : "—"}`,
    `- Providers: ${providers.length ? providers.map((p) => `\`${p}\``).join(", ") : "—"}`,
    `- Errors / non-OK: **${summary.errors ?? 0}**`,
    "- Cost: unknown (no token counts are recorded)",
    "",
    `## Calls (${calls.length})`,
    "",
    "| # | Host | Provider | Method path | Status | Duration ms | Action | Bytes | Timestamp |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    rows || "| — | — | — | — | — | — | — | — | — |",
    "",
    ...(noHost > 0 ? [`Calls with no known host: ${noHost} (listed above, not counted in the summary)`, ""] : []),
    "## Residual (honest)",
    "",
    "Optics fills your data log on the attach path. Ungoverned paths (curl, raw sockets, unwrapped processes) stay silent. Upgrade to **Vantio Phantom Engine** ($799/node/mo) for Observe, Enforce, and Control on enrolled Linux hosts. [Enterprise](https://vantio.ai/enterprise) adds governance for larger teams.",
    "",
    "https://vantio.ai/optics · https://vantio.ai/pricing",
    "",
  ].join("\n");
}

export function discoverLocal(sinceMs = 7 * 24 * 60 * 60 * 1000, dir = runsDir()) {
  const cutoff = Date.now() - sinceMs;
  const hostMap = new Map();
  // A call with no known host gets no row. It is counted on its own, and the
  // count is returned as `calls_without_host` on the list (VAN-394).
  let noHostCalls = 0;

  for (const entry of listRunLogs(dir)) {
    if ((entry.mtime_ms || 0) < cutoff) continue;
    let log;
    try {
      log = readRunLog(entry.path);
    } catch {
      continue;
    }
    const calls = Array.isArray(log.calls) ? log.calls : [];
    const optionA = hasNoHostField(log);
    for (const c of calls) {
      if (!c || (!c.hostname && optionA)) {
        noHostCalls += 1;
        continue;
      }
      // A log from before option A: a call with no host is `unknown`, as before.
      const host = c.hostname || "unknown";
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
      row.bytes += c.bytes || 0;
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
  return hosts;
}

export const UPGRADE_PATH = {
  brand: "Vantio Optics",
  plane: "Observe",
  workflow: "Sight Loop",
  fence: "This MCP is read-only. It cannot block, redact, cap spend, or change policy.",
  next: [
    {
      brand: "Vantio Phantom Engine",
      sku: "$799 / enrolled Linux node / month",
      workflow: "Rogue Reconciliation",
      unlocks: "Observe, Enforce, and Control on enrolled Linux hosts in one purchase — Rogue Reconciliation (patent pending)",
      url: "https://vantio.ai/phantom",
    },
    {
      brand: "Enterprise",
      sku: "Talk to sales",
      workflow: "Governance + proof at scale",
      unlocks: "Governance, compliance controls, and dedicated support for larger teams",
      url: "https://vantio.ai/enterprise",
    },
  ],
  pricing: "https://vantio.ai/pricing",
};
