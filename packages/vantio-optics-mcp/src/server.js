/**
 * Vantio Optics MCP — observe / explain only.
 * Optics observes; it does not stop the call. Upgrade path is explicit in tool copy + optics_upgrade_path.
 */
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { sep } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  listRunLogs,
  loadRun,
  proveMarkdown,
  discoverLocal,
  UPGRADE_PATH,
  runCalls,
  runMachine,
  runSummary,
  runsDir,
  runOrigin,
} from "./runs.js";

// The handshake version comes from this package's own package.json (VAN-310).
const PACKAGE_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

function text(data) {
  const body = typeof data === "string" ? data : JSON.stringify(data, null, 2);
  return { content: [{ type: "text", text: body }] };
}

function err(message) {
  return { content: [{ type: "text", text: message }], isError: true };
}

// A path under the home folder is shown from ~ so the account name stays out.
function shownPath(path) {
  const home = homedir();
  if (home && (path === home || path.startsWith(home + sep))) return `~${path.slice(home.length)}`;
  return path;
}

// A tool failure returns a fixed message, not the JavaScript error text.
function guarded(handler) {
  return async (args) => {
    try {
      return await handler(args);
    } catch {
      return err("Vantio Optics could not read the local run logs.");
    }
  };
}

export function createOpticsMcpServer() {
  const server = new McpServer({
    name: "vantio-optics",
    version: PACKAGE_VERSION,
  });

  server.tool(
    "optics_list_runs",
    "List local Vantio Optics run logs from ~/.vantio/runs (written by `vantio run`). Read-only observe. No prompts/completions.",
    {
      limit: z.number().int().min(1).max(100).optional().describe("Max runs to return (default 20)"),
    },
    guarded(async ({ limit }) => {
      const n = limit ?? 20;
      const all = listRunLogs();
      const runs = all.slice(0, n).map(({ path, mtime_ms, ...rest }) => rest);
      return text({
        plane: "Observe",
        brand: "Vantio Optics",
        runs_dir: shownPath(runsDir()),
        count: runs.length,
        // Records left out because they do not match the run-record schema (VAN-593).
        skipped_records: all.skipped_records || 0,
        runs,
        note: runs.length
          ? "Use optics_get_run or optics_prove with a trace_id."
          : "No runs yet. Instrument an agent: vantio run <command>",
        upgrade: "Optics observes only. Phantom Engine is in development (Roadmap) — see optics_upgrade_path.",
      });
    }),
  );

  server.tool(
    "optics_get_run",
    "Load one Optics run log by trace_id (or 'latest'). Returns traffic metadata only — never prompts or completions. Read-only.",
    {
      trace_id: z
        .string()
        .optional()
        .describe("Trace ID or prefix; omit or 'latest' for most recent run"),
    },
    guarded(async ({ trace_id }) => {
      const result = loadRun(trace_id || "latest");
      if (result.error) return err(JSON.stringify(result, null, 2));
      const log = result.log;
      // Strip any accidental content fields if present in future logs
      const safe = {
        vantio_run_log: log.vantio_run_log,
        trace_id: log.trace_id,
        pid: log.pid,
        machine: runMachine(log),
        started_at: log.started_at,
        generated_at: log.generated_at,
        duration_ms: log.duration_ms,
        cli_version: log.cli_version,
        origin: runOrigin(log),
        summary: runSummary(log),
        calls: runCalls(log).map((c) => ({
          hostname: c.hostname,
          action: c.action,
          bytes: c.bytes,
          ts: c.ts,
          redactions: c.redactions,
        })),
      };
      return text({
        plane: "Observe",
        brand: "Vantio Optics",
        path: shownPath(result.path),
        run: safe,
        fence: UPGRADE_PATH.fence,
      });
    }),
  );

  server.tool(
    "optics_prove",
    "Write a Markdown Optics observation report for a local Optics run: origin (demo, real or unknown), scope, completeness. Unsigned; no prompts. Read-only.",
    {
      trace_id: z
        .string()
        .optional()
        .describe("Trace ID or prefix; omit or 'latest' for most recent"),
    },
    guarded(async ({ trace_id }) => {
      const result = loadRun(trace_id || "latest");
      if (result.error) return err(JSON.stringify(result, null, 2));
      return text(proveMarkdown(result.log));
    }),
  );

  server.tool(
    "optics_discover_local",
    "Aggregate LLM/agent hostnames from local Optics run logs (Free-tier discover). Read-only; no policy changes.",
    {
      since_days: z
        .number()
        .int()
        .min(1)
        .max(90)
        .optional()
        .describe("Lookback window in days (default 7)"),
      include_demo: z
        .boolean()
        .optional()
        .describe("If true, also count runs written by vantio demo (left out by default)"),
    },
    guarded(async ({ since_days, include_demo }) => {
      const days = since_days ?? 7;
      const hosts = discoverLocal(days * 24 * 60 * 60 * 1000, undefined, { includeDemo: include_demo === true });
      return text({
        plane: "Observe",
        brand: "Vantio Optics",
        since_days: days,
        host_count: hosts.length,
        calls_without_host: hosts.calls_without_host || 0,
        demo_runs_skipped: hosts.demo_runs_skipped || 0,
        unknown_origin_runs: hosts.unknown_origin_runs || 0,
        hosts,
        note: "Hosts seen in local Optics run records on this machine. Demo runs are left out unless include_demo is true. Runs of unknown origin are included and counted in unknown_origin_runs. Phantom Engine is in development (Roadmap).",
        upgrade: UPGRADE_PATH.next[0],
      });
    }),
  );

  server.tool(
    "optics_explain",
    "Explain Vantio Optics (Observe), privacy boundary, and what this MCP will never do. Optionally attach a short summary of the latest run.",
    {
      include_latest_run: z
        .boolean()
        .optional()
        .describe("If true, include a one-line summary of the latest local run"),
    },
    guarded(async ({ include_latest_run }) => {
      const latest = include_latest_run ? listRunLogs()[0] : null;
      return text({
        brand: "Vantio Optics",
        company: "Vantio AI, Inc.",
        plane: "Observe",
        does: [
          "Intercept LLM/agent egress metadata (host, process, bytes, time, trace)",
          "Write local run logs for prove/discover",
          "Export a Markdown observation report of a local run, without prompts or completions",
        ],
        does_not: [
          "Capture prompts or completions (blind by design)",
          "Stop, redact, or cap spend (Optics observes and does not stop the call; Phantom Engine is in development (Roadmap))",
          "Filter hosts on the wire (Optics observes and does not stop the call; Phantom Engine is in development (Roadmap))",
        ],
        fence: UPGRADE_PATH.fence,
        latest_run: latest
          ? {
              trace_id: latest.trace_id,
              total_calls: latest.total_calls,
              hosts: latest.hosts,
              started_at: latest.started_at,
            }
          : null,
        docs: {
          optics: "https://vantio.ai/optics",
        },
      });
    }),
  );

  server.tool(
    "optics_upgrade_path",
    "Return the Vantio product ladder: Optics (this MCP, observe only) → Phantom Engine (in development, Roadmap) → Vantio Enterprise (contact Vantio). No prices.",
    {},
    async () => text(UPGRADE_PATH),
  );

  return server;
}
