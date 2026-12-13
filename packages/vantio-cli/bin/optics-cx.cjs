"use strict";

// Free Optics display vocabulary. Paid control-plane copy does not live here.
// JSON values are the stable tokens. Human labels are separate.

const SCHEMA_STATUS = "unstable-pre-1.0";

// VAN-588: one version for every `--json` document the CLI prints. A change to
// a key name or meaning in that output bumps it. Run files on disk are not
// covered by this identifier.
const CLI_SCHEMA = "vantio.optics.cli.v1";

const VOCABULARY = Object.freeze([
  "OBSERVED",
  "NOT_OBSERVED",
  "UNSUPPORTED",
  "UNAVAILABLE",
  "APPLICATION_ERROR",
  "OPTICS_ERROR",
  "PARTIAL",
  "SUCCESS",
]);

const HUMAN = Object.freeze({
  OBSERVED: "Observed",
  NOT_OBSERVED: "Not observed",
  UNSUPPORTED: "Unsupported",
  UNAVAILABLE: "Unavailable",
  APPLICATION_ERROR: "Application error",
  OPTICS_ERROR: "Optics error",
  PARTIAL: "Partial",
  SUCCESS: "Successful",
});

const PROVIDER_SDKS = Object.freeze([
  { name: "openai", spec: "openai" },
  { name: "@anthropic-ai/sdk", spec: "@anthropic-ai/sdk" },
  { name: "@google/genai", spec: "@google/genai" },
  { name: "@google/generative-ai", spec: "@google/generative-ai" },
  { name: "cohere-ai", spec: "cohere-ai" },
  { name: "groq-sdk", spec: "groq-sdk" },
  { name: "@mistralai/mistralai", spec: "@mistralai/mistralai" },
]);

function humanStatus(token) {
  return HUMAN[token] || String(token || "Unavailable");
}

// Human label for the Optics status of a call or a run. The token stays
// SUCCESS in records and JSON. The word "Successful" is shown only next to a
// successful application outcome, so an HTTP 4xx or 5xx, a failed call, or a
// call with no status never reads as successful. Optics observed it (VAN-641).
function opticsLabelFor(opticsStatus, applicationStatus) {
  if (opticsStatus === "SUCCESS" && applicationStatus !== "SUCCESS") return humanStatus("OBSERVED");
  return humanStatus(opticsStatus);
}

function normalizeHttpStatus(status) {
  if (status == null || status === "") return null;
  const n = typeof status === "number" ? status : Number(String(status).trim());
  if (!Number.isInteger(n)) return null;
  return n;
}

// Derive the application outcome from the raw HTTP status only.
// The stored `ok` boolean is ignored. Python 3.0.x can store ok=true on 4xx/5xx.
function applicationStatusFromHttp(status) {
  const n = normalizeHttpStatus(status);
  if (n == null) return "UNAVAILABLE";
  if (n >= 200 && n < 400) return "SUCCESS";
  if (n >= 400 && n <= 599) return "APPLICATION_ERROR";
  return "UNAVAILABLE";
}

// A recorded call with no known host never gets the success word. It gets the
// token the run summary uses for a run with nothing counted (VAN-394).
function opticsStatusForRecordedCall(call) {
  if (call && typeof call === "object" && !call.hostname) return "NOT_OBSERVED";
  return "SUCCESS";
}

function rawHttpStatus(call) {
  if (!call || typeof call !== "object") return null;
  if (call.status != null && call.status !== "") return call.status;
  if (call.httpStatus != null && call.httpStatus !== "") return call.httpStatus;
  return null;
}

function displayCall(call) {
  const src = call && typeof call === "object" ? call : {};
  const raw = rawHttpStatus(src);
  const httpStatus = normalizeHttpStatus(raw);
  const opticsStatus = opticsStatusForRecordedCall(src);
  const applicationStatus = applicationStatusFromHttp(raw);
  return {
    hostname: src.hostname || null,
    provider: src.provider || null,
    method: src.method || null,
    path: src.path || null,
    bytes: src.bytes ?? null,
    ts: src.ts || null,
    httpStatus,
    opticsStatus,
    applicationStatus,
    opticsLabel: opticsLabelFor(opticsStatus, applicationStatus),
    applicationLabel: humanStatus(applicationStatus),
  };
}

// Owner decision, option A (VAN-394). The one rule for what counts: a call
// with no known host stays in `calls`, but it is left out of the call count,
// the byte totals, the host lists and the run status. Every writer and reader
// of a run summary in this package uses this function.
function countedCalls(calls) {
  return (Array.isArray(calls) ? calls : []).filter((call) => call && call.hostname);
}

// A log written before option A has no `calls_without_host` in its summary.
// Every reader reads such a log as main read it: every call counts, and no
// no-host count or line is shown (VAN-394).
function hasNoHostField(log) {
  const summary = log && log.summary;
  return !!summary && typeof summary.calls_without_host === "number";
}

// The calls of one run log that count. For a log from before option A that is
// every call.
function logCountedCalls(log) {
  const calls = Array.isArray(log && log.calls) ? log.calls : [];
  return hasNoHostField(log) ? countedCalls(calls) : calls;
}

function rollupCalls(calls) {
  const list = Array.isArray(calls) ? calls : [];
  if (list.length === 0) {
    return { opticsStatus: "NOT_OBSERVED", applicationStatus: "NOT_OBSERVED" };
  }
  const apps = new Set(list.map((call) => applicationStatusFromHttp(call && call.status)));
  return {
    opticsStatus: "SUCCESS",
    applicationStatus: apps.size === 1 ? [...apps][0] : "PARTIAL",
  };
}

function telemetryPosture(env) {
  const source = env || {};
  if (source.VANTIO_TELEMETRY_DISABLED === "1" || source.DO_NOT_TRACK === "1") return "disabled";
  if (source.VANTIO_TELEMETRY === "1") return "opt-in";
  return "off";
}

// Every `--json` document starts with `schema`, then `schema_status`. A body
// must not bring its own `schema`; the CLI schema always wins.
function withSchema(body) {
  return Object.assign({ schema: CLI_SCHEMA, schema_status: SCHEMA_STATUS }, body, { schema: CLI_SCHEMA });
}

// VAN-588: one call in `--json` output. `host` is the destination host of the
// call. Every key is snake_case.
function publicCallView(call) {
  const view = displayCall(call);
  return {
    host: view.hostname,
    provider: view.provider,
    method: view.method,
    path: view.path,
    bytes: view.bytes,
    ts: view.ts,
    http_status: view.httpStatus,
    optics_status: view.opticsStatus,
    application_status: view.applicationStatus,
  };
}

// VAN-588: ANSI colour only when NO_COLOR is unset or empty, stdout is a
// terminal, and the stream the colour is written to is a terminal too.
function useColor(stream, env, stdout) {
  const source = env || {};
  if (typeof source.NO_COLOR === "string" && source.NO_COLOR !== "") return false;
  if (!stdout || stdout.isTTY !== true) return false;
  return Boolean(stream) && stream.isTTY === true;
}

// VAN-588: edit distance (optimal string alignment: insert, delete, replace,
// swap two neighbours) for "did you mean" hints.
function editDistance(a, b) {
  const s = String(a);
  const t = String(b);
  const d = [];
  for (let i = 0; i <= s.length; i++) d.push([i]);
  for (let j = 1; j <= t.length; j++) d[0][j] = j;
  for (let i = 1; i <= s.length; i++) {
    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[s.length][t.length];
}

// The closest candidate, or null when none is close. A name of 3 characters
// or fewer allows 1 edit, a longer one allows 2. Leading dashes are ignored.
function closestName(input, candidates) {
  const strip = (value) => String(value).replace(/^-+/, "").toLowerCase();
  const word = strip(input);
  if (!word) return null;
  const limit = word.length <= 3 ? 1 : 2;
  let best = null;
  let bestDistance = Infinity;
  for (const candidate of candidates) {
    const distance = editDistance(word, strip(candidate));
    if (distance < bestDistance) { best = candidate; bestDistance = distance; }
  }
  return best !== null && bestDistance > 0 && bestDistance <= limit ? best : null;
}

// One line for a parseArgs error. An unknown option gets a "did you mean"
// from the command's own options, and a pointer to the command's help.
function parseArgsErrorLine(command, err, options) {
  const detail = err && err.message ? String(err.message).split("\n")[0] : "invalid arguments";
  if (!err || err.code !== "ERR_PARSE_ARGS_UNKNOWN_OPTION") return detail;
  const match = /Unknown option '([^']+)'/.exec(detail);
  const given = match ? match[1] : "";
  const names = [];
  for (const [name, spec] of Object.entries(options || {})) {
    names.push(`--${name}`);
    if (spec && typeof spec.short === "string") names.push(`-${spec.short}`);
  }
  // A one-letter short flag gets no guess: any other letter is one edit away.
  const suggestion = given.startsWith("--") ? closestName(given, names.filter((n) => n.startsWith("--"))) : null;
  const hint = suggestion ? ` Did you mean '${suggestion}'?` : "";
  return `${detail}.${hint} See 'vantio ${command} --help'.`;
}

module.exports = {
  CLI_SCHEMA,
  SCHEMA_STATUS,
  VOCABULARY,
  HUMAN,
  PROVIDER_SDKS,
  humanStatus,
  opticsLabelFor,
  normalizeHttpStatus,
  applicationStatusFromHttp,
  opticsStatusForRecordedCall,
  displayCall,
  countedCalls,
  hasNoHostField,
  logCountedCalls,
  rollupCalls,
  telemetryPosture,
  withSchema,
  useColor,
  editDistance,
  closestName,
  parseArgsErrorLine,
  publicCallView,
};
