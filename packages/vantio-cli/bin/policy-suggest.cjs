"use strict";
// `vantio policy suggest` (preview, VAN-541 and VAN-542).
//
// Reads Optics run files and writes an UNSIGNED starter policy. The output
// format is PROPOSED in the vantio-phantom-engine draft spec (PR #288,
// sections 2.5 and 2.6) and can change.
//
// Limits this module keeps:
// - It reads run files only. It opens no socket and loads no network module.
// - It never writes a signature or a signed envelope. A request to sign exits
//   non-zero and writes nothing.
// - It does not invent file opens, ports or an image digest. An empty run
//   gives empty allow lists. No default provider host is added.
// - A run file inside a runs folder is opened only when it is a regular file,
//   never through a symbolic link. A file that cannot be read or parsed is
//   skipped with one stderr line, and the command exits 2.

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
const { basename, join } = require("node:path");

const FORMAT_STATUS = "PROPOSED";
const ENVIRONMENTS = ["ci", "staging", "dev", "production-log-only"];
const DEMO_HOST = "optics-demo.invalid";
const IMAGE_RE = /^sha256:[0-9a-f]{64}$/;
const NAME_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
// A hostname or an IP literal. No URL, userinfo, path, query or space.
const HOST_RE = /^(?:[a-z0-9_](?:[a-z0-9_.-]{0,251}[a-z0-9_])?|\[?[0-9a-f:.]+\]?)$/;
const METHOD_RE = /^[A-Z]{1,16}$/;
const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,15}$/;
// Largest run file this command reads.
const RUN_FILE_MAX_BYTES = 64 * 1024 * 1024;

const POLICY_HELP = `\
vantio policy suggest (preview)

Draft an UNSIGNED starter policy from local Optics run files.

The output format is PROPOSED and can change. The starter lists the calls
that were observed. It is not a complete allow list, it is not signed, and it
is not enforced (live_enforcement: NOT_PROVEN). A human trims it. Signing is a
separate step outside this command. This command never signs.

Usage:
  vantio policy suggest --target-environment <env> [inputs] [options]

Inputs (repeat a group for each environment):
  --runs <dir>             A folder of run files (default: the folder vantio prove reads)
  --from <file>            One run file
  --environment <env>      Label for the --runs or --from before it
  --run-image <digest>     The image digest the operator ties to that input

  Environments: ci, staging, dev, production-log-only.
  With no --runs or --from, the folder vantio prove reads is used with the one
  --environment given.

Options:
  --target-environment <env>  Environment the starter is for (alias --target)
  --image <digest>            Digest the target ships, sha256: plus 64 hex digits
  --name <name>               metadata.name (default: agent-scope-starter)
  --out <file>                Write to a file. A symbolic link is refused.
  --json                      Same content as JSON (unstable-pre-1.0)
  -h, --help                  Show this help

Merge rule (PROPOSED): an entry is copied into spec only when the target
environment saw it, or ci saw it on an input whose --run-image equals --image.
Every other entry stays in observations with status unreviewed. A host seen
only in dev is not copied unless dev is the target. Run files do not store a
port, so a host with no stored port stays in observations (port: absent) and
is not copied into spec.reach.endpoints. A human adds the port.

Exit status: 0 written. 1 bad arguments, a request to sign
(SUGGEST_REFUSES_SIGN), an unknown environment (ENVIRONMENT_REFUSED), or an
output path that cannot be written. 2 written, but one or more run files could
not be read or parsed and were skipped, one stderr line each.

Example:
  vantio policy suggest --name node-coding-agent --target-environment staging \\
    --image sha256:<64 hex> \\
    --runs ./staging-runs --environment staging \\
    --runs ./ci-runs --environment ci --run-image sha256:<64 hex>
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

function readRunFile(path) {
  let text;
  try {
    text = readRegularFile(path);
  } catch (err) {
    return { error: err };
  }
  try {
    return { json: JSON.parse(text) };
  } catch (err) {
    return { error: err };
  }
}

function isRunLog(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value) && value.vantio_run_log === "1";
}

// Returns { logs: [{ path, log }], skipped: [{ path, error }] }.
function loadInput(input, defaultDir) {
  const logs = [];
  const skipped = [];
  if (input.kind === "file") {
    const loaded = readRunFile(input.path);
    if (loaded.error) throw new UsageError("UNREADABLE", `could not read ${input.path}: ${detailOf(loaded.error)}`);
    if (!isRunLog(loaded.json)) throw new UsageError("UNREADABLE", `not a Vantio run log: ${input.path}`);
    logs.push({ path: input.path, log: loaded.json });
    return { logs, skipped };
  }
  const dir = input.path == null ? defaultDir : input.path;
  let names = [];
  try {
    if (!statSync(dir).isDirectory()) throw new UsageError("USAGE", `--runs ${dir} is not a folder`);
    names = readdirSync(dir).filter((f) => f.endsWith(".json")).sort();
  } catch (err) {
    if (err instanceof UsageError) throw err;
    // The default folder may not exist yet: that is an empty run.
    if (err && err.code === "ENOENT" && input.path == null) return { logs, skipped };
    throw new UsageError("UNREADABLE", `could not read ${dir}: ${detailOf(err)}`);
  }
  for (const name of names) {
    const path = join(dir, name);
    const loaded = readRunFile(path);
    if (loaded.error) { skipped.push({ path, error: loaded.error }); continue; }
    // A JSON file that is not a run log is not a run; other readers skip it too.
    if (!isRunLog(loaded.json)) continue;
    logs.push({ path, log: loaded.json });
  }
  return { logs, skipped };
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

function buildSuggestion(opts, loadedInputs) {
  const entries = new Map();
  const counts = { run_files: 0, calls_read: 0, calls_ignored_not_observed: 0, files_ineligible: 0 };

  function entry(id, key) {
    if (!entries.has(id)) {
      entries.set(id, {
        key,
        environments: new Set(),
        boundImages: new Set(),
        unbound: false,
        methods: new Set(),
        schemes: new Set(),
        sources: new Set(),
        eligibleEnvs: new Set(),
        eligibleCiImages: new Set(),
        blockers: new Set(),
      });
    }
    return entries.get(id);
  }

  function note(e, input, log, eligible) {
    e.environments.add(input.environment);
    if (input.runImage) e.boundImages.add(input.runImage); else e.unbound = true;
    const trace = str(log.trace_id);
    if (trace) e.sources.add(trace);
    if (!eligible) return;
    e.eligibleEnvs.add(input.environment);
    if (input.environment === "ci" && input.runImage) e.eligibleCiImages.add(input.runImage);
  }

  for (const { input, logs } of loadedInputs) {
    for (const { log } of logs) {
      counts.run_files += 1;
      // Only a schema_version 2 run file can put a member into spec.
      const fileEligible = log.schema_version === 2;
      if (!fileEligible) counts.files_ineligible += 1;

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
        if (!fileEligible) e.blockers.add("schema_version is not 2");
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
          const id = `exe\u0000${program}`;
          const e = entry(id, { class: "executable", path: program });
          note(e, input, log, fileEligible);
          if (!fileEligible) e.blockers.add("schema_version is not 2");
          if (program.includes("/./") || program.includes("/../") || /[\u0000-\u001f\u007f]/.test(program)) {
            e.blockers.add("path is not a plain absolute path");
          }
          if (Buffer.byteLength(program, "utf8") > 63) e.blockers.add("path longer than 63 bytes");
        } else {
          const id = `exe-name\u0000${program}`;
          const e = entry(id, { class: "executable", name: program });
          note(e, input, log, false);
          e.blockers.add("basename only, no absolute path");
        }
      }
    }
  }

  const endpoints = [];
  const executables = [];
  const observations = [];
  for (const e of entries.values()) {
    const targetSaw = e.eligibleEnvs.has(opts.target);
    const ciSameImage = opts.image != null && e.eligibleCiImages.has(opts.image);
    const envRule = targetSaw || ciSameImage;
    const blockers = [...e.blockers];
    let status;
    let reason = null;
    if (envRule && blockers.length === 0) {
      status = "in-starter";
    } else if (envRule && blockers.length === 1 && blockers[0] === "port absent") {
      status = "promoted-port-absent";
      reason = "port absent; not copied into spec.reach.endpoints; a human adds the port";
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
    const imageLabel = opts.image != null && e.boundImages.has(opts.image) ? opts.image : "unbound";
    const row = {
      key: e.key.class === "reach"
        ? { class: "reach", host: e.key.host, port: e.key.port == null ? "absent" : e.key.port }
        : (e.key.path != null ? { class: "executable", path: e.key.path } : { class: "executable", name: e.key.name }),
      environments: sortedUnique([...e.environments]),
      image: imageLabel,
      status,
    };
    if (e.key.class === "reach") {
      row.methods = sortedUnique([...e.methods]);
      row.schemes = sortedUnique([...e.schemes]);
    }
    row.sources = sortedUnique([...e.sources]);
    if (reason) row.reason = reason;
    observations.push(row);
    if (status === "in-starter") {
      if (e.key.class === "reach") endpoints.push({ host: e.key.host, port: e.key.port });
      else executables.push(e.key.path);
    }
  }

  const keyText = (o) => JSON.stringify([o.key.class, o.key.host || o.key.path || o.key.name || "", String(o.key.port ?? "")]);
  observations.sort((a, b) => (keyText(a) < keyText(b) ? -1 : keyText(a) > keyText(b) ? 1 : 0));
  endpoints.sort((a, b) => (a.host === b.host ? a.port - b.port : a.host < b.host ? -1 : 1));
  executables.sort();

  return {
    agentScope: {
      apiVersion: "vantio.ai/v1alpha1",
      kind: "AgentScope",
      metadata: { name: opts.name || "agent-scope-starter" },
      spec: {
        version: 1,
        identity: {},
        reach: { endpoints, destinations: [] },
        touch: { paths: [], executables },
      },
    },
    suggest: {
      format_status: FORMAT_STATUS,
      schema_status: "unstable-pre-1.0",
      starter_from_observed_calls: true,
      complete_allow_list: false,
      signed: false,
      enforced: false,
      live_enforcement: "NOT_PROVEN",
      target_environment: opts.target,
      image: opts.image || "none",
      inputs: loadedInputs.map(({ input, label, logs, skipped }) => ({
        environment: input.environment,
        source: label,
        run_image: input.runImage || "unbound",
        run_files: logs.length,
        files_skipped: skipped.length,
      })),
      counts,
    },
    observations,
  };
}

// ── output ──────────────────────────────────────────────────────────────────

const HEADER = [
  `# vantio policy suggest (preview). Format status: ${FORMAT_STATUS}.`,
  "# The format follows the PROPOSED draft (vantio-phantom-engine PR #288, sections 2.5 and 2.6) and can change.",
  "#",
  "# This is an UNSIGNED starter made from observed calls in Optics run files.",
  "# It is not a complete allow list. A run sees only the calls that happened:",
  "# rare tools, error paths and a host used once a quarter are absent.",
  "# It is not signed and it is not enforced. live_enforcement: NOT_PROVEN.",
  "# A human trims it. Signing is a separate step; this command never signs.",
  "# An empty run gives empty allow lists. No default provider host is added.",
  "# Ports, file opens and image digests are not in the run record and are not invented.",
  "# Observed bytes and timings are not policy fields.",
];

function q(value) {
  return JSON.stringify(String(value));
}

function yamlList(indent, items, render) {
  if (items.length === 0) return " []\n";
  return "\n" + items.map((item) => `${indent}- ${render(item)}\n`).join("");
}

function toYaml(result) {
  const s = result.agentScope;
  const sg = result.suggest;
  let out = HEADER.join("\n") + "\n";
  out += `apiVersion: ${s.apiVersion}\n`;
  out += `kind: ${s.kind}\n`;
  out += "metadata:\n";
  out += `  name: ${q(s.metadata.name)}\n`;
  out += "spec:\n";
  out += "  version: 1\n";
  out += "  # identity is not in the run record. A human fills it.\n";
  out += "  identity: {}\n";
  out += "  reach:\n";
  out += "    endpoints:" + yamlList("      ", s.spec.reach.endpoints, (ep) => `host: ${q(ep.host)}\n        port: ${ep.port}`);
  out += "    destinations: []\n";
  out += "  touch:\n";
  out += "    # File opens are not in the run record.\n";
  out += "    paths: []\n";
  out += "    executables:" + yamlList("      ", s.spec.touch.executables, (p) => q(p));
  out += "---\n";
  out += "# Observations. Not part of the policy. Not signed. Not enforced.\n";
  out += "# Entries with status other than in-starter are not in spec above.\n";
  out += "suggest:\n";
  out += `  format_status: ${sg.format_status}\n`;
  out += `  schema_status: ${sg.schema_status}\n`;
  out += "  starter_from_observed_calls: true\n";
  out += "  complete_allow_list: false\n";
  out += "  signed: false\n";
  out += "  enforced: false\n";
  out += "  live_enforcement: NOT_PROVEN\n";
  out += `  target_environment: ${sg.target_environment}\n`;
  out += `  image: ${sg.image === "none" ? "none" : sg.image}\n`;
  out += "  inputs:" + yamlList("    ", sg.inputs, (i) =>
    `environment: ${i.environment}\n      source: ${q(i.source)}\n      run_image: ${i.run_image}\n      run_files: ${i.run_files}\n      files_skipped: ${i.files_skipped}`);
  out += "  counts:\n";
  for (const [k, v] of Object.entries(sg.counts)) out += `    ${k}: ${v}\n`;
  out += "observations:" + yamlList("  ", result.observations, (o) => {
    const key = o.key.class === "reach"
      ? `{class: reach, host: ${q(o.key.host)}, port: ${o.key.port}}`
      : (o.key.path != null ? `{class: executable, path: ${q(o.key.path)}}` : `{class: executable, name: ${q(o.key.name)}}`);
    let row = `key: ${key}\n    environments: [${o.environments.join(", ")}]\n    image: ${o.image}\n    status: ${o.status}`;
    if (o.methods) row += `\n    methods: [${o.methods.join(", ")}]`;
    if (o.schemes) row += `\n    schemes: [${o.schemes.join(", ")}]`;
    row += `\n    sources: [${o.sources.map(q).join(", ")}]`;
    if (o.reason) row += `\n    reason: ${q(o.reason)}`;
    return row;
  });
  return out;
}

function toJson(result) {
  return JSON.stringify({
    schema_status: "unstable-pre-1.0",
    format_status: FORMAT_STATUS,
    note: "Unsigned starter made from observed calls. Not a complete allow list. Not signed. Not enforced.",
    agent_scope: result.agentScope,
    suggest: result.suggest,
    observations: result.observations,
  }, null, 2) + "\n";
}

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
  io.stderr.write(`vantio policy suggest: ${code === "USAGE" || code === "UNREADABLE" ? "" : `${code}: `}${message}\n`);
  return 1;
}

// Returns the exit status. io carries stdout, stderr, the default runs folder
// (runsDir, the same folder the other readers use) and its label.
function policySuggest(args, io) {
  const sign = signRequest(args);
  if (sign) {
    return fail(io, "SUGGEST_REFUSES_SIGN",
      `${sign} asks for a signature. This command writes an unsigned starter only and wrote nothing.`);
  }
  let opts;
  try {
    opts = parseSuggestArgs(args);
    if (opts.help) { io.stdout.write(POLICY_HELP); return 0; }
    validate(opts);
  } catch (err) {
    if (err instanceof UsageError) return fail(io, err.code, err.message);
    throw err;
  }

  const loadedInputs = [];
  try {
    for (const input of opts.inputs) {
      const { logs, skipped } = loadInput(input, io.runsDir);
      const label = input.path == null ? io.runsDirLabel : input.path;
      loadedInputs.push({ input, label, logs, skipped });
    }
  } catch (err) {
    if (err instanceof UsageError) return fail(io, err.code, err.message);
    throw err;
  }

  let skippedCount = 0;
  for (const { skipped } of loadedInputs) {
    for (const s of skipped) {
      skippedCount += 1;
      io.stderr.write(`vantio policy suggest: skipped ${s.path}: ${detailOf(s.error)}\n`);
    }
  }

  const result = buildSuggestion(opts, loadedInputs);
  const text = opts.json ? toJson(result) : toYaml(result);
  if (opts.out) {
    try {
      writeOut(opts.out, text);
    } catch (err) {
      return fail(io, "USAGE", `could not write ${opts.out}: ${detailOf(err)}`);
    }
    io.stderr.write(`Unsigned starter written to: ${opts.out} (not signed, not enforced)\n`);
  } else {
    io.stdout.write(text);
  }
  return skippedCount > 0 ? 2 : 0;
}

function policyCommand(args, io) {
  const ctx = {
    stdout: (io && io.stdout) || process.stdout,
    stderr: (io && io.stderr) || process.stderr,
    runsDir: (io && io.runsDir) || join(homedir(), ".vantio", "runs"),
    runsDirLabel: (io && io.runsDirLabel) || "~/.vantio/runs",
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
  ENVIRONMENTS,
  POLICY_HELP,
  buildSuggestion,
  parseSuggestArgs,
  policyCommand,
  signRequest,
};
