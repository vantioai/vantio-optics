#!/usr/bin/env node
import { spawn, spawnSync } from "node:child_process";
import { parseArgs }     from "node:util";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { basename, dirname, join } from "node:path";
import { homedir, hostname } from "node:os";
import { closeSync, constants as fsConstants, fchmodSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync, rmSync, readdirSync, statSync, existsSync, watch, writeSync } from "node:fs";
import { randomUUID }    from "node:crypto";

const require = createRequire(import.meta.url);
const {
  SCHEMA_STATUS,
  VOCABULARY,
  PROVIDER_SDKS,
  humanStatus,
  displayCall,
  hasNoHostField,
  logCountedCalls,
  rollupCalls,
  telemetryPosture,
  withSchema,
  closestName,
  parseArgsErrorLine,
  publicCallView,
} = require("./optics-cx.cjs");
const { maskRunLog } = require("./optics-mask.cjs");
const {
  coverageCommand,
  destinationsCommand,
  exportCommand,
  formatLiveAlert,
  inProcessCallCount,
  liveJournalOffset,
  noteWrappedSocket,
  primaryHome,
  readRecordFile,
  procSampleIntervalMs,
  recordWrappedRun,
  describeRunState,
  runRecordIntervalMs,
  runStateOf,
  watchLiveJournal,
  ZERO_CALL_HINT,
  isJournalGap,
  journalGapText,
} = require("./optics-features.cjs");
const { createWrapSampler, signalFromTerminal } = require("./optics-proc.cjs");
const { RUN_RECORD_SCHEMA_VERSION, classifyRunRecord, isReadable, skippedLine } = require("./run-record.cjs");
const { buildNodeOptions } = require("./node-options.cjs");

const MCP_ENFORCE_REMOVED =
  "vantio run: --mcp-enforce was removed. Optics observes and records MCP traffic; it does not withhold frames.\n" +
  "Control over what agents can reach is Phantom Engine (Roadmap).\n";
const {
  NO_RECORD_NOTE,
  REPORT_TITLE,
  UNSIGNED_NOTE,
  ZERO_CALLS_TEXT,
  describeLines,
  describeRecord,
  runOrigin,
  scopeLabel,
  completenessLine,
  reportCompleteness,
  summaryOpticsStatus,
} = require("./optics-origin.cjs");
const { runtimeOfName, scriptRuntime } = require("./run-shebang.cjs");
const { policyCommand } = require("./policy-suggest.cjs");
const { buildObservationDigest } = require("./observation-digest.cjs");

const USAGE = `\
Vantio Optics | Free Observability for AI Agents

Free, local-first observability for supported AI-agent traffic. Prompts and completions are never stored.

Usage:
  vantio run [flags] <prog>   Spawn <prog> under the Vantio execution context
  vantio demo                 In-process demo of one observed call (no network)
  vantio status               Local install and data status (no network by default)
  vantio discover [options]   Show AI-agent call history (--local; no key required)
  vantio prove [options]      Write an Optics observation report from a local run log (unsigned)
  vantio search [query]       Search local run logs (host, path, action, free text)
  vantio tail [options]       Show the latest calls from a captured run
  vantio diff <a> <b>         Compare two local runs (hosts, counts, bytes)
  vantio coverage [options]   Show recorded processes and which paths are on the allowlist
  vantio destinations         Flag a destination the first time a program connects to it
  vantio export [options]     Send recorded events to OTLP, syslog or JSON lines, or a webhook
  vantio policy suggest       (Roadmap preview) Compile run files into an unsigned
                              observed policy manifest. Not signed, not a policy.

Flags (run):
  --summary, -s   Print a run summary on exit.
  --json          Unstable JSON on stdout when the program exits.

Environment (run):
  VANTIO_EXTRA_LLM_HOSTS=host1,host2
                  Also record calls to these hosts. By default only known AI
                  hosts are recorded, so a local server or gateway needs this.

--json output includes "schema_status": "unstable-pre-1.0" and may change without notice.
Every command answers --help and -h. NO_COLOR (any non-empty value) turns off colour.

Examples:
  vantio run node agent.js
  vantio run python agent.py
  vantio run --summary tsx agent.ts
  vantio demo
  vantio status
  vantio discover --local
  vantio discover --since=7d
  vantio prove
  vantio prove --list
  vantio prove --format=md --out=report.md
  vantio search openai
  vantio tail -n 20
  vantio tail -n 0
  vantio tail --all
  vantio diff 0xabc 0xdef
  vantio coverage
  vantio coverage --json
  vantio destinations
  vantio export --otlp=http://127.0.0.1:4318
`;

const DISCOVER_HELP = `\
vantio discover — local AI-agent call history

Reads run logs on this machine from ~/.vantio/runs, or from
$VANTIO_HOME/runs when VANTIO_HOME is set. Covers only processes started
with \`vantio run\` (Node) or \`vantio run python\` after
\`pip install vantio-agent-sdk\`. This machine only — not a fleet inventory.

Calls are grouped by target host. The action label recorded for a local
Optics run is OBSERVED.

Runs written by \`vantio demo\` are left out unless --include-demo is given,
and stderr names how many were left out. Runs of unknown origin (written
before records said where they came from) are included and counted apart.

Usage:
  vantio discover [options]

Options:
  --since=<period>    Look back 24h, 7d, or 30d  (default: 24h)
  --host=<hostname>   Filter to a specific target host
  --include-demo      Also count runs written by vantio demo
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  --local             Same local history (accepted; this command is always local)
  -h, --help          Show this help

Exit status: 0 completed, including an empty result. 1 bad arguments. 2 completed, but one or more run files could not be read or parsed and were skipped, one stderr line each.

Examples:
  vantio discover
  vantio discover --local
  vantio discover --local --since=7d
  vantio discover --since=7d
  vantio discover --host=api.openai.com
`;

const PROVE_HELP = `\
vantio prove — Optics observation report

Writes an Optics observation report (HTML, Markdown or JSON) from a
vantio run log. Reports include: origin (demo, real or unknown), scope
(runtimes and hooks attached, and whether /proc sampling was the only
source), completeness, trace ID, PID, byte counts, host breakdown, and
summary counts. The report is unsigned: it re-renders a local file.
Prompts and completions are never stored.

Run logs are written automatically to ~/.vantio/runs/ (or $VANTIO_HOME/runs/
when VANTIO_HOME is set) when LLM calls are intercepted by \`vantio run\`.

Usage:
  vantio prove [options]

Options:
  --list              List available local run logs
  --run=<trace-id>    Generate a report for a specific run (by trace ID or prefix)
  --from=<file>       Generate a report from an explicit log file path
  --format=html|md    Output format (default: html)
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  --out=<file>        Write output to a file (default: vantio-observation-<id>.html)
  --observation-digest
                      Roadmap preview. Print an UNSIGNED observation digest
                      (vantio.optics.observation_digest.v1) of the run as JSON:
                      SHA-256 over canonical JSON, completeness "partial", the
                      gaps list inside the hashed bytes. It is not signed, it
                      does not sign anything, and it does not turn an
                      observation into a rule. Works with --from, --run, or
                      the most recent run.
  -h, --help          Show this help

Examples:
  vantio prove                               → most recent run, HTML to file
  vantio prove --list                        → list available runs
  vantio prove --run=0x1a2b3c4d             → specific run by trace ID
  vantio prove --format=md                   → Markdown to stdout
  vantio prove --format=html --out=report.html
  vantio prove --from=run.json --observation-digest

Exit status: 0 completed, including an empty result. 1 bad arguments, a run named by --run that matches no run log, or the file named by --run or --from cannot be read or parsed. 2 completed (--list or the most recent run), but one or more run files could not be read or parsed and were skipped, one stderr line each.
`;

const SEARCH_HELP = `\
vantio search — Search local Optics run logs

Find observed LLM calls across ~/.vantio/runs/ (or $VANTIO_HOME/runs/ when
VANTIO_HOME is set) by free text, host, provider, path, or action.
Metadata only — prompts and completions are never stored.

Usage:
  vantio search [query] [options]

Options:
  --host=<hostname>   Filter to a target host (substring match)
  --provider=<name>   Filter by provider label (substring match)
  --action=<label>    Filter by stored action (e.g. OBSERVED)
  --run=<trace-id>    Limit to one run (trace ID or prefix)
  --since=24h|7d|30d  Only runs newer than this window (default: all)
  --include-demo      Also search runs written by vantio demo
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  -h, --help          Show this help

Runs written by \`vantio demo\` are left out unless --include-demo is given or
--run names one, and stderr names how many were left out.

Exit status: 0 completed, including an empty result. 1 bad arguments, a run named by --run that matches no run log, or the run named by --run cannot be read or parsed. 2 completed, but one or more run files could not be read or parsed and were skipped, one stderr line each.

Examples:
  vantio search openai
  vantio search --host=api.anthropic.com
  vantio search chat --action=OBSERVED --since=7d
  vantio search --run=0x1a2b3c4d --json
`;

const TAIL_HELP = `\
vantio tail — Latest calls from a captured Optics run

Prints the most recent observed calls from a local run log under
~/.vantio/runs, or under $VANTIO_HOME/runs when VANTIO_HOME is set.
Metadata only — prompts and completions are never stored.

Usage:
  vantio tail [options]

Options:
  --run=<trace-id>    Run to read (default: most recent local run)
  -n, --lines=<n>     Number of calls to show (default: 20). 0 shows zero calls.
  --all               Show every call in the run
  -f, --follow        Keep watching. New destination lines print as the call happens
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  -h, --help          Show this help

--json and --follow cannot be combined.
--all and --lines cannot be combined.

A new destination is written when the call happens. --follow prints that
line with the local clock time HH:MM:SS. The run log is still written when
the wrapped agent exits.

Examples:
  vantio tail
  vantio tail -n 50
  vantio tail --run=0x1a2b3c4d
  vantio tail -f

Exit status: 0 completed, including an empty result. 1 bad arguments, a run named by --run that matches no run log, or the run named by --run cannot be read or parsed. 2 completed (the most recent run), but one or more run files could not be read or parsed and were skipped, one stderr line each.
`;

const DIFF_HELP = `\
vantio diff — Compare two local Optics runs

Shows what changed between two captured runs: hosts added or removed, call
counts, and byte totals. Both runs are read from ~/.vantio/runs, or from
$VANTIO_HOME/runs when VANTIO_HOME is set. Metadata only. Prompts and
completions are never stored.

Usage:
  vantio diff <run-a> <run-b> [options]

Arguments:
  <run-a> <run-b>     Trace IDs or prefixes of two local run logs

Options:
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  -h, --help          Show this help

Exit status: 0 completed. 1 bad arguments, a run ID that matches no run log, or a file that exists but cannot be read or parsed.

Examples:
  vantio diff 0xabc123 0xdef456
  vantio diff 0xabc 0xdef --json
`;

const DEMO_HELP = `\
vantio demo — in-process Optics demo

Simulates one POST /v1/chat/completions that returns HTTP 200.
No network. No prompt or completion is created or stored.
The demo run log is written to ~/.vantio/runs, or to $VANTIO_HOME/runs
when VANTIO_HOME is set.
Duration is fixed at 0 ms.

Usage:
  vantio demo [options]

Options:
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  -h, --help          Show this help

Examples:
  vantio demo
  vantio demo --json
`;

const STATUS_HELP = `\
vantio status — local Optics status

Reports the installed CLI version, telemetry posture, local data size,
whether a run has been recorded, and which supported provider SDKs can
be resolved from the current directory. Local data is ~/.vantio, or
$VANTIO_HOME when VANTIO_HOME is set. This command does not contact
the network unless --check-registry is set.

Usage:
  vantio status [options]

Options:
  --check-registry    Ask the npm registry for the latest @vantio/cli version
  --json              Unstable JSON (schema_status unstable-pre-1.0; may change without notice)
  -h, --help          Show this help

Examples:
  vantio status
  vantio status --json
  vantio status --check-registry
`;

const RUN_HELP = `\
vantio run — run a program under Vantio Optics

Starts <program> and records its supported AI-agent calls to a local run log
in ~/.vantio/runs/. Prompts and completions are never stored. Flags after
<program> go to the program, not to vantio.

Usage:
  vantio run [options] <program> [...args]

Options:
  --summary, -s       Print a run summary on exit
  --json              Unstable JSON on stdout when the program exits (schema_status unstable-pre-1.0; may change without notice)
  -h, --help          Show this help

Environment:
  VANTIO_EXTRA_LLM_HOSTS=host1,host2
                      Also record calls to these hosts. By default only known AI
                      hosts are recorded, so a local server or gateway needs this.
  NO_COLOR            Any non-empty value turns off colour. Colour is also off when stdout or stderr is not a terminal

A Node or Python run that records 0 calls prints one line on stderr at exit.

Exit status: the program's exit status. 1 bad arguments, no program, or the program could not be started.

Examples:
  vantio run node agent.js
  vantio run python agent.py
  vantio run --summary tsx agent.ts
`;

// Commands offered by "did you mean". The hidden logout command is left out.
const COMMANDS = ["run", "demo", "status", "discover", "prove", "search", "tail", "diff", "coverage", "destinations", "export"];

// ── config store (~/.vantio/config.json) ───────────────────────────────────────────────────
function configDir()  { return join(homedir(), ".vantio"); }
function configPath() { return join(configDir(), "config.json"); }

// Compatibility: ~/.vantio/config.json is not read by run,
// discover, prove, search, tail, or diff. A previously saved apiKey is never
// injected, printed, or sent. `vantio logout` only deletes that local file.
function clearConfig() {
  try { rmSync(configPath()); return true; } catch { return false; }
}

function getVersion() {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return JSON.parse(readFileSync(pkgPath, "utf8")).version || "unknown";
  } catch {
    return "unknown";
  }
}

// ── commands ──────────────────────────────────────────────────────────────────────────────

function parseArgsSafe(command, config) {
  try {
    return parseArgs(config);
  } catch (err) {
    process.stderr.write(`vantio ${command}: ${parseArgsErrorLine(command, err, config.options)}\n`);
    process.exit(1);
  }
}

// VAN-583: the operator file keeps only its `approved` pins. Allow/deny rules
// are ignored; this reads the file only to say so once.
const MCP_RULE_KEYS = ["default", "tools", "class_defaults", "argument_rules", "server_requests"];
function mcpPolicyHasRules(file) {
  if (!file) return false;
  try {
    const info = statSync(file);
    if (!info.isFile() || info.size > 64 * 1024) return false;
    const parsed = JSON.parse(readFileSync(file, "utf8"));
    const servers = parsed && typeof parsed === "object" && parsed.servers && typeof parsed.servers === "object" ? parsed.servers : {};
    return Object.keys(servers).some((id) => {
      const row = servers[id];
      return Boolean(row && typeof row === "object" && MCP_RULE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(row, key)));
    });
  } catch {
    return false;
  }
}

function runCommand(rest) {
  // Split at the first non-flag argument (the program name) so flags meant for
  // the child (e.g. node -e) are never consumed by vantio's own parser.
  const splitAt  = rest.findIndex((a) => !a.startsWith("-"));
  const ourArgs  = splitAt === -1 ? rest : rest.slice(0, splitAt);
  const progArgs = splitAt === -1 ? []   : rest.slice(splitAt);
  if (ourArgs.includes("--help") || ourArgs.includes("-h")) {
    process.stdout.write(RUN_HELP);
    process.exit(0);
  }

  // VAN-583: Optics observes only. The removed withhold flag is refused by
  // name, before the parser, so it never reads as an unknown typo.
  if (ourArgs.some((a) => a === "--mcp-enforce" || a.startsWith("--mcp-enforce="))) {
    process.stderr.write(MCP_ENFORCE_REMOVED);
    process.exit(2);
  }

  const { values } = parseArgsSafe("run", {
    args: ourArgs,
    options: {
      audit:   { type: "boolean", short: "a", default: false },
      summary: { type: "boolean", short: "s", default: false },
      json:    { type: "boolean", default: false },
      help:    { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) { process.stdout.write(RUN_HELP); return; }

  if (progArgs.length === 0) {
    process.stderr.write(
      "vantio run: no program specified\n\nUsage: vantio run [--summary] [--json] <program> [...args]\n",
    );
    process.exit(1);
  }

  const [program, ...programArgs] = progArgs;

  // ── Node.js runtime detection ──────────────────────────────────────────────────────────
  const NODE_RUNTIMES = new Set(["node", "node.exe", "npx", "npx.cmd", "tsx", "ts-node"]);
  const isNodeRuntime = (prog) => {
    const base = prog.split(/[\\/]/).pop().replace(/\.exe$/, "");
    return NODE_RUNTIMES.has(base);
  };
  const isPythonRuntime = (prog) => {
    const base = prog.split(/[\\/]/).pop().replace(/\.exe$/, "").toLowerCase();
    return base === "python" || base === "python3" || base === "py" || /^python3\.\d+$/.test(base);
  };

  // Node runtimes get the interceptor via NODE_OPTIONS (honored by every node
  // invocation in the tree) rather than a CLI argument.
  // The same option list loads in-process MCP awareness unless the operator
  // turns it off. Awareness does not add a process or a listen socket.
  // Python runtimes get sitecustomize.py on PYTHONPATH (needs vantio-agent-sdk).
  // That sitecustomize also loads MCP awareness.
  const awarenessOff = process.env.VANTIO_MCP_AWARENESS === "off" || process.env.VANTIO_MCP_AWARENESS === "0";
  // The removed withhold settings are read only to say once that they are
  // ignored. MCP awareness observes and records; it forwards every frame.
  const removedMcpSettings = [];
  if (process.env.VANTIO_MCP_MODE === "enforce") removedMcpSettings.push("VANTIO_MCP_MODE=enforce");
  if (process.env.VANTIO_MCP_INJECTION === "block") removedMcpSettings.push("VANTIO_MCP_INJECTION=block");
  if (process.env.VANTIO_MCP_RUG_PULL === "block") removedMcpSettings.push("VANTIO_MCP_RUG_PULL=block");
  const mcpRulesIgnored = mcpPolicyHasRules(process.env.VANTIO_MCP_POLICY);
  let extraNodeOptions = "";
  let extraPythonPath = "";
  // A script whose first line names node or python (an npm bin, a pip
  // console script) gets the same hook as `vantio run node|python <script>`.
  const shebangRuntime = isNodeRuntime(program) || isPythonRuntime(program) ? null : scriptRuntime(program);
  const nodeRuntime = isNodeRuntime(program) || shebangRuntime === "node";
  const pythonRuntime = isPythonRuntime(program) || shebangRuntime === "python";
  let nodeAwarenessSkipped = false;
  if (nodeRuntime) {
    const built = buildNodeOptions({
      binDir: dirname(fileURLToPath(import.meta.url)),
      awarenessWanted: !awarenessOff,
      nodeVersion: process.versions.node,
    });
    extraNodeOptions = built.nodeOptions;
    if (!awarenessOff && !built.importSupported) {
      // --import needs Node 18.18 or 19.0. Without it the child would not start.
      nodeAwarenessSkipped = true;
      process.stderr.write(
        `vantio run: MCP awareness is off because Node ${process.versions.node} has no --import (needs 18.18 or newer).\n`,
      );
    }
  } else if (pythonRuntime) {
    extraPythonPath = join(dirname(fileURLToPath(import.meta.url)), "python-wrap");
  }

  // Stored ~/.vantio/config.json is ignored. The CLI does not inject a
  // saved key or ingest URL. An explicit environment variable already present
  // on the parent is inherited with the rest of process.env.
  const mergedNodeOptions = [process.env.NODE_OPTIONS, extraNodeOptions].filter(Boolean).join(" ");
  const delim = process.platform === "win32" ? ";" : ":";
  const mergedPythonPath = extraPythonPath
    ? [extraPythonPath, process.env.PYTHONPATH].filter(Boolean).join(delim)
    : "";

  // One stable trace id for this `vantio run`. A VANTIO_TRACE_ID set by the
  // caller is used. An id that an outer `vantio run` handed out is not: that
  // run marks it in VANTIO_RUN_ISSUED_TRACE_ID, and a nested run then takes
  // its own id, so each run has its own record.
  const inheritedTraceId = process.env.VANTIO_TRACE_ID;
  const nestedRun = Boolean(inheritedTraceId) && process.env.VANTIO_RUN_ISSUED_TRACE_ID === inheritedTraceId;
  const runTraceId = (!nestedRun && inheritedTraceId) || `0x${randomUUID().replace(/-/g, "").slice(0, 16)}`;

  const childEnv = Object.assign(Object.create(null), process.env, {
    VANTIO_TRACE_ID: runTraceId,
    VANTIO_RUN_ISSUED_TRACE_ID: runTraceId,
    // The Python SDK writes this into its run record (VAN-589).
    VANTIO_CLI_VERSION: getVersion(),
    ...(values.audit     ? { VANTIO_AUDIT_MODE: "1" } : {}),
    ...(values.summary   ? { VANTIO_SUMMARY:    "1" } : {}),
    ...(values.json      ? { VANTIO_JSON:       "1" } : {}),
    ...(nodeRuntime || pythonRuntime ? {
      VANTIO_MCP_AWARENESS: awarenessOff || nodeAwarenessSkipped ? "off" : "on",
      VANTIO_MCP_MODE: "observe",
      VANTIO_MCP_INJECTION: "log",
      VANTIO_MCP_RUG_PULL: "log",
      ...(mcpRulesIgnored ? { VANTIO_MCP_RULES_NOTED: "1" } : {}),
    } : {}),
    ...(extraNodeOptions ? { NODE_OPTIONS: mergedNodeOptions } : {}),
    ...(mergedPythonPath ? { PYTHONPATH: mergedPythonPath } : {}),
  });

  // This run starts its own record, nested or not. Do not inherit the owner mark.
  delete childEnv.VANTIO_RUN_RECORD_OWNER_PID;

  // VAN-600: the outcome comes from the final record. A recorded call reads
  // as recorded; NOT_OBSERVED only when the record holds no counted call.
  let finalLog = null;
  function writeRunJson(exitCode, signal) {
    const counted = finalLog ? logCountedCalls(finalLog) : [];
    if (!values.json) {
      if (finalLog && counted.length === 0) process.stderr.write(`[ ∅ VANTIO ] ${ZERO_CALLS_TEXT} ${NO_RECORD_NOTE}\n`);
      // VAN-600: one final line when the record is partial or unknown, in
      // prove's wording. A complete record prints nothing more.
      const line = finalLog ? completenessLine(describeRecord(finalLog, Date.now(), runStateOf).completeness) : null;
      if (line) process.stderr.write(`[ ∅ VANTIO ] ${line}. Optics status: ${humanStatus("PARTIAL")}.\n`);
      return;
    }
    const rollup = rollupCalls(counted);
    const record = finalLog ? describeRecord(finalLog, Date.now(), runStateOf) : null;
    const completeness = record ? record.completeness : { state: "unknown", reason: "no run record was written" };
    // VAN-611: SUCCESS only when the record is complete. A record Optics
    // could only partly see (no hook attached, calls left out, the program
    // ended by a signal) is PARTIAL; completeness_reason names the signal.
    // OPTICS_ERROR is kept for Optics' own failure: no record was written.
    const opticsStatus = !record ? "OPTICS_ERROR" : completeness.state === "complete" ? "SUCCESS" : "PARTIAL";
    process.stdout.write(JSON.stringify(withSchema({
      command: "run",
      trace_id: runTraceId,
      exit_code: exitCode,
      signal: signal || null,
      optics_status: opticsStatus,
      application_status: rollup.applicationStatus,
      calls_recorded: counted.length,
      origin: record ? record.origin : "unknown",
      scope: record ? scopeLabel(record.scope) : "unknown",
      completeness: completeness.state,
      ...(completeness.reason ? { completeness_reason: completeness.reason } : {}),
      ...(counted.length === 0 ? { note: ZERO_CALLS_TEXT } : {}),
    })) + "\n");
  }

  process.stderr.write(`[ ∅ VANTIO ] run trace_id=${runTraceId}\n`);
  if (mcpRulesIgnored && (nodeRuntime || pythonRuntime) && !awarenessOff) {
    process.stderr.write(
      "[ ∅ VANTIO ] VANTIO_MCP_POLICY: allow/deny rules are ignored. Optics keeps only the approved pins. Rule-based control is Phantom Engine (Roadmap).\n",
    );
  }
  if (removedMcpSettings.length && (nodeRuntime || pythonRuntime) && !awarenessOff) {
    process.stderr.write(
      `[ ∅ VANTIO ] ${removedMcpSettings.join(", ")}: block mode was removed. MCP findings are logged only and every frame is forwarded.\n`,
    );
  }

  // VAN-581. A Node run that records no calls says so once at exit. The
  // Python SDK prints the same line itself, because only it knows that it
  // loaded. --json keeps stderr to the JSON events.
  const journalOffset = nodeRuntime ? liveJournalOffset() : 0;
  function writeZeroCallHint() {
    if (!nodeRuntime || values.json) return;
    if (inProcessCallCount(runTraceId, journalOffset) === 0) process.stderr.write(ZERO_CALL_HINT);
  }

  const startedAt = new Date().toISOString();
  // Installed before the program starts: a signal that arrives right after
  // the start must not find the default action (end this process at once).
  // Pass SIGTERM, SIGINT, SIGHUP and SIGQUIT to the child, then wait for it.
  // This process does not create a process group, so the signal goes to the
  // child only. A second signal is passed on too while the child is alive.
  // Once the child is gone a signal is dropped here: it is not sent to a pid
  // that may belong to another process by then, and the handlers stay
  // installed until the final record is written, so it cannot end this
  // process before that.
  // Ctrl+C, Ctrl+\ and a hangup from the terminal go to the whole foreground
  // process group, so the child already has them. Those are not sent again
  // (VAN-402): a program that treats a second Ctrl+C as "quit now" would skip
  // its cleanup. The same signals from kill, a supervisor or a parent are
  // passed on. SIGTERM is always passed on.
  const forwardedSignals = ["SIGTERM", "SIGINT", "SIGHUP", "SIGQUIT"];
  const forwarders = new Map();
  for (const name of forwardedSignals) {
    const handler = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      if (name !== "SIGTERM" && signalFromTerminal()) return;
      try { child.kill(name); } catch { /* the child is already gone */ }
    };
    forwarders.set(name, handler);
    process.on(name, handler);
  }
  function stopForwarding() {
    for (const [name, handler] of forwarders) process.removeListener(name, handler);
  }

  // VAN-588: with --json, stdout carries only the JSON document. The program's
  // own stdout goes to stderr, so `vantio run --json … | jq` always parses.
  const childStdio = values.json ? ["inherit", process.stderr, "inherit"] : "inherit";
  const child = spawn(program, programArgs, { stdio: childStdio, env: childEnv, shell: false });

  // A program that is not Node or Python has no in-process hook. Here the run
  // record is kept up to date from the process table while the program runs.
  // Node and Python programs keep their own running record (see interceptor.cjs
  // and _http_observe.py), so this process leaves that file alone until exit.
  const keepRunning = !nodeRuntime && !pythonRuntime;
  const intervalMs = runRecordIntervalMs();
  const RUNNING_MIN_GAP_MS = 250;
  let lastRunningWrite = 0;
  let runningTimer = null;
  let runningFlush = null;
  let finished = false;

  // VAN-709: the interval is written into the record (sampler_interval_ms).
  const sampleIntervalMs = procSampleIntervalMs();
  const sampler = child.pid && process.platform === "linux"
    ? createWrapSampler({
      procRoot: "/proc",
      rootPid: child.pid,
      intervalMs: sampleIntervalMs,
      // A hook loaded through a shebang does not see a native child (an npm
      // launcher that starts a native binary). Its new destinations still
      // print live from /proc. Node and Python processes print their own.
      onConnection: (nodeRuntime || pythonRuntime) && !shebangRuntime ? null : (conn) => {
        if (shebangRuntime && runtimeOfName(conn && conn.program)) return;
        try {
          const event = noteWrappedSocket(conn, {
            trace_id: runTraceId,
            system_hostname: hostname(),
          }, (later, err) => {
            if (err) {
              const detail = err.message ? String(err.message).split("\n")[0] : "failed";
              process.stderr.write(`vantio run: could not record the live destination: ${detail}\n`);
            } else if (later && later.flag === "new_destination") {
              process.stderr.write(formatLiveAlert(later));
            }
          });
          if (event && event.flag === "new_destination") process.stderr.write(formatLiveAlert(event));
        } catch (err) {
          const detail = err && err.message ? String(err.message).split("\n")[0] : "failed";
          process.stderr.write(`vantio run: could not record the live destination: ${detail}\n`);
        }
        // A new destination updates the running record now, at most 4 times a second.
        if (keepRunning && intervalMs > 0 && !finished) {
          const wait = RUNNING_MIN_GAP_MS - (Date.now() - lastRunningWrite);
          if (wait <= 0) {
            saveRunningRun();
          } else if (!runningFlush) {
            runningFlush = setTimeout(() => { runningFlush = null; saveRunningRun(); }, wait);
            if (runningFlush.unref) runningFlush.unref();
          }
        }
      },
    })
    : null;

  function wrappedRunInput(sampled) {
    return {
      traceId: runTraceId,
      program: basename(program),
      pid: child.pid || null,
      ppid: process.pid,
      startedAt,
      procSampling: Boolean(sampler),
      samplerIntervalMs: sampler ? sampleIntervalMs : null,
      runtime: nodeRuntime ? "node" : (pythonRuntime ? "python" : null),
      processes: sampled.processes,
      connections: sampled.connections,
    };
  }

  function saveRunningRun() {
    if (finished || !sampler) return;
    lastRunningWrite = Date.now();
    try {
      recordWrappedRun(Object.assign(wrappedRunInput(sampler.snapshot()), {
        running: true,
        updateIntervalMs: intervalMs,
      }));
    } catch (err) {
      const detail = err && err.message ? String(err.message).split("\n")[0] : "failed";
      process.stderr.write(`vantio run: could not update the running record: ${detail}\n`);
    }
  }

  if (keepRunning && sampler && intervalMs > 0) {
    runningTimer = setInterval(saveRunningRun, intervalMs);
    if (runningTimer.unref) runningTimer.unref();
  }

  function saveWrappedRun(exitCode, signal) {
    finished = true;
    if (runningTimer) clearInterval(runningTimer);
    runningTimer = null;
    if (runningFlush) clearTimeout(runningFlush);
    runningFlush = null;
    const sampled = sampler ? sampler.stop() : { processes: [], connections: [] };
    try {
      finalLog = recordWrappedRun(Object.assign(wrappedRunInput(sampled), { exitCode, signal })).log;
    } catch (err) {
      const detail = err && err.message ? String(err.message).split("\n")[0] : "failed";
      process.stderr.write(`vantio run: could not write the run record: ${detail}\n`);
    }
  }

  child.on("error", (err) => {
    process.stderr.write(`vantio: failed to start '${program}': ${err.message}\n`);
    saveWrappedRun(1, null);
    writeRunJson(1, null);
    process.exit(1);
  });

  child.on("exit", (code, signal) => {
    saveWrappedRun(signal === null ? (code ?? 1) : null, signal);
    writeZeroCallHint();
    if (signal !== null) {
      writeRunJson(null, signal);
      // The record is written. With the default disposition back, this ends
      // us with the same signal. The shell reports 128 plus the signal number.
      stopForwarding();
      process.kill(process.pid, signal);
      return;
    }
    const exitCode = code ?? 1;
    writeRunJson(exitCode, null);
    process.exit(exitCode);
  });
}

// Hidden local compatibility. Not listed in help, README, or usage errors.
// Deletes ~/.vantio/config.json only. Does not read or print the file and
// does not contact the network.
function logoutCommand(args = []) {
  // VAN-588: --help and -h only describe the command. They delete nothing.
  if (args.includes("--help") || args.includes("-h")) {
    process.stdout.write(
      "vantio logout — delete the local ~/.vantio/config.json\n\n" +
      "Usage:\n  vantio logout\n\n" +
      "Does not read or print the file and does not contact the network.\n",
    );
    return;
  }
  clearConfig();
  process.stdout.write(
    "Vantio Optics | Free Observability for AI Agents\n" +
    "Free, local-first observability for supported AI-agent traffic. Prompts and completions are never stored.\n",
  );
}

// ── shared formatting helpers ─────────────────────────────────────────────────────────────────────────

// Pad a string to a fixed width, truncating with '…' if needed.
function col(str, width) {
  const s = String(str ?? "");
  if (s.length > width) return s.slice(0, width - 1) + "…";
  return s.padEnd(width);
}

// ── prove helpers ─────────────────────────────────────────────────────────────────────────────
// Run logs live where the writers put them: $VANTIO_HOME/runs when that
// value is set and not blank, otherwise ~/.vantio/runs.
function runsDir() { return join(primaryHome(), "runs"); }

function runsDirLabel() {
  const extra = process.env.VANTIO_HOME;
  return typeof extra === "string" && extra.trim() ? runsDir() : "~/.vantio/runs";
}

// "finished", "running" or "unfinished". A record marked running whose update
// is older than 3 intervals (at least 15 s) is "unfinished": the program may
// have crashed or been killed, and the record is its last update.
function runStateName(log) { return runStateOf(log, Date.now()).state; }
function runStateNote(log) { return describeRunState(runStateOf(log, Date.now())); }

function parseSincePeriod(since) {
  if (since === "7d")  return 7  * 24 * 60 * 60 * 1000;
  if (since === "30d") return 30 * 24 * 60 * 60 * 1000;
  return 24 * 60 * 60 * 1000; // "24h" default
}

// Escape HTML entities — used in the HTML observation report generator.
function escHtml(s) {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// A count from a run file is shown as a number only when it is one.
function countText(n) {
  return typeof n === "number" && Number.isFinite(n) ? n.toLocaleString() : String(n ?? "—");
}

// Markdown text: a line break becomes a space, and each mark that can start
// inline markup, an HTML tag, or a table cell is escaped. Every backslash is
// escaped too, so an escaped pipe can never be turned back into a cell edge.
function mdText(s) {
  return String(s ?? "").replace(/[\r\n]+/g, " ").replace(/[\\`*_[\]<>|~&!]/g, (ch) => `\\${ch}`);
}

// A code span only for text that needs no escaping; anything else is escaped text.
function mdCode(s) {
  const text = String(s ?? "").replace(/[\r\n]+/g, " ");
  if (text && text.trim() === text && /^[^`|\\]*$/.test(text)) return `\`${text}\``;
  return mdText(text);
}

function formatBytes(n) {
  if (n < 1024) return n.toLocaleString() + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / (1024 * 1024)).toFixed(2) + " MB";
}

// Total bytes, or null when the log does not know them (VAN-589). A Python
// record before VAN-589 has no total_bytes and no per-call bytes; a missing
// size is unknown, not 0.
function knownTotalBytes(log, counted) {
  const summary = log.summary || {};
  if (typeof summary.total_bytes === "number" && Number.isFinite(summary.total_bytes)) return summary.total_bytes;
  if (Object.prototype.hasOwnProperty.call(summary, "total_bytes")) return null;
  let total = 0;
  for (const call of counted) {
    if (typeof call.bytes !== "number" || !Number.isFinite(call.bytes)) return null;
    total += call.bytes;
  }
  return total;
}

function versionText(log) {
  return log.cli_version ? `v${log.cli_version}` : "unknown";
}

function durationText(log, fallback) {
  return log.duration_ms != null ? `${Number(log.duration_ms).toLocaleString()} ms` : fallback;
}

// Owner decision, option A (VAN-394): a call with no known host is listed,
// but it is left out of the call count, the byte totals and the run status.
// The rule itself is countedCalls in optics-cx.cjs.
function noHostNote(noHost) {
  return `Calls with no known host: ${noHost} (listed above, not counted in the summary)`;
}

// A log from before option A is read as main read it: every call counts, so
// there is no no-host line (see logCountedCalls in optics-cx.cjs).
function generateHtmlReport(log) {
  const calls      = Array.isArray(log.calls) ? log.calls : [];
  const counted    = logCountedCalls(log);
  const noHost     = calls.length - counted.length;
  const summary    = log.summary || {};
  const totalCalls = summary.total_calls ?? counted.length;
  const totalBytes = knownTotalBytes(log, counted);
  const hosts      = Array.isArray(summary.hosts) ? summary.hosts
                     : [...new Set(counted.map((c) => c.hostname))];
  const rollup     = rollupCalls(counted);
  const traceId    = escHtml(log.trace_id    || "—");
  const pid        = escHtml(log.pid         || "—");
  const startedAt  = escHtml(log.started_at  || "—");
  const genAt      = escHtml(log.generated_at || new Date().toISOString());
  const durationMs = escHtml(durationText(log, "unknown"));
  const cliVer     = escHtml(versionText(log));
  const recordRows = describeLines(describeRecord(log, Date.now(), runStateOf))
    .map(([k, v]) => `      <dt>${escHtml(k)}</dt>  <dd>${escHtml(v)}</dd>`).join("\n");

  const rows = calls.map((c, i) => {
    const view = displayCall(c);
    const http = view.httpStatus != null ? String(view.httpStatus) : "—";
    return `        <tr>
          <td class="num">${i + 1}</td>
          <td class="mono">${escHtml(view.hostname || "—")}</td>
          <td>${escHtml(view.opticsLabel)}</td>
          <td>${escHtml(view.applicationLabel)}</td>
          <td class="num">${escHtml(http)}</td>
          <td class="num">${escHtml(view.bytes != null ? Number(view.bytes).toLocaleString() : "—")}</td>
          <td class="mono">${escHtml(view.ts || "—")}</td>
        </tr>`;
  }).join("\n");

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${REPORT_TITLE} — ${traceId}</title>
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif; margin: 0; padding: 40px 20px; background: #f7f7f7; color: #111; }
    .page { max-width: 960px; margin: 0 auto; background: #fff; border-radius: 8px; box-shadow: 0 1px 6px rgba(0,0,0,.09); padding: 44px 52px; }
    h1 { font-size: 1.3rem; font-weight: 700; margin: 0 0 4px; letter-spacing: -.3px; }
    .subtitle { color: #555; font-size: .875rem; margin: 0 0 28px; }
    .privacy-banner { background: #f0faf0; border: 1px solid #b3d9b3; border-radius: 6px; padding: 10px 16px; font-size: .875rem; margin-bottom: 32px; color: #1a5c1a; }
    h2 { font-size: .95rem; font-weight: 600; margin: 32px 0 12px; color: #333; border-top: 1px solid #eee; padding-top: 28px; }
    h2:first-of-type { border-top: none; padding-top: 0; }
    dl.meta { display: grid; grid-template-columns: max-content 1fr; gap: 5px 24px; margin: 0 0 8px; font-size: .875rem; }
    dl.meta dt { color: #666; font-weight: 500; }
    dl.meta dd { margin: 0; font-family: "SFMono-Regular", Consolas, monospace; }
    .metrics { display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 12px; margin-bottom: 8px; }
    .metric { background: #f5f5f5; border-radius: 6px; padding: 14px 16px; }
    .metric-value { font-size: 1.75rem; font-weight: 700; font-family: "SFMono-Regular", Consolas, monospace; line-height: 1.1; }
    .metric-label { color: #666; font-size: .72rem; margin-top: 4px; text-transform: uppercase; letter-spacing: .5px; }
    table { width: 100%; border-collapse: collapse; font-size: .835rem; }
    thead th { text-align: left; padding: 8px 10px; background: #f5f5f5; border-bottom: 2px solid #e0e0e0; font-weight: 600; font-size: .78rem; text-transform: uppercase; letter-spacing: .4px; color: #555; }
    tbody td { padding: 6px 10px; border-bottom: 1px solid #f0f0f0; }
    tbody tr:last-child td { border-bottom: none; }
    tbody tr:hover { background: #fafafa; }
    .num  { text-align: right; color: #888; }
    .mono { font-family: "SFMono-Regular", Consolas, monospace; font-size: .8rem; }
    .badge { display: inline-block; font-size: .7rem; font-weight: 600; padding: 2px 7px; border-radius: 3px; text-transform: uppercase; letter-spacing: .3px; font-family: "SFMono-Regular", Consolas, monospace; }
    .footer { margin-top: 40px; border-top: 1px solid #eee; padding-top: 16px; color: #aaa; font-size: .76rem; display: flex; justify-content: space-between; flex-wrap: wrap; gap: 8px; }
    .footer a { color: #aaa; }
    @media (max-width: 640px) { .page { padding: 24px 20px; } .metrics { grid-template-columns: repeat(2, 1fr); } }
  </style>
</head>
<body>
  <div class="page">
    <h1>${REPORT_TITLE}</h1>
    <p class="subtitle">Vantio Optics | Free Observability for AI Agents. Free, local-first observability for supported AI-agent traffic. Prompts and completions are never stored.</p>
    <p class="subtitle">${escHtml(UNSIGNED_NOTE)}</p>

    <div class="privacy-banner">
      ✓ <strong>Prompts and completions are never stored.</strong>
      This report contains hostnames, byte counts, process IDs, trace IDs, Optics status, and Application outcome. CLI ${cliVer}.
    </div>

    <h2>What this record is</h2>
    <dl class="meta">
${recordRows}
    </dl>

    <h2>Run identity</h2>
    <dl class="meta">
      <dt>Trace ID</dt>     <dd>${traceId}</dd>
      <dt>Run started</dt>  <dd>${startedAt}</dd>
      <dt>Generated</dt>    <dd>${genAt}</dd>
      ${runStateNote(log) ? `<dt>Run state</dt>    <dd>${escHtml(runStateNote(log))}</dd>` : ""}
      <dt>Duration</dt>     <dd>${durationMs}</dd>
      <dt>Process ID</dt>   <dd>${pid}</dd>
      <dt>CLI version</dt>  <dd>@vantio/cli ${cliVer}</dd>
    </dl>

    <h2>Summary</h2>
    <div class="metrics">
      <div class="metric"><div class="metric-value">${escHtml(countText(totalCalls))}</div><div class="metric-label">Total calls</div></div>
      <div class="metric"><div class="metric-value">${escHtml(totalBytes == null ? "unknown" : (totalBytes > 0 ? formatBytes(Number(totalBytes)) : "—"))}</div><div class="metric-label">Total bytes</div></div>
      <div class="metric"><div class="metric-value">${escHtml(hosts.length)}</div><div class="metric-label">Unique hosts</div></div>
      <div class="metric"><div class="metric-value">unknown</div><div class="metric-label">Cost (no token counts recorded)</div></div>
      <div class="metric"><div class="metric-value">${escHtml(humanStatus(summaryOpticsStatus(rollup.opticsStatus, reportCompleteness(log, Date.now(), runStateOf))))}</div><div class="metric-label">Optics status</div></div>
      <div class="metric"><div class="metric-value">${escHtml(humanStatus(rollup.applicationStatus))}</div><div class="metric-label">Application outcome</div></div>
    </div>

    <h2>Call log (${escHtml(countText(calls.length))} call${calls.length === 1 ? "" : "s"})</h2>
    ${calls.length === 0
      ? `<p style="color:#888;font-size:.875rem">${escHtml(ZERO_CALLS_TEXT)} ${escHtml(NO_RECORD_NOTE)}</p>`
      : `<table>
      <thead><tr>
        <th class=\"num\">#</th><th>Host</th><th>Optics status</th>
        <th>Application outcome</th><th class=\"num\">HTTP</th><th class=\"num\">Bytes</th><th>Timestamp</th>
      </tr></thead>
      <tbody>
${rows}
      </tbody>
    </table>`}
    ${noHost > 0 ? `<p style="color:#555;font-size:.875rem">${escHtml(noHostNote(noHost))}</p>` : ""}

    <div class="footer">
      <span>Generated by <a href="https://vantio.ai">Vantio AI</a> · <a href="https://vantio.ai/privacy">Privacy policy</a></span>
      <span>Report contains no prompts, completions, or content</span>
    </div>
  </div>
</body>
</html>`;
}

// VAN-600: the prove Summary row. A record that is not complete reads
// Partial with prove's completeness wording, never Successful.
function summaryStatusText(log, rollup) {
  const completeness = reportCompleteness(log, Date.now(), runStateOf);
  const status = summaryOpticsStatus(rollup.opticsStatus, completeness);
  const line = status === rollup.opticsStatus ? null : completenessLine(completeness);
  return line ? `${humanStatus(status)}: ${line.replace(/^Completeness: /, "completeness ")}` : humanStatus(status);
}

function proofJson(log) {
  const calls = Array.isArray(log.calls) ? log.calls : [];
  const counted = logCountedCalls(log);
  const rollup = rollupCalls(counted);
  const record = describeRecord(log, Date.now(), runStateOf);
  // VAN-600: PARTIAL, not SUCCESS, when the record is not complete.
  const opticsStatus = summaryOpticsStatus(rollup.opticsStatus, record.completeness);
  return withSchema({
    command: "prove",
    title: record.title,
    origin: record.origin,
    scope: record.scope,
    completeness: record.completeness,
    // VAN-611: how the program ended, as `vantio run` wrote it.
    exit_code: record.exit.code,
    exit_signal: record.exit.signal,
    // VAN-404: run files skipped while picking the latest run. 0 with --run.
    skipped_records: latestRunSkips,
    signed: false,
    unsigned_note: record.unsigned_note,
    trace_id: log.trace_id || null,
    pid: log.pid || null,
    started_at: log.started_at || null,
    generated_at: log.generated_at || null,
    duration_ms: log.duration_ms ?? null,
    run_state: runStateName(log),
    cli_version: log.cli_version || null,
    optics_status: opticsStatus,
    application_status: rollup.applicationStatus,
    summary: {
      total_calls: log.summary?.total_calls ?? counted.length,
      total_bytes: knownTotalBytes(log, counted),
      // Left out for a log written before option A.
      ...(hasNoHostField(log) ? { calls_without_host: calls.length - counted.length } : {}),
      // No token counts are recorded, so the cost is unknown (VAN-583).
      est_spend_usd: null,
      optics_status: opticsStatus,
      application_status: rollup.applicationStatus,
      ...(counted.length === 0 ? { note: ZERO_CALLS_TEXT } : {}),
    },
    calls: calls.map((call, index) => Object.assign({ index: index + 1 }, publicCall(call))),
  });
}

function publicCall(call) {
  return publicCallView(call);
}

function generateMarkdownReport(log) {
  const calls      = Array.isArray(log.calls) ? log.calls : [];
  const counted    = logCountedCalls(log);
  const noHost     = calls.length - counted.length;
  const summary    = log.summary || {};
  const totalCalls = summary.total_calls ?? counted.length;
  const totalBytes = knownTotalBytes(log, counted);
  const hosts      = Array.isArray(summary.hosts) ? summary.hosts
                     : [...new Set(counted.map((c) => c.hostname))];
  const rollup     = rollupCalls(counted);
  const recordRows = describeLines(describeRecord(log, Date.now(), runStateOf))
    .map(([k, v]) => `| ${mdText(k)} | ${mdText(v)} |`).join("\n");

  const rows = calls.map((c, i) => {
    const view = displayCall(c);
    const http = view.httpStatus != null ? view.httpStatus : "—";
    return `| ${i + 1} | ${mdCode(view.hostname || "—")} | ${mdText(view.opticsLabel)} | ${mdText(view.applicationLabel)} | ${mdText(http)} | ${mdText(view.bytes != null ? Number(view.bytes).toLocaleString() : "—")} | ${mdCode(view.ts || "—")} |`;
  }).join("\n");

  return `# ${REPORT_TITLE}

> Vantio Optics | Free Observability for AI Agents. Free, local-first observability for supported AI-agent traffic. Prompts and completions are never stored.

**${UNSIGNED_NOTE}**

**Privacy notice:** This report contains hostnames, byte counts, process IDs,
trace IDs, Optics status, and Application outcome. Prompts and completions are never stored.
CLI ${mdText(versionText(log))}.

---

## What this record is

| Field | Value |
|-------|-------|
${recordRows}

---

## Run identity

| Field | Value |
|-------|-------|
| Trace ID | ${mdCode(log.trace_id || "—")} |
| Run started | ${mdCode(log.started_at || "—")} |
| Generated | ${mdCode(log.generated_at || new Date().toISOString())} |
${runStateNote(log) ? `| Run state | ${runStateNote(log)} |\n` : ""}| Duration | ${mdCode(durationText(log, "unknown"))} |
| Process ID | ${mdCode(log.pid || "—")} |
| CLI version | ${mdCode(`@vantio/cli ${versionText(log)}`)} |

---

## Summary

| Metric | Value |
|--------|-------|
| Total calls | **${mdText(countText(totalCalls))}** |
| Total bytes | ${mdText(totalBytes == null ? "unknown" : (totalBytes > 0 ? countText(totalBytes) : "—"))} |
| Unique hosts | ${hosts.length} |
| Cost | unknown (no token counts are recorded) |
| Optics status | ${summaryStatusText(log, rollup)} |
| Application outcome | ${humanStatus(rollup.applicationStatus)} |

Hosts: ${hosts.map((h) => mdCode(h)).join(", ") || "—"}

---

## Call log (${mdText(String(calls.length))} call${calls.length === 1 ? "" : "s"})

| # | Host | Optics status | Application outcome | HTTP | Bytes | Timestamp |
|---|------|---------------|---------------------|------|-------|-----------|
${rows || "| — | — | — | — | — | — | — |"}
${calls.length === 0 ? `\n${ZERO_CALLS_TEXT} ${NO_RECORD_NOTE}\n` : ""}${noHost > 0 ? `\n${noHostNote(noHost)}\n` : ""}
---

*Generated by [Vantio AI](https://vantio.ai) · @vantio/cli ${mdText(versionText(log))}*
*Report contains no prompts, completions, or content · [Privacy policy](https://vantio.ai/privacy)*
`;
}

function listRuns(dir, asJson = false) {
  let entries = [];
  let skippedRecords = 0;
  try {
    entries = readdirSync(dir)
      .filter((f) => f.endsWith(".json"))
      .map((f) => {
        try {
          const loaded = readJsonFile(join(dir, f));
          if (loaded.unreadable || loaded.corrupt) {
            skippedRecords++;
            process.stderr.write(skippedLine("prove", join(dir, f), skipUnreadable(loaded.error)));
            return null;
          }
          const log = loaded.json;
          const kind = classifyRunRecord(log);
          if (kind.kind === "other") return null;
          if (!isReadable(kind)) {
            skippedRecords++;
            markSkipped();
            process.stderr.write(skippedLine("prove", join(dir, f), kind));
            return null;
          }
          return { f, log };
        } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => {
        const ta = a.log.generated_at ? new Date(a.log.generated_at).getTime() : 0;
        const tb = b.log.generated_at ? new Date(b.log.generated_at).getTime() : 0;
        return tb - ta;
      });
  } catch { /* dir doesn't exist */ }

  // VAN-588: --list honours --json. Key names follow diff's run totals.
  if (asJson) {
    const runs = entries.map(({ log }) => ({
      trace_id: log.trace_id || null,
      total_calls: log.summary?.total_calls ?? (Array.isArray(log.calls) ? logCountedCalls(log).length : null),
      total_bytes: log.summary?.total_bytes ?? null,
      started_at: log.started_at || null,
      generated_at: log.generated_at || null,
      run_state: runStateName(log),
    }));
    process.stdout.write(JSON.stringify(withSchema({ command: "prove", list: true, count: runs.length, skipped_records: skippedRecords, runs }), null, 2) + "\n");
    return;
  }

  if (entries.length === 0) {
    process.stdout.write(
      "No run logs found. Run an agent first:\n" +
      "  vantio run node agent.js\n\n" +
      `Run logs are written to ${runsDirLabel()}/ when LLM calls are intercepted.\n`
    );
    return;
  }

  process.stdout.write(`\nLocal run logs (${runsDirLabel()}):\n\n`);
  const W = { trace: 38, calls: 7, bytes: 14, date: 24 };
  const hdr = col("TRACE ID", W.trace) + "  " + col("CALLS", W.calls) + "  " + col("TOTAL BYTES", W.bytes) + "  " + col("DATE", W.date);
  const div = "-".repeat(hdr.length);
  process.stdout.write(`${div}\n${hdr}\n${div}\n`);
  for (const { log } of entries) {
    const calls = log.summary?.total_calls ?? (Array.isArray(log.calls) ? logCountedCalls(log).length : "—");
    const bytes = log.summary?.total_bytes;
    const date  = log.generated_at
      ? new Date(log.generated_at).toISOString().replace("T", " ").slice(0, 19) + " UTC"
      : "—";
    process.stdout.write(
      col((log.trace_id || "—") + (runStateName(log) === "finished" ? "" : ` [${runStateName(log)}]`), W.trace) + "  " +
      col(calls, W.calls) + "  " +
      col(bytes != null && bytes > 0 ? bytes.toLocaleString() : "—", W.bytes) + "  " +
      col(date, W.date) + "\n"
    );
  }
  process.stdout.write(`${div}\n${entries.length} run log(s)\n\n`);
  process.stdout.write(
    "Write an Optics observation report (unsigned):\n" +
    "  vantio prove                   → most recent run (HTML)\n" +
    "  vantio prove --run=<trace-id>  → specific run\n" +
    "  vantio prove --format=md       → Markdown to stdout\n"
  );
}

function findRunByPrefix(dir, prefix, cmd = "prove") {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch {
    return { path: null, empty: true };
  }
  const norm = prefix.replace(/[^a-zA-Z0-9_-]/g, "_");
  // A full trace id wins, even when it is also the start of a longer id.
  if (files.includes(`${norm}.json`)) return { path: join(dir, `${norm}.json`), empty: false };
  const matches = files.filter((f) => f.includes(norm));
  if (matches.length === 0) return { path: null, empty: true };
  if (matches.length > 1) {
    process.stderr.write(`vantio ${cmd}: '${prefix}' matches ${matches.length} runs. Use a longer prefix:\n`);
    for (const f of matches) process.stderr.write(`  ${f.replace(/\.json$/, "")}\n`);
    process.exit(1);
  }
  return { path: join(dir, matches[0]), empty: false };
}

// Run files are read only when they are regular files, not through a symlink.
// An explicit --from path is the operator's choice: a symlink or a pipe is read.
function readJsonFile(path, options) {
  const explicit = Boolean(options && options.explicit);
  let text;
  try {
    text = readRecordFile(path, { nofollow: !explicit, explicit });
  } catch (err) {
    return { unreadable: true, error: err };
  }
  try {
    // A run record from before VAN-592 is masked on read.
    return { json: maskRunLog(JSON.parse(text)) };
  } catch (err) {
    return { corrupt: true, error: err };
  }
}

// An --out path that names one of this process's own open descriptors.
function ownDescriptor(path) {
  if (path === "/dev/stdout") return 1;
  if (path === "/dev/stderr") return 2;
  const match = /^(?:\/dev\/fd|\/proc\/self\/fd)\/(\d+)$/.exec(String(path));
  return match ? Number(match[1]) : null;
}

// Write all of text to fd. A pipe set to non-blocking by another process can
// answer EAGAIN when it is full; wait briefly and go on (at most 30 s).
function writeAllSync(fd, text) {
  const buf = Buffer.from(text, "utf8");
  const deadline = Date.now() + 30000;
  let off = 0;
  while (off < buf.length) {
    try {
      off += writeSync(fd, buf, off, buf.length - off);
    } catch (err) {
      if (!err || err.code !== "EAGAIN" || Date.now() > deadline) throw err;
      try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); } catch { /* retry at once */ }
    }
  }
}

// The report is written for the owner only and never through a symlink onto a
// file. /dev/stdout, /dev/stderr and /dev/fd/N write to that descriptor. A
// symlink to a pipe, a terminal or another device is followed, because
// writing there cannot replace a file. Only a regular file is made 0600, so
// --out=/dev/null does not change /dev/null.
function writeOwnerOnly(path, text) {
  const own = process.platform === "win32" ? null : ownDescriptor(path);
  if (own != null) {
    writeAllSync(own, text);
    return;
  }
  const nofollow = fsConstants.O_NOFOLLOW || 0;
  let fd;
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | nofollow, 0o600);
  } catch (err) {
    if (!err || err.code !== "ELOOP" || !nofollow) throw err;
    // A symlink. Open what it names without O_CREAT or O_TRUNC, so nothing is
    // created or cut, and write only when it is not a regular file.
    const linked = openSync(path, fsConstants.O_WRONLY);
    try {
      if (fstatSync(linked).isFile()) throw err;
      writeAllSync(linked, text);
    } finally {
      closeSync(linked);
    }
    return;
  }
  try {
    if (fstatSync(fd).isFile()) fchmodSync(fd, 0o600);
    writeFileSync(fd, text, "utf8");
  } finally {
    closeSync(fd);
  }
}

// VAN-588: a run named on the command line that matches no run log is exit 1,
// as a named run that cannot be read is.
function failNoRun(cmd, ids) {
  const which = ids.map((id) => `'${id}'`).join(" and ");
  process.stderr.write(`vantio ${cmd}: no run log matched ${which}. See 'vantio prove --list'.\n`);
  process.exit(1);
}

function failUnreadable(cmd, path, err) {
  const detail = err && err.message ? String(err.message).split("\n")[0] : "could not read the file";
  process.stderr.write(`vantio ${cmd}: could not read ${path}: ${detail}\n`);
  process.exit(1);
}

// VAN-404 (owner decision, option 3): a run file that cannot be read or is
// not valid JSON (for example a record cut short by a crash) is skipped with
// one stderr line, the other runs are still read, and the command exits 2. A
// run the user named that cannot be read is still exit 1.
const EXIT_SKIPPED = 2;
// Records skipped while picking the latest run, for prove --json and tail --json.
let latestRunSkips = 0;

// Any skipped run file sets exit 2: one that cannot be read, and one that
// does not match its schema or is newer (VAN-593). Zach, Dec 3: non-zero
// "when anything was skipped".
function markSkipped() {
  if (!process.exitCode) process.exitCode = EXIT_SKIPPED;
}

function skipUnreadable(err) {
  markSkipped();
  const detail = err && err.message ? String(err.message).split("\n")[0] : "unknown error";
  return { kind: "unreadable", reason: `could not read the file (${detail})` };
}

// A record that does not match its schema, or is from a newer schema, is
// skipped with one line through onSkip (VAN-593).
function findMostRecentRun(dir, onSkip = null) {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return null; }
  if (files.length === 0) return null;
  let newest = null, newestTime = 0;
  for (const f of files) {
    const p = join(dir, f);
    try {
      // Prefer the JSON's generated_at timestamp for stable ordering (mtime can
      // be the same when fixtures are written in quick succession in tests).
      let t = 0;
      const loaded = readJsonFile(p);
      const log = loaded.json;
      // A JSON file that is not a run log is never the latest run (VAN-415).
      // prove --list, search, discover and coverage skip it too. A file that
      // could not be read or parsed is skipped with one line (VAN-404).
      if (loaded.unreadable || loaded.corrupt) {
        latestRunSkips++;
        if (onSkip) onSkip(p, skipUnreadable(loaded.error));
        continue;
      }
      if (log?.vantio_run_log !== "1") continue;
      const kind = classifyRunRecord(log);
      if (!isReadable(kind)) {
        latestRunSkips++;
        markSkipped();
        if (onSkip) onSkip(p, kind);
        continue;
      }
      if (log?.generated_at) t = new Date(log.generated_at).getTime();
      else if (log?.started_at) t = new Date(log.started_at).getTime();
      if (!t) t = lstatSync(p).mtimeMs;
      if (t > newestTime) { newestTime = t; newest = p; }
    } catch { /* skip */ }
  }
  return newest;
}

async function proveCommand(args) {
  const { values } = parseArgsSafe("prove", {
    args,
    options: {
      list:   { type: "boolean", default: false },
      run:    { type: "string" },
      from:   { type: "string" },
      format: { type: "string",  default: "html" },
      json:   { type: "boolean", default: false },
      out:    { type: "string" },
      "observation-digest": { type: "boolean", default: false },
      help:   { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) { process.stdout.write(PROVE_HELP); return; }
  const wantDigest = values["observation-digest"];
  if (wantDigest && values.list) {
    process.stderr.write("vantio prove: --observation-digest is its own output; leave out --json, --format and --list\n");
    process.exit(1);
  }

  const dir = runsDir();

  if (values.list) { listRuns(dir, values.json); return; }

  let logPath;
  if (values.from) {
    logPath = values.from.replace(/^~/, homedir());
    if (!existsSync(logPath)) {
      process.stderr.write(`vantio prove: file not found: ${logPath}\n`);
      process.exit(1);
    }
  } else if (values.run) {
    const found = findRunByPrefix(dir, values.run, "prove");
    if (!found.path) failNoRun("prove", [values.run]);
    logPath = found.path;
  } else {
    logPath = findMostRecentRun(dir, (p, kind) => process.stderr.write(skippedLine("prove", p, kind)));
    if (!logPath) {
      process.stdout.write(
        "No local run logs found. Run an agent first:\n" +
        "  vantio run node agent.js\n\n" +
        "Then write an Optics observation report:\n" +
        "  vantio prove\n"
      );
      return;
    }
    process.stderr.write(`[ ∅ VANTIO ] Using most recent run log: ${runsDirLabel()}/${logPath.split(/[\\/]/).pop()}\n`);
  }

  const loaded = readJsonFile(logPath, { explicit: Boolean(values.from) });
  if (loaded.unreadable || loaded.corrupt) failUnreadable("prove", logPath, loaded.error);
  const log = loaded.json;
  if (!log || typeof log !== "object" || Array.isArray(log)) {
    process.stderr.write(`vantio prove: could not read log: not a JSON object\n`);
    process.exit(1);
  }
  // A file picked from the runs folder must be a run log, as for tail,
  // search and diff (VAN-415). An explicit --from file is read as before.
  if (!values.from && log.vantio_run_log !== "1") {
    process.stderr.write(`vantio prove: not a Vantio run log: ${logPath}\n`);
    process.exit(1);
  }
  // A run record that does not match its schema, or is newer than this
  // reader, is not rendered (VAN-593). A --from file that is not a run record
  // is rendered as before.
  const recordKind = classifyRunRecord(log);
  if (recordKind.kind !== "other" && !isReadable(recordKind)) {
    process.stderr.write(skippedLine("prove", logPath, recordKind));
    process.exit(1);
  }

  const formatGiven = args.some((a) => a === "--format" || a.startsWith("--format="));
  // VAN-644 (Roadmap preview): Contract B. Unsigned; nothing is promoted.
  if (wantDigest) {
    if (values.json || formatGiven) {
      process.stderr.write("vantio prove: --observation-digest is its own output; leave out --json, --format and --list\n");
      process.exit(1);
    }
    if (recordKind.kind === "other") {
      process.stderr.write(`vantio prove: --observation-digest needs a Vantio run log: ${logPath}\n`);
      process.exit(1);
    }
    const info = describeRecord(log, Date.now(), runStateOf);
    let text;
    try {
      const out = buildObservationDigest(log, { origin: info.origin, completeness: info.completeness.state });
      text = JSON.stringify(out, null, 2) + "\n";
    } catch (err) {
      process.stderr.write(`vantio prove: could not build the observation digest: ${err.message}\n`);
      process.exit(1);
    }
    if (values.out) {
      try {
        writeFileSync(values.out, text, "utf8");
      } catch (err) {
        const detail = err && err.message ? String(err.message).split("\n")[0] : "could not write the digest";
        process.stderr.write(`vantio prove: could not write ${values.out}: ${detail}\n`);
        process.exit(1);
      }
      process.stdout.write(`Unsigned observation digest written to: ${values.out}\n`);
    } else {
      process.stdout.write(text);
    }
    return;
  }
  if (values.json && formatGiven) {
    process.stderr.write("vantio prove: use either --json or --format, not both\n");
    process.exit(1);
  }

  const format = (values.format || "html").toLowerCase();
  if (!values.json && format !== "html" && format !== "md") {
    process.stderr.write(`vantio prove: invalid format '${format}'. Use html or md.\n`);
    process.exit(1);
  }

  const report = values.json
    ? JSON.stringify(proofJson(log), null, 2) + "\n"
    : (format === "html" ? generateHtmlReport(log) : generateMarkdownReport(log));

  function writeProof(outPath) {
    try {
      writeOwnerOnly(outPath, report);
    } catch (err) {
      const detail = err && err.message ? String(err.message).split("\n")[0] : "could not write the report";
      process.stderr.write(`vantio prove: could not write ${outPath}: ${detail}\n`);
      process.exit(1);
    }
    process.stdout.write(`✓ ${REPORT_TITLE} written to: ${outPath}\n`);
  }

  if (values.out) {
    writeProof(values.out);
  } else if (!values.json && format === "html") {
    const safeid = (log.trace_id || "unknown").replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 40);
    writeProof(`vantio-observation-${safeid}.html`);
  } else {
    process.stdout.write(report);
  }
}

// ── discover (local run history) ─────────────────────────────────────────────
// discover reads runsDir() only. It does not contact the
// network and it does not read stored account config or environment secrets.

function discoverLocalCommand(since, hostFilter, asJson, includeDemo = false) {
  const cutoff = Date.now() - parseSincePeriod(since);

  let files = [];
  try { files = readdirSync(runsDir()).filter((f) => f.endsWith(".json")); } catch { /* dir missing */ }

  const hostMap = new Map();
  let scannedRuns = 0;
  // VAN-394: a call with no known host is left out of the host rows and the
  // totals. It is counted on its own line.
  let noHostCalls = 0;
  let runningRuns = 0;
  let unfinishedRuns = 0;
  let skippedRecords = 0;
  // VAN-516 / VAN-611: the origin rule. Demo runs stay out of the history
  // unless asked; runs of unknown origin are kept and counted apart.
  let demoRunsSkipped = 0;
  let unknownOriginRuns = 0;
  // VAN-600: runs whose record is not complete (prove's rule), and how many
  // of those ended by a signal. Their calls are listed, but not as SUCCESS.
  let partialRuns = 0;
  let unknownCompletenessRuns = 0;
  let signalEndedRuns = 0;
  const hostNeedle = hostFilter ? String(hostFilter).toLowerCase() : "";
  // VAN-641: the calls behind the host rows, so the JSON rollup reads their
  // HTTP status. A host whose calls got HTTP 500 is not SUCCESS.
  const listedCalls = [];
  for (const f of files) {
    const filePath = join(runsDir(), f);
    try {
      const s = lstatSync(filePath);
      if (s.mtimeMs < cutoff) continue;
      const loaded = readJsonFile(filePath);
      if (loaded.unreadable || loaded.corrupt) {
        // VAN-404: one stderr line, even with --json; stdout stays the JSON.
        skippedRecords++;
        process.stderr.write(skippedLine("discover", filePath, skipUnreadable(loaded.error)));
        continue;
      }
      const log = loaded.json;
      const kind = classifyRunRecord(log);
      if (kind.kind !== "other" && !isReadable(kind)) {
        skippedRecords++;
        markSkipped();
        // One stderr line, also with --json; stdout stays the JSON (VAN-404).
        process.stderr.write(skippedLine("discover", filePath, kind));
        continue;
      }
      if (log?.vantio_run_log !== "1" || !Array.isArray(log.calls)) continue;
      const origin = runOrigin(log);
      if (origin === "demo" && !includeDemo) {
        demoRunsSkipped++;
        continue;
      }
      if (origin === "unknown") unknownOriginRuns++;
      scannedRuns++;
      const state = runStateName(log);
      if (state === "running") runningRuns++;
      else if (state === "unfinished") unfinishedRuns++;
      const completeness = reportCompleteness(log, Date.now(), runStateOf);
      if (completeness.state === "partial") partialRuns++;
      else if (completeness.state === "unknown") unknownCompletenessRuns++;
      if (completeness.state !== "complete" && typeof log.exit_signal === "string" && log.exit_signal) signalEndedRuns++;
      const ts = log.generated_at ? new Date(log.generated_at).getTime() : 0;
      // A log from before option A is read as main read it: a call with no
      // host is a row named `unknown`, and there is no no-host count.
      const optionA = hasNoHostField(log);
      for (const call of log.calls) {
        if (!call.hostname && optionA) {
          if (!hostNeedle) noHostCalls++;
          continue;
        }
        const h = call.hostname || "unknown";
        if (hostNeedle && !h.toLowerCase().includes(hostNeedle)) continue;
        const rec = hostMap.get(h) || { host: h, total: 0, bytes: 0, last_seen: null };
        rec.total++;
        rec.bytes += call.bytes || 0;
        if (!rec.last_seen || ts > rec.last_seen) rec.last_seen = ts;
        hostMap.set(h, rec);
        listedCalls.push(call);
      }
    } catch { /* skip corrupt files */ }
  }

  const hosts = [...hostMap.values()].sort((a, b) => (b.last_seen || 0) - (a.last_seen || 0));
  if (asJson) {
    process.stdout.write(JSON.stringify(withSchema({
      command: "discover",
      since,
      scanned_runs: scannedRuns,
      running_runs: runningRuns,
      unfinished_runs: unfinishedRuns,
      skipped_records: skippedRecords,
      demo_runs_skipped: demoRunsSkipped,
      unknown_origin_runs: unknownOriginRuns,
      partial_runs: partialRuns,
      completeness_unknown_runs: unknownCompletenessRuns,
      signal_ended_runs: signalEndedRuns,
      optics_status: !hosts.length ? "NOT_OBSERVED" : partialRuns + unknownCompletenessRuns ? "PARTIAL" : "SUCCESS",
      application_status: hosts.length ? rollupCalls(listedCalls.map((call) => ({ status: displayCall(call).httpStatus }))).applicationStatus : "NOT_OBSERVED",
      // With --host the list is one host's rows, so this count is left out.
      ...(hostNeedle ? {} : { calls_without_host: noHostCalls }),
      hosts: hosts.map((h) => ({
        host: h.host,
        total: h.total,
        bytes: h.bytes,
        last_seen: h.last_seen ? new Date(h.last_seen).toISOString() : null,
      })),
    }), null, 2) + "\n");
    return;
  }

  if (demoRunsSkipped > 0) {
    process.stderr.write(`vantio discover: left out ${demoRunsSkipped} demo run(s) from vantio demo. Show them with --include-demo.\n`);
  }
  process.stdout.write(`\nVantio Optics — local run history (last ${since})\n`);
  process.stdout.write(`  Scanned ${scannedRuns} run log(s) from ${runsDirLabel()}\n`);
  if (unknownOriginRuns) {
    process.stdout.write(`  ${unknownOriginRuns} run(s) of unknown origin (written before records said where they came from) are included.\n`);
  }
  if (includeDemo && scannedRuns) process.stdout.write("  Demo runs from vantio demo are included (--include-demo); their calls are not real traffic.\n");
  if (runningRuns) process.stdout.write(`  ${runningRuns} run(s) still running. Their calls so far are included.\n`);
  if (unfinishedRuns) {
    process.stdout.write(`  ${unfinishedRuns} run(s) unfinished: no update for a while, so the program may have crashed or been killed. Their last update is included.\n`);
  }
  if (partialRuns + unknownCompletenessRuns) {
    process.stdout.write(`  ${partialRuns + unknownCompletenessRuns} run(s) with completeness partial (${partialRuns}) or unknown (${unknownCompletenessRuns}), ${signalEndedRuns} ended by a signal. Their recorded calls are included; calls made after a hook's last write are not in the record. Optics status: ${humanStatus("PARTIAL")}.\n`);
  }

  if (hosts.length === 0) {
    if (scannedRuns === 0) {
      process.stdout.write(`\nNo run logs found for the last ${since}.\n`);
      process.stdout.write(`  Run an agent:  vantio run node agent.js\n`);
      process.stdout.write(`  Then re-run:   vantio discover\n`);
    } else {
      process.stdout.write(`\n${ZERO_CALLS_TEXT} Window: last ${since}, ${scannedRuns} run log(s) scanned. ${NO_RECORD_NOTE}\n`);
      process.stdout.write(`  Check that your agent is actually making LLM API calls.\n`);
    }
    if (noHostCalls > 0) process.stdout.write(`Calls with no known host: ${noHostCalls} (not counted above)\n`);
    process.stdout.write("Next: vantio run node agent.js\n");
    return;
  }

  const W = { host: 32, calls: 7, bytes: 14, last: 24 };
  const hdr = col("TARGET HOST", W.host) + "  " + col("CALLS", W.calls) + "  " + col("TOTAL BYTES", W.bytes) + "  " + col("LAST RUN", W.last);
  const div = "-".repeat(hdr.length);
  process.stdout.write(`\n${div}\n${hdr}\n${div}\n`);
  for (const h of hosts) {
    const lastRun = h.last_seen
      ? new Date(h.last_seen).toISOString().replace("T", " ").slice(0, 19) + " UTC"
      : "—";
    process.stdout.write(
      col(h.host, W.host) + "  " +
      col(h.total, W.calls) + "  " +
      col(h.bytes > 0 ? h.bytes.toLocaleString() : "—", W.bytes) + "  " +
      col(lastRun, W.last) + "\n"
    );
  }
  process.stdout.write(`${div}\n`);
  const totalCalls = hosts.reduce((a, h) => a + h.total, 0);
  process.stdout.write(`${hosts.length} host(s)  |  ${totalCalls} total call(s) observed locally\n`);
  if (noHostCalls > 0) process.stdout.write(`Calls with no known host: ${noHostCalls} (not counted above)\n`);
  process.stdout.write("Next: vantio search <query>\n\n");
}

async function discoverCommand(args) {
  const { values } = parseArgsSafe("discover", {
    args,
    options: {
      since: { type: "string",  default: "24h" },
      host:  { type: "string" },
      json:  { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      "include-demo": { type: "boolean", default: false },
      help:  { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) {
    process.stdout.write(DISCOVER_HELP);
    return;
  }

  const validPeriods = new Set(["24h", "7d", "30d"]);
  if (!validPeriods.has(values.since)) {
    process.stderr.write(`vantio discover: invalid --since value '${values.since}'. Use 24h, 7d, or 30d.\n`);
    process.exit(1);
  }

  discoverLocalCommand(values.since, values.host, values.json, values["include-demo"]);
}

// ── inspect helpers (search / tail / diff) ───────────────────────────────────────────────────

function loadRunLog(path, cmd) {
  const loaded = readJsonFile(path);
  if (loaded.unreadable || loaded.corrupt) failUnreadable(cmd, path, loaded.error);
  const log = loaded.json;
  if (log?.vantio_run_log !== "1") {
    process.stderr.write(`vantio ${cmd}: not a Vantio run log: ${path}\n`);
    process.exit(1);
  }
  const kind = classifyRunRecord(log);
  if (!isReadable(kind)) {
    process.stderr.write(skippedLine(cmd, path, kind));
    process.exit(1);
  }
  return log;
}

function tryLoadRunLog(path) {
  const loaded = readJsonFile(path);
  if (loaded.unreadable || loaded.corrupt || !isReadable(classifyRunRecord(loaded.json))) return null;
  return loaded.json;
}

function resolveRunPath(dir, runPrefix, cmd) {
  if (runPrefix) return findRunByPrefix(dir, runPrefix, cmd);
  const newest = findMostRecentRun(dir, (p, kind) => process.stderr.write(skippedLine(cmd, p, kind)));
  if (!newest) return { path: null, empty: true };
  return { path: newest, empty: false };
}

// A record that does not match its schema, or is newer, is left out and
// passed to onSkip (VAN-593).
function listValidRunEntries(dir, sinceMs = null, onSkip = null) {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); } catch { return []; }
  const cutoff = sinceMs != null ? Date.now() - sinceMs : null;
  const out = [];
  for (const f of files) {
    const p = join(dir, f);
    try {
      const loaded = readJsonFile(p);
      if (loaded.unreadable || loaded.corrupt) {
        if (onSkip) onSkip(p, skipUnreadable(loaded.error));
        continue;
      }
      const log = loaded.json;
      const kind = classifyRunRecord(log);
      if (kind.kind === "other") continue;
      if (!isReadable(kind)) {
        markSkipped();
        if (onSkip) onSkip(p, kind);
        continue;
      }
      if (cutoff != null) {
        const t = log.generated_at ? new Date(log.generated_at).getTime()
          : (log.started_at ? new Date(log.started_at).getTime() : 0);
        if (!t || t < cutoff) continue;
      }
      out.push({ path: p, log });
    } catch { /* skip bad files */ }
  }
  return out.sort((a, b) => {
    const ta = a.log.generated_at ? new Date(a.log.generated_at).getTime() : 0;
    const tb = b.log.generated_at ? new Date(b.log.generated_at).getTime() : 0;
    return tb - ta;
  });
}

function callSearchBlob(call, traceId) {
  return [
    traceId || "",
    call.hostname || "",
    call.provider || "",
    call.method || "",
    call.path || "",
    call.action || "",
    call.error || "",
    call.error_class || "",
  ].join(" ").toLowerCase();
}

// Column widths shared by the header and every row. Trace ID is never truncated.
const CALL_COLS = { ts: 24, host: 28, optics: 16, outcome: 18, route: 36, bytes: 10 };

function formatCallLine(call, traceId) {
  const view = displayCall(call);
  const host = view.hostname || "—";
  const method = view.method || "";
  const path = view.path || "";
  const route = [method, path].filter(Boolean).join(" ") || "—";
  const bytes = view.bytes != null ? Number(view.bytes).toLocaleString() : "—";
  const ts = view.ts || "—";
  const tid = traceId ? String(traceId) : "—";
  return `${col(ts, CALL_COLS.ts)}  ${col(host, CALL_COLS.host)}  ${col(view.opticsLabel, CALL_COLS.optics)}  ` +
    `${col(view.applicationLabel, CALL_COLS.outcome)}  ${col(route, CALL_COLS.route)}  ${col(bytes, CALL_COLS.bytes)}  ${tid}`;
}

function printCallHeader() {
  const hdr =
    col("TIMESTAMP", CALL_COLS.ts) + "  " +
    col("HOST", CALL_COLS.host) + "  " +
    col("OPTICS STATUS", CALL_COLS.optics) + "  " +
    col("APP OUTCOME", CALL_COLS.outcome) + "  " +
    col("METHOD / PATH", CALL_COLS.route) + "  " +
    col("BYTES", CALL_COLS.bytes) + "  TRACE ID";
  process.stdout.write(`${hdr}\n${"-".repeat(hdr.length)}\n`);
}

async function searchCommand(args) {
  const { values, positionals } = parseArgsSafe("search", {
    args,
    options: {
      host:     { type: "string" },
      provider: { type: "string" },
      action:   { type: "string" },
      run:      { type: "string" },
      since:    { type: "string" },
      json:     { type: "boolean", default: false },
      "include-demo": { type: "boolean", default: false },
      help:     { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });

  if (values.help) { process.stdout.write(SEARCH_HELP); return; }

  const query = (positionals[0] || "").trim().toLowerCase();
  if (!query && !values.host && !values.provider && !values.action && !values.run) {
    process.stderr.write("vantio search: provide a query or a filter (--host, --provider, --action, --run)\n\n");
    process.stdout.write(SEARCH_HELP);
    process.exit(1);
  }

  if (values.since && !["24h", "7d", "30d"].includes(values.since)) {
    process.stderr.write("vantio search: invalid --since value. Use 24h, 7d, or 30d.\n");
    process.exit(1);
  }

  const dir = runsDir();
  let entries;
  let skippedRecords = 0;
  if (values.run) {
    const found = findRunByPrefix(dir, values.run, "search");
    if (!found.path) failNoRun("search", [values.run]);
    entries = [{ path: found.path, log: loadRunLog(found.path, "search") }];
  } else {
    const sinceMs = values.since ? parseSincePeriod(values.since) : null;
    entries = listValidRunEntries(dir, sinceMs, (p, kind) => {
      skippedRecords++;
      // VAN-404: an unreadable file is named on stderr even with --json.
      process.stderr.write(skippedLine("search", p, kind));
    });
  }
  // VAN-516 / VAN-611: the origin rule, as in discover. A run named by --run
  // is searched even when it is a demo run.
  let demoRunsSkipped = 0;
  if (!values.run && !values["include-demo"]) {
    entries = entries.filter(({ log }) => {
      if (runOrigin(log) !== "demo") return true;
      demoRunsSkipped++;
      return false;
    });
  }
  if (demoRunsSkipped > 0 && !values.json) {
    process.stderr.write(`vantio search: left out ${demoRunsSkipped} demo run(s) from vantio demo. Show them with --include-demo.\n`);
  }

  if (entries.length === 0) {
    process.stdout.write(
      "No local run logs found. Wrap an agent first:\n" +
      "  vantio run node agent.js\n"
    );
    return;
  }

  const hostF = (values.host || "").toLowerCase();
  const providerF = (values.provider || "").toLowerCase();
  const actionF = (values.action || "").toLowerCase();
  const hits = [];
  // The hits that count (VAN-394). A call with no known host is listed, but
  // it does not count, except in a log from before option A.
  const countedHits = [];

  for (const { log } of entries) {
    const calls = Array.isArray(log.calls) ? log.calls : [];
    const optionA = hasNoHostField(log);
    for (let i = 0; i < calls.length; i++) {
      const call = calls[i];
      if (hostF && !(call.hostname || "").toLowerCase().includes(hostF)) continue;
      if (providerF && !(call.provider || "").toLowerCase().includes(providerF)) continue;
      if (actionF && !(call.action || "").toLowerCase().includes(actionF)) continue;
      if (query && !callSearchBlob(call, log.trace_id).includes(query)) continue;
      const hit = { trace_id: log.trace_id || null, index: i + 1, call };
      hits.push(hit);
      if (call.hostname || !optionA) countedHits.push(hit);
    }
  }

  if (values.json) {
    process.stdout.write(JSON.stringify(withSchema({
      command: "search",
      query: query || null,
      matches: hits.length,
      skipped_records: skippedRecords,
      demo_runs_skipped: demoRunsSkipped,
      // A hit with no known host is listed, but it is not counted for the
      // status (VAN-394), as in prove and discover.
      optics_status: countedHits.length ? "SUCCESS" : "NOT_OBSERVED",
      application_status: rollupCalls(countedHits.map((hit) => ({ status: displayCall(hit.call).httpStatus }))).applicationStatus,
      calls: hits.map((hit) => Object.assign({ trace_id: hit.trace_id, index: hit.index }, publicCall(hit.call))),
    }), null, 2) + "\n");
    return;
  }

  if (hits.length === 0) {
    process.stdout.write("No matching calls in local run logs.\n");
    return;
  }

  process.stdout.write(`\nSearch results — ${hits.length} call(s)\n\n`);
  printCallHeader();
  for (const h of hits) {
    process.stdout.write(formatCallLine(h.call, h.trace_id) + "\n");
  }
  process.stdout.write(`\n${hits.length} match(es).\nNext: vantio prove --run=<trace-id>\n`);
}

function readCallsFromLog(log) {
  return Array.isArray(log.calls) ? log.calls : [];
}

function printTailCalls(log, lines, asJson, showAll) {
  const calls = readCallsFromLog(log);
  const counted = logCountedCalls(log);
  const noHost = calls.length - counted.length;
  const slice = showAll ? calls : (lines === 0 ? [] : calls.slice(-lines));
  if (asJson) {
    const shown = slice.map((call) => publicCall(call));
    process.stdout.write(JSON.stringify(withSchema({
      command: "tail",
      trace_id: log.trace_id || null,
      // Same counting rule as prove and discover (VAN-394): a call with no
      // known host is listed in `calls`, but it is not counted here.
      total_calls: counted.length,
      ...(hasNoHostField(log) ? { calls_without_host: noHost } : {}),
      shown: shown.length,
      // VAN-404: run files skipped while picking the latest run. 0 with --run.
      skipped_records: latestRunSkips,
      // From the whole run's counted calls, not from the rows shown, so that
      // `-n 1` says what prove, search and the run summary say.
      optics_status: rollupCalls(counted).opticsStatus,
      application_status: rollupCalls(counted).applicationStatus,
      calls: shown,
    }), null, 2) + "\n");
    return shown.length;
  }
  process.stdout.write(
    `\nTail — trace ${log.trace_id || "—"} · showing ${slice.length} of ${calls.length} call(s)` +
    (noHost > 0 ? ` (${counted.length} counted, ${noHost} with no known host)` : "") + "\n\n"
  );
  if (slice.length === 0) {
    if (calls.length === 0) process.stdout.write(`${ZERO_CALLS_TEXT} ${NO_RECORD_NOTE}\n`);
    process.stdout.write(`Next: vantio prove --run=${log.trace_id || ""}\n`);
    return 0;
  }
  printCallHeader();
  for (const c of slice) process.stdout.write(formatCallLine(c, log.trace_id) + "\n");
  process.stdout.write(`\nNext: vantio prove --run=${log.trace_id || ""}\n`);
  return slice.length;
}

async function tailCommand(args) {
  const { values } = parseArgsSafe("tail", {
    args,
    options: {
      run:     { type: "string" },
      lines:   { type: "string", short: "n", default: "20" },
      all:     { type: "boolean", default: false },
      follow:  { type: "boolean", short: "f", default: false },
      json:    { type: "boolean", default: false },
      help:    { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });

  if (values.help) { process.stdout.write(TAIL_HELP); return; }

  if (values.json && values.follow) {
    process.stderr.write("vantio tail: --json and --follow cannot be used together\n");
    process.exit(1);
  }

  const linesGiven = args.some((arg) => arg === "-n" || arg === "--lines" || arg.startsWith("--lines=") || /^-n\d/.test(arg));
  if (values.all && linesGiven) {
    process.stderr.write("vantio tail: use either --all or --lines, not both\n");
    process.exit(1);
  }

  const n = Number.parseInt(values.lines, 10);
  if (!values.all && (!Number.isFinite(n) || n < 0)) {
    process.stderr.write("vantio tail: --lines must be a non-negative integer\n");
    process.exit(1);
  }

  const dir = runsDir();
  const found = resolveRunPath(dir, values.run, "tail");
  let logPath = null;
  let log = null;
  if (!found.path && !values.follow) {
    // A run named with --run that does not exist is exit 1. No run at all
    // is an empty result, exit 0 (VAN-588). --follow still waits, as before.
    if (values.run) failNoRun("tail", [values.run]);
    process.stdout.write("No run log matched the local run directory.\nNext: vantio run node agent.js\n");
    return;
  }
  if (found.path) {
    logPath = found.path;
    log = loadRunLog(logPath, "tail");
    if (!values.run) {
      process.stderr.write(`[ ∅ VANTIO ] Tailing most recent run: ${log.trace_id || "local run"}\n`);
    }
    printTailCalls(log, n, values.json, values.all);
  }

  if (!values.follow) return;

  let lastCount = log ? readCallsFromLog(log).length : 0;
  const traceFilter = values.run && log ? log.trace_id : null;
  const stopLive = watchLiveJournal((event) => {
    if (!event || event.error) {
      const detail = event && event.error && event.error.message ? event.error.message.split("\n")[0] : "failed";
      process.stderr.write(`vantio tail: could not read a live record: ${detail}\n`);
      return;
    }
    if (isJournalGap(event)) {
      process.stderr.write(`vantio tail: ${journalGapText(event)}\n`);
      return;
    }
    if (event.flag !== "new_destination") return;
    if (traceFilter && event.trace_id !== traceFilter) return;
    process.stdout.write(formatLiveAlert(event));
  });
  // Printed after watchLiveJournal has taken the journal's starting offset,
  // so a reader of stderr knows later lines will be followed.
  process.stderr.write("[ ∅ VANTIO ] Following live records (Ctrl+C to stop)…\n");

  const refresh = () => {
    if (!logPath) return;
    const next = tryLoadRunLog(logPath);
    if (!next) return;
    const calls = readCallsFromLog(next);
    if (calls.length > lastCount) {
      const fresh = calls.slice(lastCount);
      for (const c of fresh) process.stdout.write(formatCallLine(c, next.trace_id) + "\n");
      lastCount = calls.length;
    }
    log = next;
  };

  try {
    const watcher = logPath ? watch(logPath, { persistent: true }, () => refresh()) : null;
    await new Promise((resolve) => {
      const stop = () => {
        stopLive();
        try { if (watcher) watcher.close(); } catch { /* already closed */ }
        resolve();
      };
      process.on("SIGINT", stop);
      process.on("SIGTERM", stop);
    });
  } catch (err) {
    stopLive();
    process.stderr.write(`vantio tail: cannot follow: ${err.message}\n`);
    process.exit(1);
  }
}

function hostRollup(log) {
  const by = log.summary?.by_host && typeof log.summary.by_host === "object"
    ? log.summary.by_host
    : null;
  if (by) {
    const out = {};
    for (const [host, info] of Object.entries(by)) {
      out[host] = {
        calls: Number(info?.calls) || 0,
        bytes: Number(info?.bytes) || 0,
      };
    }
    return out;
  }
  const out = {};
  // No by_host (a Python run log): count from the calls. A call with no known
  // host is left out, as in the run summary (VAN-394). A log from before
  // option A is read as main read it: such a call is a host named `unknown`.
  // A call with no size makes its host's bytes unknown (null), not 0 (VAN-589).
  for (const call of logCountedCalls(log)) {
    const h = call.hostname || "unknown";
    out[h] = out[h] || { calls: 0, bytes: 0 };
    out[h].calls += 1;
    const known = typeof call.bytes === "number" && Number.isFinite(call.bytes);
    out[h].bytes = out[h].bytes == null || !known ? null : out[h].bytes + call.bytes;
  }
  return out;
}

function bytesDelta(a, b) {
  return a == null || b == null ? null : b - a;
}

function bytesText(n) {
  return n == null ? "unknown" : n.toLocaleString();
}

function runTotals(log) {
  const calls = logCountedCalls(log);
  return {
    trace_id: log.trace_id || null,
    started_at: log.started_at || null,
    generated_at: log.generated_at || null,
    total_calls: log.summary?.total_calls ?? calls.length,
    total_bytes: knownTotalBytes(log, calls),
    hosts: hostRollup(log),
    run_state: runStateName(log),
  };
}

async function diffCommand(args) {
  const { values, positionals } = parseArgsSafe("diff", {
    args,
    options: {
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: true,
  });

  if (values.help) { process.stdout.write(DIFF_HELP); return; }

  if (positionals.length < 2) {
    process.stderr.write("vantio diff: need two run IDs — vantio diff <run-a> <run-b>\n\n");
    process.stdout.write(DIFF_HELP);
    process.exit(1);
  }

  const dir = runsDir();
  const foundA = findRunByPrefix(dir, positionals[0], "diff");
  const foundB = findRunByPrefix(dir, positionals[1], "diff");
  if (!foundA.path || !foundB.path) {
    const missing = [foundA.path ? null : positionals[0], foundB.path ? null : positionals[1]].filter(Boolean);
    failNoRun("diff", missing);
  }
  const a = runTotals(loadRunLog(foundA.path, "diff"));
  const b = runTotals(loadRunLog(foundB.path, "diff"));

  const hostsA = new Set(Object.keys(a.hosts));
  const hostsB = new Set(Object.keys(b.hosts));
  const added = [...hostsB].filter((h) => !hostsA.has(h)).sort();
  const removed = [...hostsA].filter((h) => !hostsB.has(h)).sort();
  const shared = [...hostsA].filter((h) => hostsB.has(h)).sort();
  const changed = shared
    .map((h) => ({
      host: h,
      calls_a: a.hosts[h].calls,
      calls_b: b.hosts[h].calls,
      bytes_a: a.hosts[h].bytes,
      bytes_b: b.hosts[h].bytes,
      delta_calls: b.hosts[h].calls - a.hosts[h].calls,
      delta_bytes: bytesDelta(a.hosts[h].bytes, b.hosts[h].bytes),
    }))
    // An unknown size is not a byte change (VAN-589).
    .filter((row) => row.delta_calls !== 0 || (row.delta_bytes != null && row.delta_bytes !== 0));

  const result = {
    a: { trace_id: a.trace_id, total_calls: a.total_calls, total_bytes: a.total_bytes, started_at: a.started_at, run_state: a.run_state },
    b: { trace_id: b.trace_id, total_calls: b.total_calls, total_bytes: b.total_bytes, started_at: b.started_at, run_state: b.run_state },
    delta_calls: b.total_calls - a.total_calls,
    delta_bytes: bytesDelta(a.total_bytes, b.total_bytes),
    hosts_added: added,
    hosts_removed: removed,
    hosts_changed: changed,
  };

  if (values.json) {
    process.stdout.write(JSON.stringify(withSchema(Object.assign({ command: "diff" }, result)), null, 2) + "\n");
    return;
  }

  process.stdout.write("\nRun diff (Optics · observe only)\n\n");
  process.stdout.write(`  A  ${a.trace_id || "—"}  ·  ${a.total_calls} call(s)  ·  ${bytesText(a.total_bytes)} bytes\n`);
  process.stdout.write(`  B  ${b.trace_id || "—"}  ·  ${b.total_calls} call(s)  ·  ${bytesText(b.total_bytes)} bytes\n`);
  for (const [label, side] of [["A", a], ["B", b]]) {
    if (side.run_state !== "finished") {
      process.stdout.write(`  Note: run ${label} is ${side.run_state === "running" ? "still running" : "unfinished (no recent update)"}. Its totals are the last update.\n`);
    }
  }
  const bytesDeltaText = result.delta_bytes == null
    ? "unknown (a run has no byte count)"
    : `${result.delta_bytes >= 0 ? "+" : ""}${result.delta_bytes.toLocaleString()}`;
  process.stdout.write(`  Δ  calls ${result.delta_calls >= 0 ? "+" : ""}${result.delta_calls}  ·  bytes ${bytesDeltaText}\n\n`);

  if (added.length) {
    process.stdout.write(`Hosts only in B (${added.length}):\n`);
    for (const h of added) process.stdout.write(`  + ${h}  (${b.hosts[h].calls} call(s))\n`);
    process.stdout.write("\n");
  }
  if (removed.length) {
    process.stdout.write(`Hosts only in A (${removed.length}):\n`);
    for (const h of removed) process.stdout.write(`  - ${h}  (${a.hosts[h].calls} call(s))\n`);
    process.stdout.write("\n");
  }
  if (changed.length) {
    process.stdout.write(`Hosts changed (${changed.length}):\n`);
    for (const row of changed) {
      process.stdout.write(
        `  ~ ${row.host}  calls ${row.calls_a}→${row.calls_b} (${row.delta_calls >= 0 ? "+" : ""}${row.delta_calls})` +
        `  bytes ${bytesText(row.bytes_a)}→${bytesText(row.bytes_b)}\n`
      );
    }
    process.stdout.write("\n");
  }
  if (!added.length && !removed.length && !changed.length) {
    process.stdout.write("No host-level differences between these two runs.\n\n");
  }
  process.stdout.write("Next: vantio prove --run=<trace-id>\n");
}

const DEMO_DURATION_MS = 0;

function demoCommand(args) {
  const { values } = parseArgsSafe("demo", {
    args,
    options: {
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) { process.stdout.write(DEMO_HELP); return; }

  const traceId = `0x${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const stamp = new Date().toISOString();
  const call = {
    hostname: "optics-demo.invalid",
    provider: "openai",
    method: "POST",
    path: "/v1/chat/completions",
    status: 200,
    bytes: 0,
    ts: stamp,
    action: "OBSERVED",
    mediation: null,
  };
  // Run record schema v3 (VAN-593): the demo writes every required field.
  const log = {
    vantio_run_log: "1",
    schema_version: RUN_RECORD_SCHEMA_VERSION,
    plane: "optics",
    data_note: "Metadata only. Prompts and completions are never stored.",
    trace_id: traceId,
    // VAN-600: a demo record says it is one. No hook ran: the call is a stub.
    origin: "demo",
    scope: { runtimes: [], hooks: [], proc_sampling: false },
    truncated: false,
    program: "vantio-demo",
    system_hostname: hostname(),
    started_at: stamp,
    generated_at: stamp,
    duration_ms: DEMO_DURATION_MS,
    cli_version: getVersion(),
    calls: [call],
    summary: {
      total_calls: 1,
      total_bytes: 0,
      calls_without_host: 0,
      hosts: [call.hostname],
    },
    residual: {
      note: "Demo record from an in-process stub. No network call was made.",
    },
  };
  const dir = runsDir();
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const safeid = traceId.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 80);
  writeFileSync(join(dir, `${safeid}.json`), JSON.stringify(log, null, 2) + "\n", { mode: 0o600 });

  const view = displayCall(call);
  if (values.json) {
    process.stdout.write(JSON.stringify(withSchema({
      command: "demo",
      network: "none",
      trace_id: traceId,
      method: "POST",
      path: "/v1/chat/completions",
      http_status: 200,
      duration_ms: DEMO_DURATION_MS,
      optics_status: view.opticsStatus,
      application_status: view.applicationStatus,
      content: null,
    }), null, 2) + "\n");
    return;
  }
  process.stdout.write(
    "Vantio Optics | Free Observability for AI Agents\n" +
    "Free, local-first observability for supported AI-agent traffic. Prompts and completions are never stored.\n\n" +
    "Demo — in-process stub. No network.\n\n" +
    "  method: POST /v1/chat/completions\n" +
    "  http_status: 200\n" +
    `  Optics status: ${view.opticsLabel}\n` +
    `  Application outcome: ${view.applicationLabel}\n` +
    `  duration_ms: ${DEMO_DURATION_MS}\n` +
    `  trace_id: ${traceId}\n\n` +
    `Next: vantio prove --run=${traceId}\n`
  );
}

function directoryBytes(root) {
  let total = 0;
  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") return { bytes: 0, missing: true };
    return { bytes: 0, unreadable: true };
  }
  for (const ent of entries) {
    if (ent.isSymbolicLink()) continue;
    const path = join(root, ent.name);
    if (ent.isDirectory()) {
      const sub = directoryBytes(path);
      if (sub.unreadable) return { bytes: total, unreadable: true };
      total += sub.bytes;
    } else if (ent.isFile()) {
      try { total += statSync(path).size; }
      catch { return { bytes: total, unreadable: true }; }
    }
  }
  return { bytes: total, missing: false };
}

function sdkRows() {
  let req = null;
  try { req = createRequire(join(process.cwd(), "package.json")); } catch { req = null; }
  return PROVIDER_SDKS.map((sdk) => {
    let importable = false;
    if (req) {
      try { req.resolve(sdk.spec); importable = true; }
      catch { importable = false; }
    }
    // optics_status keeps its token for --json readers. `installed` says what
    // it means: the package does not resolve from this folder (VAN-589).
    return {
      name: sdk.name,
      spec: sdk.spec,
      installed: importable,
      optics_status: importable ? "SUCCESS" : "UNSUPPORTED",
    };
  });
}

function firstRunScan(dir) {
  let files = [];
  try { files = readdirSync(dir).filter((f) => f.endsWith(".json")); }
  catch (err) {
    if (err && err.code === "ENOENT") {
      return { first_run_since_install: true, first_run_at: null, corrupt: false, runs: 0, real_runs: 0 };
    }
    return { first_run_since_install: true, first_run_at: null, corrupt: true, runs: 0, real_runs: 0 };
  }
  let earliest = null;
  let valid = 0;
  let real = 0;
  let corrupt = false;
  for (const file of files) {
    const loaded = readJsonFile(join(dir, file));
    if (loaded.unreadable || loaded.corrupt) { corrupt = true; continue; }
    const log = loaded.json;
    if (!isReadable(classifyRunRecord(log))) continue;
    valid += 1;
    if (!isDemoRecord(log)) real += 1;
    const stamp = log.started_at || log.generated_at || null;
    if (stamp && (!earliest || String(stamp) < earliest)) earliest = String(stamp);
  }
  return {
    first_run_since_install: valid === 0,
    first_run_at: earliest,
    corrupt,
    runs: valid,
    real_runs: real,
  };
}

// A record written by `vantio demo`: its program and its one stub host.
function isDemoRecord(log) {
  if (log.program !== "vantio-demo" || !Array.isArray(log.calls) || log.calls.length === 0) return false;
  return log.calls.every((call) => call && call.hostname === "optics-demo.invalid");
}

function lookupRegistryVersion() {
  const res = spawnSync("npm", ["view", "@vantio/cli", "version"], {
    encoding: "utf8",
    timeout: 8000,
    env: Object.assign({}, process.env, { npm_config_update_notifier: "false" }),
  });
  const version = res && res.stdout ? String(res.stdout).trim() : "";
  if (!res || res.status !== 0 || !version || /[\r\n]/.test(version)) {
    return { checked: true, version: null, optics_status: "UNAVAILABLE" };
  }
  return { checked: true, version, optics_status: "SUCCESS" };
}

function statusCommand(args) {
  const { values } = parseArgsSafe("status", {
    args,
    options: {
      "check-registry": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
    allowPositionals: false,
  });
  if (values.help) { process.stdout.write(STATUS_HELP); return; }

  const version = getVersion();
  const dataDir = primaryHome();
  const size = directoryBytes(dataDir);
  const runs = firstRunScan(runsDir());
  const registry = values["check-registry"]
    ? lookupRegistryVersion()
    : { checked: false, version: null, optics_status: "NOT_OBSERVED" };
  const dataStatus = size.unreadable ? "OPTICS_ERROR" : (size.missing ? "NOT_OBSERVED" : "SUCCESS");
  const report = withSchema({
    command: "status",
    vocabulary: VOCABULARY,
    install: {
      version,
      optics_status: version && version !== "unknown" ? "SUCCESS" : "OPTICS_ERROR",
    },
    registry,
    telemetry: { posture: telemetryPosture(process.env), optics_status: "SUCCESS" },
    data: { bytes: size.bytes || 0, optics_status: dataStatus },
    first_run_since_install: runs.first_run_since_install,
    first_run_at: runs.first_run_at,
    runs: {
      count: runs.runs,
      real_count: runs.real_runs,
      optics_status: runs.corrupt ? "OPTICS_ERROR" : (runs.first_run_since_install ? "NOT_OBSERVED" : "SUCCESS"),
    },
    sdks: sdkRows(),
  });

  if (values.json) {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
    return;
  }

  const registryLine = registry.checked
    ? (registry.version || humanStatus("UNAVAILABLE"))
    : "not checked";
  const sdkLines = report.sdks.map((sdk) => `  ${sdk.name}  ${sdk.installed ? humanStatus(sdk.optics_status) : "not installed here"}`).join("\n");
  // The demo is the first step only until a real run exists (VAN-589).
  const nextLine = runs.real_runs > 0 ? "Next: vantio prove --list\n" : "Next: vantio demo\n";
  process.stdout.write(
    "Vantio Optics | Free Observability for AI Agents\n" +
    "Free, local-first observability for supported AI-agent traffic. Prompts and completions are never stored.\n\n" +
    `Install version:             ${version}\n` +
    `Registry latest:             ${registryLine}\n` +
    `Telemetry:                   ${report.telemetry.posture}\n` +
    `Local data:                  ${report.data.bytes} bytes\n` +
    `First run since install:     ${report.first_run_since_install ? "yes" : "no"}\n` +
    `First run at:                ${report.first_run_at || "none"}\n` +
    `Run logs:                    ${humanStatus(report.runs.optics_status)}\n` +
    "Provider SDKs:\n" +
    `${sdkLines}\n\n` +
    nextLine
  );
}

// ── dispatch ────────────────────────────────────────────────────────────────────────────

const [command, ...rest] = process.argv.slice(2);

// VAN-588: a reader that closes early (`vantio export --jsonl=- | head`)
// ends the command quietly, with no stack trace.
process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
  throw err;
});

if (!command || command === "--help" || command === "-h" || command === "help") {
  process.stdout.write(USAGE);
  process.exit(0);
}
if (command === "--version" || command === "-v") {
  process.stdout.write(`${getVersion()}\n`);
  process.exit(0);
}

switch (command) {
  case "run":
    runCommand(rest);
    break;
  case "demo":
    demoCommand(rest);
    break;
  case "status":
    await statusCommand(rest);
    break;
  case "logout":
    logoutCommand(rest);
    break;
  case "discover":
    await discoverCommand(rest);
    break;
  case "prove":
    await proveCommand(rest);
    break;
  case "search":
    await searchCommand(rest);
    break;
  case "tail":
    await tailCommand(rest);
    break;
  case "diff":
    await diffCommand(rest);
    break;
  case "coverage":
    coverageCommand(rest);
    break;
  case "destinations":
    destinationsCommand(rest);
    break;
  case "export":
    await exportCommand(rest);
    break;
  case "policy":
    process.exitCode = policyCommand(rest, { runsDir: runsDir(), runsDirLabel: runsDirLabel(), home: primaryHome() });
    break;
  default: {
    const guess = closestName(command, COMMANDS);
    const hint = guess ? ` Did you mean '${guess}'?` : "";
    process.stderr.write(`vantio: unknown command '${command}'.${hint}\n\n${USAGE}`);
    process.exit(1);
  }
}
