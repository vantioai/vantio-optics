"use strict";
// Roadmap preview (VAN-644): Contract B, vantio.optics.observation_digest.v1.
//
// An UNSIGNED digest of what one Optics run record observed. The digest is
// the SHA-256 of the canonical JSON of `document`. The `digest` block sits
// outside `document` and is not hashed. completeness is always "partial" and
// the gaps[] list is inside `document`, so both are in the hashed bytes.
//
// Canonical JSON is the form docs/PROTOCOL-0.1.md defines in
// vantio-enterprise-private ("UTF-8, object keys sorted, no insignificant
// whitespace, and lists kept in their signed order"), implemented there as
// vantio_enterprise_protocol/canonical.py: json.dumps(sort_keys=True,
// separators=(",", ":"), ensure_ascii=False, allow_nan=False) over strings,
// whole numbers, booleans, null, lists and string-keyed objects. A float is
// refused there and here. This file adds no third form.
//
// Nothing here signs, opens a socket, or turns an observation into a rule.
// live_enforcement stays NOT_PROVEN.

const { createHash } = require("node:crypto");

const DIGEST_SCHEMA = "vantio.optics.observation_digest.v1";
const CANONICAL_FORM = "PROTOCOL-0.1 canonical JSON: UTF-8, object keys sorted, no insignificant whitespace, lists kept in order";

// What Optics does not see (Blocking Finding #1). Contract A and Contract B
// both carry every one of these ids in gaps[].
const OBSERVATION_GAPS = Object.freeze([
  Object.freeze({ id: "socket_sampling_20ms_short_connections", detail: "vantio run samples /proc sockets every 20 ms. A connection that opens and closes between two samples is not seen." }),
  Object.freeze({ id: "single_writer_pid", detail: "One process writes each run record. Calls from a process with no Optics hook appear only through socket sampling, if at all." }),
  Object.freeze({ id: "no_file_open_sensor", detail: "There is no file-open sensor. File opens are not observed." }),
  Object.freeze({ id: "no_dns_observation", detail: "DNS lookups are not observed." }),
  Object.freeze({ id: "no_browser_observation", detail: "Browser traffic is not observed." }),
]);
const REQUIRED_GAP_IDS = Object.freeze(OBSERVATION_GAPS.map((g) => g.id));

const DIGEST_GAPS = Object.freeze([
  ...OBSERVATION_GAPS,
  Object.freeze({ id: "unsigned_local_file", detail: "The digest is computed over a local run file. It is not signed and it does not show which program wrote the file." }),
]);

class CanonicalError extends Error {
  constructor(where, what) {
    super(`${where}: ${what}`);
    this.code = "CANONICAL_REFUSED";
  }
}

// A string with a lone UTF-16 surrogate has no UTF-8 form; Python's encoder
// refuses it, so this does too.
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

function checkString(value, where) {
  if (LONE_SURROGATE_RE.test(value)) throw new CanonicalError(where, "string has a lone surrogate");
}

// Code point order, as Python's sort_keys. Without lone surrogates, UTF-8
// byte order is code point order.
function compareKeys(a, b) {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

function encode(value, where) {
  if (value === null) return "null";
  if (value === true) return "true";
  if (value === false) return "false";
  if (typeof value === "string") {
    checkString(value, where);
    // JSON.stringify escapes the same characters as Python's encoder with
    // ensure_ascii=False: quote, backslash, and U+0000 to U+001F, with the
    // same short forms and lowercase \u00xx for the rest.
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new CanonicalError(where, "only whole numbers within 2^53 are allowed");
    return Object.is(value, -0) ? "0" : String(value);
  }
  if (Array.isArray(value)) {
    return "[" + value.map((item, i) => encode(item, `${where}[${i}]`)).join(",") + "]";
  }
  if (typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    const keys = Object.keys(value);
    for (const key of keys) {
      checkString(key, `${where}.${key}`);
      if (value[key] === undefined) throw new CanonicalError(`${where}.${key}`, "undefined is not JSON");
    }
    keys.sort(compareKeys);
    return "{" + keys.map((key) => `${JSON.stringify(key)}:${encode(value[key], `${where}.${key}`)}`).join(",") + "}";
  }
  throw new CanonicalError(where, `type ${typeof value} is not allowed`);
}

function canonicalBytes(value) {
  return Buffer.from(encode(value, "$"), "utf8");
}

function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function str(value) {
  return typeof value === "string" ? value : null;
}

function wholeOrNull(value) {
  return Number.isSafeInteger(value) ? value : null;
}

function sortedUnique(values) {
  return [...new Set(values)].sort(compareKeys);
}

// `record` describes the run record; `observation` is metadata only: host
// names, counts and program paths. No path, query, body, header or prompt.
function buildDigestDocument(log, recordFacts = {}) {
  const calls = Array.isArray(log && log.calls) ? log.calls : [];
  const hosts = [];
  let withHost = 0;
  let withoutHost = 0;
  for (const call of calls) {
    if (!call || typeof call !== "object") continue;
    const host = str(call.hostname);
    if (host) { hosts.push(host.toLowerCase()); withHost += 1; } else withoutHost += 1;
  }
  const programs = [];
  if (str(log && log.program)) programs.push(log.program);
  if (Array.isArray(log && log.processes)) {
    for (const proc of log.processes) if (proc && str(proc.program)) programs.push(proc.program);
  }
  return {
    schema: DIGEST_SCHEMA,
    status: "roadmap-preview",
    signed: false,
    promotes_to_enforcement: false,
    live_enforcement: "NOT_PROVEN",
    completeness: "partial",
    gaps: DIGEST_GAPS.map((g) => ({ id: g.id, detail: g.detail })),
    record: {
      trace_id: str(log && log.trace_id),
      schema_version: wholeOrNull(log && log.schema_version),
      origin: recordFacts.origin || "unknown",
      record_completeness: recordFacts.completeness || "unknown",
    },
    observation: {
      calls_with_host: withHost,
      calls_without_host: withoutHost,
      hosts: sortedUnique(hosts),
      programs: sortedUnique(programs),
    },
  };
}

function digestOf(document) {
  return {
    algorithm: "sha256",
    canonical_json: CANONICAL_FORM,
    covers: "document",
    value: sha256Hex(canonicalBytes(document)),
  };
}

// The output: { document, digest }. Refuses a document that breaks a rule.
function buildObservationDigest(log, recordFacts) {
  const document = buildDigestDocument(log, recordFacts);
  const problems = documentProblems(document);
  if (problems.length) throw new CanonicalError("$", problems.join("; "));
  return { document, digest: digestOf(document) };
}

function gapProblems(gaps, where) {
  if (!Array.isArray(gaps)) return [`${where} is missing`];
  if (gaps.length === 0) return [`${where} is empty`];
  const ids = new Set();
  for (const g of gaps) {
    if (!g || typeof g !== "object" || typeof g.id !== "string" || !g.id) return [`${where} has an entry without an id`];
    ids.add(g.id);
  }
  const missing = REQUIRED_GAP_IDS.filter((id) => !ids.has(id));
  return missing.length ? [`${where} is missing ${missing.join(", ")}`] : [];
}

function documentProblems(document) {
  const problems = [];
  if (!document || typeof document !== "object" || Array.isArray(document)) return ["document is missing"];
  if (document.schema !== DIGEST_SCHEMA) problems.push(`schema must be ${DIGEST_SCHEMA}`);
  if (document.completeness !== "partial") problems.push('completeness must be "partial"');
  if (document.signed !== false) problems.push("signed must be false");
  if (document.promotes_to_enforcement !== false) problems.push("promotes_to_enforcement must be false");
  if (document.live_enforcement !== "NOT_PROVEN") problems.push("live_enforcement must be NOT_PROVEN");
  problems.push(...gapProblems(document.gaps, "document.gaps"));
  return problems;
}

// Checks an output object. Returns a list of problems; empty means it holds.
function verifyObservationDigest(output) {
  if (!output || typeof output !== "object" || Array.isArray(output)) return ["output is not an object"];
  const problems = [];
  const extra = Object.keys(output).filter((k) => k !== "document" && k !== "digest");
  // gaps[] (or anything else) next to the document is outside the hashed bytes.
  if (extra.length) problems.push(`outside the hashed document: ${extra.sort().join(", ")}`);
  problems.push(...documentProblems(output.document));
  const d = output.digest;
  if (!d || typeof d !== "object") {
    problems.push("digest is missing");
    return problems;
  }
  if (d.algorithm !== "sha256") problems.push("digest.algorithm must be sha256");
  if (d.covers !== "document") problems.push("digest.covers must be document");
  if (output.document && typeof output.document === "object") {
    let want = null;
    try { want = sha256Hex(canonicalBytes(output.document)); } catch (err) { problems.push(err.message); }
    if (want && d.value !== want) problems.push("digest.value does not match the canonical bytes of document");
  }
  return problems;
}

module.exports = {
  CANONICAL_FORM,
  DIGEST_GAPS,
  DIGEST_SCHEMA,
  OBSERVATION_GAPS,
  REQUIRED_GAP_IDS,
  buildDigestDocument,
  buildObservationDigest,
  canonicalBytes,
  gapProblems,
  sha256Hex,
  verifyObservationDigest,
};
