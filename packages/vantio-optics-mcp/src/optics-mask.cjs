"use strict";

// Masks secrets in recorded metadata before it is written (VAN-592).
// The same rules live in packages/vantio-agent-sdk-py/vantio/_mask.py. Both
// test suites read one shared case list (test/fixtures/mask-cases.json and
// its copy in the Python tests), so the two runtimes cannot drift.
//
// A path is split on "/". Each segment that looks like a secret is replaced
// as a whole:
//   {secret}  known key prefixes (sk-, sk-ant-, sk_live_ and the like,
//             ghp_ and other gh?_, github_pat_, xox?-, AKIA, ASIA, AIza,
//             npm_, glpat-, hf_) and JSON Web Tokens
//   {email}   an email address, plain or percent-encoded
//   {id}      a long random ID: 24+ hex characters, or a 24+ character
//             base64 / base64url run that mixes character classes the way
//             random text does (see randomRun)
// Short IDs, UUIDs (8-4-4-4-12), model names and normal words stay readable.
// VANTIO_UNMASK=1 turns masking off for local debugging and prints one
// warning on stderr.

const KEY_RE = new RegExp(
  "(?<![A-Za-z0-9])(?:" + [
    "sk-ant-[A-Za-z0-9_-]{16,}",
    "sk-[A-Za-z0-9_-]{16,}",
    "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}",
    "gh[pousr]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "xox[abposr]-[A-Za-z0-9-]{10,}",
    "(?:AKIA|ASIA)[0-9A-Z]{16}",
    "AIza[0-9A-Za-z_-]{30,}",
    "npm_[A-Za-z0-9]{20,}",
    "glpat-[A-Za-z0-9_-]{16,}",
    "hf_[A-Za-z0-9]{20,}",
    "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*",
  ].join("|") + ")",
);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HEX_RE = /(?<![0-9A-Za-z])[0-9a-fA-F]{24,}(?![0-9A-Za-z])/;
const RUN_RE = /[A-Za-z0-9_+=-]{24,}/g;
const TOKEN_RE = /[A-Za-z0-9._%+=~@-]+/g;

let warned = false;

function unmasked() {
  if (process.env.VANTIO_UNMASK !== "1") return false;
  if (!warned && process.env.VANTIO_UNMASK_WARNED !== "1") {
    warned = true;
    process.env.VANTIO_UNMASK_WARNED = "1";
    try {
      process.stderr.write("[ ∅ VANTIO ] VANTIO_UNMASK=1: recorded paths, hosts, errors and MCP names are not masked. Use this for local debugging only.\n");
    } catch { /* a warning must never affect the program */ }
  }
  return true;
}

function charClass(ch) {
  if (ch >= "a" && ch <= "z") return 0;
  if (ch >= "A" && ch <= "Z") return 1;
  return 2;
}

// A run of 24+ base64url characters is random when its longest piece between
// "-" or "_" has 12+ characters and either letters and digits switch 4+
// times, or the character class (lower, upper, digit) changes on 40% or more
// of neighbouring characters. Model names (claude-3-5-sonnet-20241022,
// Meta-Llama-3-70B-Instruct-Turbo) and camelCase words stay readable. This is
// a heuristic: a short random run can still pass.
function randomRun(segment) {
  for (const run of segment.match(RUN_RE) || []) {
    if (Math.max(...run.split(/[-_]/).map((piece) => piece.length)) < 12) continue;
    const alnum = run.replace(/[^A-Za-z0-9]/g, "");
    let changes = 0;
    let letterDigit = 0;
    for (let i = 1; i < alnum.length; i += 1) {
      const a = charClass(alnum[i - 1]);
      const b = charClass(alnum[i]);
      if (a !== b) changes += 1;
      if ((a === 2) !== (b === 2)) letterDigit += 1;
    }
    if (letterDigit >= 4 || changes / (alnum.length - 1) >= 0.4) return true;
  }
  return false;
}

function decoded(segment) {
  if (!segment.includes("%")) return segment;
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

// One path segment or one word of text. Returns the placeholder or the input.
function maskSegment(segment) {
  if (typeof segment !== "string" || segment.length < 8) return segment;
  const plain = decoded(segment);
  if (KEY_RE.test(plain)) return "{secret}";
  if (EMAIL_RE.test(plain)) return "{email}";
  if (UUID_RE.test(plain)) return segment;
  if (HEX_RE.test(plain) || randomRun(plain)) return "{id}";
  return segment;
}

function maskSegmentsOf(path) {
  return path.split("/").map(maskSegment).join("/");
}

// A recorded URL path. The query string and fragment are dropped as before.
function maskPath(path) {
  if (typeof path !== "string" || !path) return path;
  const bare = path.split("#")[0].split("?")[0];
  if (unmasked()) return bare;
  return maskSegmentsOf(bare);
}

// Free text such as an error code or an MCP server or tool name: each word is
// checked like a path segment.
function maskText(text) {
  if (typeof text !== "string" || !text) return text;
  if (unmasked()) return text;
  return text.replace(TOKEN_RE, maskSegment);
}

// A host name never keeps user:password@. The rest of the host is kept.
function maskHost(host) {
  if (typeof host !== "string" || !host) return host;
  const at = host.lastIndexOf("@");
  if (at === -1) return host;
  if (unmasked()) return host;
  return host.slice(at + 1);
}

// A path read back from a stored record. A path that cannot be handled
// safely (not a string, not starting with "/", over 512 characters, or with a
// space, control or non-ASCII character) is omitted: null, never passed on.
const STORED_PATH_RE = /^\/[\x21-\x7e]*$/;
const MAX_STORED_PATH = 512;

function maskStoredPath(path) {
  if (typeof path !== "string") return null;
  const bare = path.split("#")[0].split("?")[0];
  if (bare.length > MAX_STORED_PATH || !STORED_PATH_RE.test(bare)) return null;
  return maskPath(bare);
}

function maskCall(call) {
  if (!call || typeof call !== "object") return call;
  const out = { ...call };
  if (typeof out.hostname === "string") out.hostname = maskHost(out.hostname);
  if (out.path != null) out.path = maskStoredPath(out.path);
  if (typeof out.error === "string") out.error = maskText(out.error);
  if (typeof out.error_class === "string") out.error_class = maskText(out.error_class);
  return out;
}

// A run record read from disk. Records written before VAN-592 were not
// masked, so every reader applies the same rules again. Anything that is not
// a run record is returned as it is.
function maskRunLog(log) {
  if (!log || typeof log !== "object" || log.vantio_run_log !== "1") return log;
  const out = { ...log };
  if (Array.isArray(out.calls)) out.calls = out.calls.map(maskCall);
  if (out.summary && typeof out.summary === "object") {
    const summary = { ...out.summary };
    if (Array.isArray(summary.hosts)) summary.hosts = summary.hosts.map((h) => (typeof h === "string" ? maskHost(h) : h));
    if (summary.by_host && typeof summary.by_host === "object") {
      const byHost = {};
      for (const [host, value] of Object.entries(summary.by_host)) byHost[maskHost(host)] = value;
      summary.by_host = byHost;
    }
    out.summary = summary;
  }
  return out;
}

// One live.jsonl event read from disk.
function maskLiveEvent(event) {
  if (!event || typeof event !== "object") return event;
  const out = { ...event };
  if (out.path != null) out.path = maskStoredPath(out.path);
  if (typeof out.destination === "string") out.destination = maskHost(out.destination);
  return out;
}

// One MCP observation record, written or read. An HTTP record's `path`
// (VAN-642) passes the stored-path rule: query and fragment dropped, each
// secret-looking segment replaced, and a path that cannot be handled safely
// left out of the record.
function maskMcpRecord(record) {
  if (!record || typeof record !== "object") return record;
  const out = { ...record };
  if (typeof out.server_id === "string") out.server_id = maskText(out.server_id);
  if (typeof out.tool_name === "string") out.tool_name = maskText(out.tool_name);
  if (Object.prototype.hasOwnProperty.call(out, "path")) {
    const path = maskStoredPath(out.path);
    if (path) out.path = path;
    else delete out.path;
  }
  return out;
}

module.exports = { maskPath, maskText, maskHost, maskSegment, maskStoredPath, maskRunLog, maskLiveEvent, maskMcpRecord };
