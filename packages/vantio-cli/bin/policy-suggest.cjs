"use strict";
// `vantio policy suggest` (Roadmap preview): the Contract A compiler
// (VAN-643), folded together with VAN-541 and VAN-542.
//
// Reads Optics run files from one or more environments and writes ONE
// document: vantio.optics.observed_policy_manifest.v1. It is an unsigned
// draft of what was observed. It is not a Phantom Engine policy and not
// kernel enforcement. The manifest always says pe_loadable: false,
// auto_promote: false and auto_enforce_from_observation: false. The Phantom
// Engine refusal of this schema (VAN-700) is not built; live_enforcement
// stays NOT_PROVEN.
//
// Rules this module keeps:
// - It reads run files, the provider catalog module and the MCP observations
//   file only. It opens no socket and loads no network module.
// - It never writes a signature or a signed envelope. A request to sign exits
//   1 and writes nothing.
// - failUnreadable: an input that cannot be read, parsed or checked stops the
//   command with exit 1 and no manifest. Nothing is skipped silently.
// - A run file that carries a forbidden payload key (content the run record
//   never stores) is refused, and no manifest is written.
// - It does not invent file opens, ports or an image digest. An empty run
//   gives no entries. No default provider host is added.
// - gaps[] is mandatory and lists what Optics does not see.

const {
  closeSync,
  constants: fsConstants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
  statSync,
  writeSync,
} = require("node:fs");
const { homedir } = require("node:os");
const { basename, join, relative } = require("node:path");
const { LLM_HOSTS, catalogInScope } = require("./llm-hosts.cjs");
const { classifyRunRecord, isReadable } = require("./run-record.cjs");
const { runOrigin } = require("./optics-origin.cjs");
const { OBSERVATION_GAPS, gapProblems } = require("./observation-digest.cjs");

const MANIFEST_SCHEMA = "vantio.optics.observed_policy_manifest.v1";
const ENVIRONMENTS = ["ci", "staging", "dev", "production-log-only"];
const DEMO_HOST = "optics-demo.invalid";
const IMAGE_RE = /^sha256:[0-9a-f]{64}$/;
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// A hostname or an IP literal. No URL, userinfo, path, query or space.
const HOST_RE = /^(?:[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9_])?|\[?[0-9a-f:.]+\]?)$/;
const METHOD_RE = /^[A-Z]{1,16}$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,15}$/;
// Largest run file or MCP observations file this command reads.
const RUN_FILE_MAX_BYTES = 64 * 1024 * 1024;

// The catalog this compiler reads: the provider host catalog of @vantio/cli.
// Recorded relative to the package so no home folder or user name is written.
const CATALOG_MODULE = require.resolve("./llm-hosts.cjs");
const CATALOG_PATH = `@vantio/cli/${relative(join(__dirname, ".."), CATALOG_MODULE).split("\\").join("/")}`;
// The HMAC file this compiler reads: MCP observations, whose method, id and
// tool values are HMACs under a per-process key. Recorded relative to
// VANTIO_HOME (~/.vantio when unset).
const HMAC_FILE = "mcp-observations.jsonl";
const HMAC_PATH = `$VANTIO_HOME/${HMAC_FILE}`;

// Forbidden payload keys, named from the observation surface. The run record
// schema (schemas/run-record.v3.json) says a record is "Metadata only: never
// prompts, completions, bodies or header values", and RECORD-REFERENCE.md says
// query strings are not stored. These are the keys that would carry that
// content, plus raw URLs (which carry query strings) and credentials. A run
// file with any of them, at any depth, is refused.
const FORBIDDEN_PAYLOAD_KEYS = Object.freeze([
  "prompt", "prompts", "completion", "completions", "messages",
  "body", "request_body", "response_body",
  "headers", "request_headers", "response_headers", "header_values",
  "authorization", "cookie", "set_cookie",
  "query", "query_string", "url", "raw_url",
  "api_key", "secret", "password",
]);
// Keys of a Phantom Engine policy or a signed document. The manifest never
// carries them, so it cannot be read as a policy without a human rewriting it.
const FORBIDDEN_MANIFEST_KEYS = Object.freeze([
  "apiVersion", "kind", "spec", "allow", "deny", "rules",
  "signature", "signature_b64", "envelope", "policy_bundle", "activation_candidate",
]);

const MANIFEST_GAPS = Object.freeze([
  ...OBSERVATION_GAPS,
  Object.freeze({ id: "observed_calls_only", detail: "Entries are the calls that happened in the runs read. Rare tools, error paths and a host used once a quarter are absent. This is not a complete allow list." }),
  Object.freeze({ id: "port_often_absent", detail: "Run records often store no port. Such an entry says port: absent; no port is invented." }),
  Object.freeze({ id: "mcp_hmac_per_process_key", detail: "MCP observation values are HMACs under a per-process key. They cannot be matched across runs, so MCP tools are counted, not listed." }),
]);

const POLICY_HELP = `\
vantio policy suggest (Roadmap preview)

Compile local Optics run files into an UNSIGNED observed policy manifest
(vantio.optics.observed_policy_manifest.v1).

The manifest is a draft of what was observed. It is not a Phantom Engine
policy, it is not signed, and nothing reads it as a rule: pe_loadable: false,
auto_promote: false, auto_enforce_from_observation: false,
live_enforcement: NOT_PROVEN. It is not a complete allow list. A human trims
it. Signing is a separate step outside this command. This command never signs.

Usage:
  vantio policy suggest --target-environment <env> [inputs] [options]

Inputs (repeat a group for each environment):
  --runs <dir>             A folder of run files (default: the folder vantio prove reads)
  --from <file>            One run file
  --environment <env>      Source label for the --runs or --from before it
  --run-image <digest>     The image digest the operator ties to that input

  Environments: ci, staging, dev, production-log-only.
  With no --runs or --from, the folder vantio prove reads is used with the one
  --environment given.

Options:
  --target-environment <env>  Environment the draft is for (alias --target)
  --image <digest>            Digest the target ships, sha256: plus 64 hex digits
  --name <name>               Manifest name (default: observed-policy-draft)
  --out <file>                Write to a file. A symbolic link is refused.
  --json                      Accepted; the manifest is always JSON
  -h, --help                  Show this help

Merge rule: every entry lists the environments and runs that saw it. An entry
is marked draft-candidate only when the target environment saw it, or ci saw
it on an input whose --run-image equals --image. Every other entry stays
visible as unreviewed, with a reason. A host seen only in dev is not a
candidate unless dev is the target. No entry is promoted by this command.

Read paths: the manifest records the catalog it read (${CATALOG_PATH})
and the HMAC file it read (${HMAC_PATH}).

Exit status: 0 written. 1 nothing written: bad arguments, a request to sign
(SUGGEST_REFUSES_SIGN), an unknown environment (ENVIRONMENT_REFUSED), an
input that cannot be read or checked (UNREADABLE), a run file with a forbidden
payload key (FORBIDDEN_PAYLOAD_KEY), or an output path that cannot be written.
`;

class UsageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function fileError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function detailOf(err) {
  return err && err.message ? String(err.message).split("\n")[0] : "could not read the file";
}

// ── sign refusal ────────────────────────────────────────────────────────────

const SIGN_FLAG_RE = /^--(?:no-)?(?:sign|signed|signature|signing|sign-[a-z-]*|signature-[a-z-]*|envelope|signed-envelope|key|private-key|activate|enterprise)(?:=.*)?$/i;
const SIGN_OUT_RE = /(?:^|[._-])(?:sig|sign|signed|signature|envelope)(?:[._-]|$)/i;

function signRequest(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (SIGN_FLAG_RE.test(a)) return a.split("=")[0];
    if (a === "--out" && i + 1 < args.length && SIGN_OUT_RE.test(basename(String(args[i + 1])))) {
      return `--out ${args[i + 1]}`;
    }
    if (a.startsWith("--out=") && SIGN_OUT_RE.test(basename(a.slice(6)))) return a;
  }
  return null;
}

// ── arguments ───────────────────────────────────────────────────────────────

const VALUE_OPTS = new Set([
  "--runs", "--from", "--environment", "--run-image",
  "--target-environment", "--target", "--image", "--name", "--out",
]);

function parseSuggestArgs(args) {
  const opts = { inputs: [], json: false, help: false, target: null, image: null, name: null, out: null };
  let pendingEnv = null;
  let pendingImage = null;
  let current = null;
  const setEnv = (value) => {
    if (current && current.environment == null) current.environment = value;
    else if (!current && pendingEnv == null) pendingEnv = value;
    else throw new UsageError("USAGE", "--environment must follow one --runs or --from");
  };
  const setRunImage = (value) => {
    if (current && current.runImage == null) current.runImage = value;
    else if (!current && pendingImage == null) pendingImage = value;
    else throw new UsageError("USAGE", "--run-image must follow one --runs or --from");
  };
  for (let i = 0; i < args.length; i += 1) {
    const raw = String(args[i]);
    if (raw === "-h" || raw === "--help") { opts.help = true; continue; }
    if (raw === "--json") { opts.json = true; continue; }
    let flag = raw;
    let value;
    const eq = raw.indexOf("=");
    if (raw.startsWith("--") && eq > 0) {
      flag = raw.slice(0, eq);
      value = raw.slice(eq + 1);
    }
    if (!VALUE_OPTS.has(flag)) throw new UsageError("USAGE", `unknown option '${raw}'`);
    if (value === undefined) {
      if (i + 1 >= args.length) throw new UsageError("USAGE", `${flag} needs a value`);
      value = String(args[i + 1]);
      i += 1;
    }
    switch (flag) {
      case "--runs":
      case "--from":
        current = { kind: flag === "--runs" ? "dir" : "file", path: value, environment: null, runImage: null };
        opts.inputs.push(current);
        break;
      case "--environment": setEnv(value); break;
      case "--run-image": setRunImage(value); break;
      case "--target":
      case "--target-environment":
        if (opts.target != null) throw new UsageError("USAGE", "give --target-environment once");
        opts.target = value;
        break;
      case "--image":
        if (opts.image != null) throw new UsageError("USAGE", "give --image once");
        opts.image = value;
        break;
      case "--name": opts.name = value; break;
      case "--out": opts.out = value; break;
      default: break;
    }
  }
  if (opts.inputs.length === 0) {
    opts.inputs.push({ kind: "dir", path: null, environment: pendingEnv, runImage: pendingImage });
  } else if (pendingEnv != null || pendingImage != null) {
    throw new UsageError("USAGE", "--environment and --run-image follow the --runs or --from they label");
  }
  return opts;
}

function checkEnvironment(value, what) {
  if (!ENVIRONMENTS.includes(value)) {
    throw new UsageError("ENVIRONMENT_REFUSED", `${what} '${value}' is not one of ${ENVIRONMENTS.join(", ")}`);
  }
}

function validate(opts) {
  if (opts.target == null) throw new UsageError("USAGE", "--target-environment is required");
  checkEnvironment(opts.target, "target environment");
  if (opts.image != null && !IMAGE_RE.test(opts.image)) {
    throw new UsageError("IMAGE_REFUSED", "--image must be sha256: plus 64 lowercase hex digits");
  }
  if (opts.name != null && !NAME_RE.test(opts.name)) {
    throw new UsageError("USAGE", "--name must be lowercase letters, digits and hyphens, at most 63 characters");
  }
  for (const input of opts.inputs) {
    const label = input.path == null ? "the default runs folder" : input.path;
    if (input.environment == null) throw new UsageError("USAGE", `${label} needs an --environment`);
    checkEnvironment(input.environment, "environment");
    if (input.runImage != null && !IMAGE_RE.test(input.runImage)) {
      throw new UsageError("IMAGE_REFUSED", `--run-image for ${label} must be sha256: plus 64 lowercase hex digits`);
    }
  }
}

// ── safe reading ────────────────────────────────────────────────────────────

// Open only a regular file, never through a symbolic link. O_NONBLOCK keeps a
// FIFO from blocking the open; the type check then refuses it.
function readRegularFile(path) {
  if (lstatSync(path).isSymbolicLink()) throw fileError("ELOOP", "is a symbolic link");
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NONBLOCK || 0) | (fsConstants.O_NOFOLLOW || 0);
  const fd = openSync(path, flags);
  try {
    const info = fstatSync(fd);
    if (!info.isFile()) throw fileError("EFTYPE", "is not a regular file");
    if (info.size > RUN_FILE_MAX_BYTES) throw fileError("EFBIG", `is larger than ${RUN_FILE_MAX_BYTES} bytes`);
    const chunks = [];
    let total = 0;
    for (;;) {
      const chunk = Buffer.allocUnsafe(1 << 20);
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n === 0) break;
      total += n;
      if (total > RUN_FILE_MAX_BYTES) throw fileError("EFBIG", `is larger than ${RUN_FILE_MAX_BYTES} bytes`);
      chunks.push(chunk.subarray(0, n));
    }
    return Buffer.concat(chunks, total).toString("utf8");
  } finally {
    try { closeSync(fd); } catch { /* already closed */ }
  }
}

function normalKey(key) {
  return String(key).toLowerCase().replace(/-/g, "_");
}

// First forbidden key at any depth, as a JSON path, or null.
function findKey(value, forbidden, path = "$") {
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      const hit = findKey(value[i], forbidden, `${path}[${i}]`);
      if (hit) return hit;
    }
    return null;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (forbidden.has(normalKey(key))) return { key, path: `${path}.${key}` };
      const hit = findKey(child, forbidden, `${path}.${key}`);
      if (hit) return hit;
    }
  }
  return null;
}

const FORBIDDEN_PAYLOAD_SET = new Set(FORBIDDEN_PAYLOAD_KEYS.map(normalKey));
const FORBIDDEN_MANIFEST_SET = new Set(FORBIDDEN_MANIFEST_KEYS.map(normalKey));

function forbiddenPayloadKey(value) {
  return findKey(value, FORBIDDEN_PAYLOAD_SET);
}

// failUnreadable: any input that cannot be read or checked stops the command.
function unreadable(path, detail) {
  return new UsageError("UNREADABLE", `could not read ${path}: ${detail}`);
}

// Returns the run log, or throws a UsageError. `other` is a JSON file that
// is not a run record; a folder read skips it, as the other readers do.
function readRunFile(path, { allowOther }) {
  let text;
  try {
    text = readRegularFile(path);
  } catch (err) {
    throw unreadable(path, detailOf(err));
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw unreadable(path, detailOf(err));
  }
  const kind = classifyRunRecord(json);
  if (kind.kind === "other") {
    if (allowOther) return null;
    throw unreadable(path, "not a Vantio run log");
  }
  if (!isReadable(kind)) throw unreadable(path, kind.reason);
  const hit = forbiddenPayloadKey(json);
  if (hit) {
    throw new UsageError("FORBIDDEN_PAYLOAD_KEY",
      `${path} carries the key '${hit.key}' at ${hit.path}. Optics run records never store that content; no manifest was written`);
  }
  return json;
}

function loadInput(input, defaultDir) {
  const logs = [];
  if (input.kind === "file") {
    logs.push({ path: input.path, log: readRunFile(input.path, { allowOther: false }) });
    return logs;
  }
  const dir = input.path == null ? defaultDir : input.path;
  let names = [];
  try {
    if (!statSync(dir).isDirectory()) throw new UsageError("USAGE", `--runs ${dir} is not a folder`);
    names = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    if (err instanceof UsageError) throw err;
    // The default folder may not exist yet: that is an empty run.
    if (err && err.code === "ENOENT" && input.path == null) return logs;
    throw unreadable(dir, detailOf(err));
  }
  for (const name of names) {
    const path = join(dir, name);
    const log = readRunFile(path, { allowOther: true });
    if (log) logs.push({ path, log });
  }
  return logs;
}

// Reads the MCP observations file and counts records that carry an HMAC.
// No value is copied. An absent file is recorded as absent.
function readHmacFile(home) {
  const path = join(home, HMAC_FILE);
  try {
    lstatSync(path);
  } catch (err) {
    if (err && err.code === "ENOENT") return { state: "absent", records: 0 };
    throw unreadable(HMAC_PATH, detailOf(err));
  }
  let text;
  try {
    text = readRegularFile(path);
  } catch (err) {
    throw unreadable(HMAC_PATH, detailOf(err));
  }
  let records = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trim()) continue;
    let rec;
    try {
      rec = JSON.parse(lines[i]);
    } catch (err) {
      throw unreadable(HMAC_PATH, `line ${i + 1}: ${detailOf(err)}`);
    }
    if (rec && typeof rec === "object" && (rec.method_hmac || rec.id_hmac || rec.tool_hmac)) records += 1;
  }
  return { state: "read", records };
}

// ── merge ───────────────────────────────────────────────────────────────────

function str(value) {
  return typeof value === "string" ? value : null;
}

function storedPort(call) {
  const p = call && call.port;
  return Number.isInteger(p) && p >= 1 && p <= 65535 ? p : null;
}

function programsOf(log) {
  const out = [];
  if (str(log.program)) out.push(log.program);
  if (Array.isArray(log.processes)) {
    for (const proc of log.processes) {
      if (proc && str(proc.program)) out.push(proc.program);
    }
  }
  return out;
}

function sortedUnique(values) {
  return [...new Set(values)].sort();
}

function buildManifest(opts, loadedInputs, readFacts) {
  const entries = new Map();
  const counts = { run_files: 0, calls_read: 0, calls_ignored_not_observed: 0, run_files_not_real_origin: 0 };

  function entry(id, key) {
    if (!entries.has(id)) {
      entries.set(id, {
        key,
        environments: new Set(),
        boundImages: new Set(),
        methods: new Set(),
        schemes: new Set(),
        observedIn: new Map(),
        eligibleEnvs: new Set(),
        eligibleCiImages: new Set(),
        blockers: new Set(),
      });
    }
    return entries.get(id);
  }

  function note(e, input, log, eligible) {
    e.environments.add(input.environment);
    if (input.runImage) e.boundImages.add(input.runImage);
    const trace = str(log.trace_id) || "unknown";
    e.observedIn.set(`${input.environment}\u0000${trace}`, { environment: input.environment, trace_id: trace });
    if (!eligible) return;
    e.eligibleEnvs.add(input.environment);
    if (input.environment === "ci" && input.runImage) e.eligibleCiImages.add(input.runImage);
  }

  for (const { input, logs } of loadedInputs) {
    for (const { log } of logs) {
      counts.run_files += 1;
      // Only a record that says it came from real traffic can make a
      // candidate. A demo record, or one with unknown origin, stays visible.
      const origin = runOrigin(log);
      const fileEligible = origin === "real";
      if (!fileEligible) counts.run_files_not_real_origin += 1;

      const calls = Array.isArray(log.calls) ? log.calls : [];
      for (const call of calls) {
        if (!call || typeof call !== "object") continue;
        counts.calls_read += 1;
        if (call.action !== "OBSERVED") { counts.calls_ignored_not_observed += 1; continue; }
        const rawHost = str(call.hostname);
        if (!rawHost) continue;
        const host = rawHost.toLowerCase();
        const port = storedPort(call);
        const id = `reach\u0000${host}\u0000${port == null ? "" : port}`;
        const e = entry(id, { class: "reach", host, port });
        note(e, input, log, fileEligible);
        if (!fileEligible) e.blockers.add(`run origin is ${origin}, not real`);
        if (host === DEMO_HOST) e.blockers.add("demo host");
        if (!HOST_RE.test(host)) e.blockers.add("host is not a plain hostname");
        if (port == null) e.blockers.add("port absent");
        const method = str(call.method);
        if (method && METHOD_RE.test(method.toUpperCase())) e.methods.add(method.toUpperCase());
        const scheme = str(call.scheme);
        if (scheme && SCHEME_RE.test(scheme.toLowerCase())) e.schemes.add(scheme.toLowerCase());
      }

      for (const program of programsOf(log)) {
        if (program.startsWith("/")) {
          const e = entry(`exe\u0000${program}`, { class: "executable", path: program });
          note(e, input, log, fileEligible);
          if (!fileEligible) e.blockers.add(`run origin is ${origin}, not real`);
          if (program.includes("/./") || program.includes("/../") || /[\u0000-\u001f\u007f]/.test(program)) {
            e.blockers.add("path is not a plain absolute path");
          }
        } else {
          const e = entry(`exe-name\u0000${program}`, { class: "executable", name: program });
          note(e, input, log, false);
          e.blockers.add("basename only, no absolute path");
        }
      }
    }
  }

  const rows = [];
  for (const e of entries.values()) {
    const targetSaw = e.eligibleEnvs.has(opts.target);
    const ciSameImage = opts.image != null && e.eligibleCiImages.has(opts.image);
    const envRule = targetSaw || ciSameImage;
    const blockers = [...e.blockers];
    let status;
    let reason = null;
    if (envRule && blockers.length === 0) {
      status = "draft-candidate";
    } else if (envRule && blockers.length === 1 && blockers[0] === "port absent") {
      status = "draft-candidate-port-absent";
      reason = "port absent; a human adds the port";
    } else {
      status = "unreviewed";
      const why = [];
      if (!envRule) {
        why.push(opts.image == null
          ? `target environment ${opts.target} did not see it; no --image to match ci`
          : `target environment ${opts.target} did not see it; ci did not see it on --image`);
      }
      why.push(...blockers);
      reason = why.join("; ");
    }
    const row = {
      key: e.key.class === "reach"
        ? { class: "reach", host: e.key.host, port: e.key.port == null ? "absent" : e.key.port }
        : (e.key.path != null ? { class: "executable", path: e.key.path } : { class: "executable", name: e.key.name }),
      environments: sortedUnique([...e.environments]),
      image: opts.image != null && e.boundImages.has(opts.image) ? opts.image : "unbound",
      status,
    };
    if (e.key.class === "reach") {
      row.catalog = catalogInScope(e.key.host, e.key.port, LLM_HOSTS) ? "provider-catalog" : "not-in-catalog";
      row.methods = sortedUnique([...e.methods]);
      row.schemes = sortedUnique([...e.schemes]);
    }
    row.observed_in = [...e.observedIn.values()].sort((a, b) =>
      a.environment === b.environment ? (a.trace_id < b.trace_id ? -1 : a.trace_id > b.trace_id ? 1 : 0) : (a.environment < b.environment ? -1 : 1));
    if (reason) row.reason = reason;
    rows.push(row);
  }
  const keyText = (o) => JSON.stringify([o.key.class, o.key.host || o.key.path || o.key.name || "", String(o.key.port ?? "")]);
  rows.sort((a, b) => (keyText(a) < keyText(b) ? -1 : keyText(a) > keyText(b) ? 1 : 0));

  return {
    schema: MANIFEST_SCHEMA,
    status: "roadmap-preview",
    name: opts.name || "observed-policy-draft",
    note: "Unsigned draft of observed calls. Not a Phantom Engine policy. Not a complete allow list. Nothing reads it as a rule.",
    signed: false,
    pe_loadable: false,
    auto_promote: false,
    auto_enforce_from_observation: false,
    live_enforcement: "NOT_PROVEN",
    complete_allow_list: false,
    target_environment: opts.target,
    image: opts.image || "none",
    read: {
      catalog_path: readFacts.catalogPath,
      hmac_path: readFacts.hmacPath,
      hmac_file: readFacts.hmacFile,
      hmac_records: readFacts.hmacRecords,
      runs: loadedInputs.map(({ input, label, logs }) => ({
        environment: input.environment,
        source: label,
        run_image: input.runImage || "unbound",
        run_files: logs.length,
      })),
    },
    forbidden_payload_keys: [...FORBIDDEN_PAYLOAD_KEYS],
    gaps: MANIFEST_GAPS.map((g) => ({ id: g.id, detail: g.detail })),
    counts,
    entries: rows,
  };
}

// Every rule of Contract A. Returns a list of problems; empty means it holds.
function manifestProblems(m) {
  if (!m || typeof m !== "object" || Array.isArray(m)) return ["manifest is not an object"];
  const problems = [];
  if (m.schema !== MANIFEST_SCHEMA) problems.push(`schema must be ${MANIFEST_SCHEMA}`);
  for (const field of ["pe_loadable", "auto_promote", "auto_enforce_from_observation", "signed", "complete_allow_list"]) {
    if (m[field] !== false) problems.push(`${field} must be false`);
  }
  if (m.live_enforcement !== "NOT_PROVEN") problems.push("live_enforcement must be NOT_PROVEN");
  const read = m.read && typeof m.read === "object" ? m.read : {};
  for (const field of ["catalog_path", "hmac_path"]) {
    if (typeof read[field] !== "string" || read[field].trim() === "") problems.push(`read.${field} must not be empty`);
  }
  problems.push(...gapProblems(m.gaps, "gaps"));
  const listed = Array.isArray(m.forbidden_payload_keys) ? m.forbidden_payload_keys : [];
  const { forbidden_payload_keys: _names, ...rest } = m;
  const payloadHit = findKey(rest, FORBIDDEN_PAYLOAD_SET);
  if (payloadHit) problems.push(`forbidden payload key '${payloadHit.key}' at ${payloadHit.path}`);
  const policyHit = findKey(m, FORBIDDEN_MANIFEST_SET);
  if (policyHit) problems.push(`policy key '${policyHit.key}' at ${policyHit.path}`);
  if (listed.length === 0) problems.push("forbidden_payload_keys must not be empty");
  return problems;
}

// ── output ──────────────────────────────────────────────────────────────────

// Written for the owner only and never through a symbolic link.
function writeOut(path, text) {
  let isLink = false;
  try { isLink = lstatSync(path).isSymbolicLink(); } catch (err) {
    if (!err || err.code !== "ENOENT") throw err;
  }
  if (isLink) throw new Error("it is a symbolic link; name the file itself");
  const nofollow = fsConstants.O_NOFOLLOW || 0;
  let fd;
  try {
    fd = openSync(path, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | nofollow, 0o600);
  } catch (err) {
    if (err && err.code === "ELOOP") throw new Error("it is a symbolic link; name the file itself");
    throw err;
  }
  try {
    const buf = Buffer.from(text, "utf8");
    let off = 0;
    while (off < buf.length) off += writeSync(fd, buf, off, buf.length - off);
  } finally {
    closeSync(fd);
  }
}

// ── command ─────────────────────────────────────────────────────────────────

function fail(io, code, message) {
  io.stderr.write(`vantio policy suggest: ${code === "USAGE" ? "" : `${code}: `}${message}\n`);
  return 1;
}

// Returns the exit status. io carries stdout, stderr, the default runs folder
// (runsDir, the same folder the other readers use), its label, and home (the
// VANTIO_HOME folder that holds the MCP observations file).
function policySuggest(args, io) {
  const sign = signRequest(args);
  if (sign) {
    return fail(io, "SUGGEST_REFUSES_SIGN",
      `${sign} asks for a signature. This command writes an unsigned draft only and wrote nothing.`);
  }
  let manifest;
  let opts;
  try {
    opts = parseSuggestArgs(args);
    if (opts.help) { io.stdout.write(POLICY_HELP); return 0; }
    validate(opts);
    const loadedInputs = opts.inputs.map((input) => ({
      input,
      label: input.path == null ? io.runsDirLabel : input.path,
      logs: loadInput(input, io.runsDir),
    }));
    const hmac = readHmacFile(io.home);
    manifest = buildManifest(opts, loadedInputs, {
      catalogPath: io.catalogPath == null ? CATALOG_PATH : io.catalogPath,
      hmacPath: io.hmacPath == null ? HMAC_PATH : io.hmacPath,
      hmacFile: hmac.state,
      hmacRecords: hmac.records,
    });
  } catch (err) {
    if (err instanceof UsageError) return fail(io, err.code, err.message);
    throw err;
  }
  const problems = manifestProblems(manifest);
  if (problems.length) return fail(io, "MANIFEST_REFUSED", `${problems.join("; ")}. No manifest was written.`);

  const text = JSON.stringify(manifest, null, 2) + "\n";
  if (opts.out) {
    try {
      writeOut(opts.out, text);
    } catch (err) {
      return fail(io, "USAGE", `could not write ${opts.out}: ${detailOf(err)}`);
    }
    io.stderr.write(`Unsigned observed policy manifest written to: ${opts.out} (not signed, not loadable as a policy)\n`);
  } else {
    io.stdout.write(text);
  }
  return 0;
}

function policyCommand(args, io) {
  const home = (io && io.home) || join(homedir(), ".vantio");
  const ctx = {
    stdout: (io && io.stdout) || process.stdout,
    stderr: (io && io.stderr) || process.stderr,
    runsDir: (io && io.runsDir) || join(home, "runs"),
    runsDirLabel: (io && io.runsDirLabel) || "~/.vantio/runs",
    home,
    catalogPath: io ? io.catalogPath : undefined,
    hmacPath: io ? io.hmacPath : undefined,
  };
  const [sub, ...rest] = args;
  if (!sub || sub === "-h" || sub === "--help" || sub === "help") {
    ctx.stdout.write(POLICY_HELP);
    return sub ? 0 : 1;
  }
  if (sub !== "suggest") {
    ctx.stderr.write(`vantio policy: unknown subcommand '${sub}'\n\n${POLICY_HELP}`);
    return 1;
  }
  return policySuggest(rest, ctx);
}

module.exports = {
  CATALOG_PATH,
  ENVIRONMENTS,
  FORBIDDEN_MANIFEST_KEYS,
  FORBIDDEN_PAYLOAD_KEYS,
  HMAC_PATH,
  MANIFEST_GAPS,
  MANIFEST_SCHEMA,
  POLICY_HELP,
  buildManifest,
  forbiddenPayloadKey,
  manifestProblems,
  parseSuggestArgs,
  policyCommand,
  signRequest,
};
