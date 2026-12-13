// VAN-596 (Roadmap): reference Collector configs, Grafana dashboard, and
// Splunk and Elastic content in docs/integrations/. These tests check that
// every field name the content uses is one that `vantio export` sends today,
// derived from the export code itself, and that the Collector configs are
// well formed. They do not run Grafana, Loki, Splunk, or Elasticsearch.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const features = require(path.join(repoRoot, "packages/vantio-cli/bin/optics-features.cjs"));
const DIR = path.join(repoRoot, "docs/integrations");
const read = (rel) => fs.readFileSync(path.join(DIR, rel), "utf8");

// ---------------------------------------------------------------------------
// The export contract, built from the code that writes the export.

function sampleEvents() {
  const base = {
    schema: features.EXPORT_SCHEMA,
    kind: "observation",
    time: "2026-12-12T00:00:00.000Z",
    program: "agent.js",
    destination: "api.example.com",
    target_kind: "connection",
    method: "POST",
    path: "/v1/chat/completions",
    bytes: 10,
    http_status: 200,
    optics_status: "SUCCESS",
    authority: "outside_authority",
    trace_id: "run-1",
    otel_trace_id: "1".repeat(32),
    otel_span_id: "2".repeat(16),
    flag: "new_destination",
    flag_label: "New destination",
    mediation: "node_fetch",
    pid: 42,
    provider: "openai",
    system_hostname: "box-a",
    has_signature: true,
  };
  return [
    base,
    { ...base, destination: null, no_host: true, flag: null, flag_label: null, has_signature: undefined },
    { ...base, kind: "new_destination" },
    { ...base, target_kind: "mcp_tool", destination: "files.read" },
  ];
}

function exportContract() {
  const events = sampleEvents();
  const payloads = features.otlpPayloads(events, { hostname: "box-a", machineId: "m-1", platform: "linux" });
  const otlp = new Set();
  const addAttrs = (list) => { for (const item of list || []) otlp.add(item.key); };
  for (const rs of payloads.traces.resourceSpans) {
    addAttrs(rs.resource.attributes);
    for (const ss of rs.scopeSpans) for (const span of ss.spans) addAttrs(span.attributes);
  }
  const metricNames = new Set();
  for (const rm of payloads.metrics.resourceMetrics) {
    addAttrs(rm.resource.attributes);
    for (const sm of rm.scopeMetrics) {
      for (const metric of sm.metrics) {
        metricNames.add(metric.name);
        for (const point of metric.gauge.dataPoints) addAttrs(point.attributes);
      }
    }
  }
  const logBodies = new Set();
  for (const rl of payloads.logs.resourceLogs) {
    addAttrs(rl.resource.attributes);
    for (const sl of rl.scopeLogs) {
      for (const record of sl.logRecords) {
        addAttrs(record.attributes);
        logBodies.add(record.body.stringValue);
      }
    }
  }
  const jsonl = new Set();
  for (const line of features.formatJsonLines(events).trim().split("\n")) {
    for (const key of Object.keys(JSON.parse(line))) jsonl.add(key);
  }
  return { otlp, metricNames, logBodies, jsonl };
}

const CONTRACT = exportContract();

test("the export contract has the fields the reference content is built on", () => {
  for (const key of ["service.name", "host.name", "server.address", "vantio.program", "vantio.verified",
    "vantio.verification", "vantio.mediation", "vantio.no_host", "vantio.authority", "vantio.flag"]) {
    assert.ok(CONTRACT.otlp.has(key), key);
  }
  assert.deepEqual([...CONTRACT.logBodies].sort(), ["New destination", "Observed"]);
  for (const key of ["host", "system_hostname", "time", "verified", "mediation"]) assert.ok(CONTRACT.jsonl.has(key), key);
  // Origin and run completeness are not per-event export fields. The docs say so.
  for (const key of ["origin", "vantio.origin", "run_status"]) {
    assert.ok(!CONTRACT.otlp.has(key) && !CONTRACT.jsonl.has(key), key);
  }
});

// ---------------------------------------------------------------------------
// A small YAML reader for the subset the Collector configs use: block
// mappings, flow lists of plain words, quoted and plain scalars, comments.

function scalar(raw) {
  const text = raw.trim();
  if (/^".*"$/.test(text) || /^'.*'$/.test(text)) return text.slice(1, -1);
  if (/^\[.*\]$/.test(text)) {
    const inner = text.slice(1, -1).trim();
    return inner ? inner.split(",").map((part) => scalar(part)) : [];
  }
  if (text === "true" || text === "false") return text === "true";
  if (/^-?\d+$/.test(text)) return Number(text);
  return text;
}

export function parseYamlSubset(text) {
  const lines = [];
  text.split(/\r?\n/).forEach((line, index) => {
    if (/^\s*(#|$)/.test(line)) return;
    if (/\t/.test(line)) throw new Error(`line ${index + 1}: tab`);
    const content = line.replace(/\s+#.*$/, "").trimEnd();
    lines.push({ indent: line.length - line.trimStart().length, content: content.trim(), n: index + 1 });
  });
  let i = 0;
  function block(indent) {
    const out = {};
    while (i < lines.length && lines[i].indent === indent) {
      const { content, n } = lines[i];
      if (content.startsWith("- ")) throw new Error(`line ${n}: block lists are outside the subset`);
      const match = /^([^\s:][^:]*?):(?:\s+(.*))?$/.exec(content);
      if (!match) throw new Error(`line ${n}: not a mapping entry`);
      const [, key, value] = match;
      if (Object.hasOwn(out, key)) throw new Error(`line ${n}: duplicate key ${key}`);
      i += 1;
      if (value !== undefined && value !== "") {
        out[key] = scalar(value);
      } else if (i < lines.length && lines[i].indent > indent) {
        out[key] = block(lines[i].indent);
      } else {
        out[key] = null;
      }
    }
    if (i < lines.length && lines[i].indent > indent) throw new Error(`line ${lines[i].n}: bad indent`);
    return out;
  }
  const doc = block(0);
  if (i !== lines.length) throw new Error(`line ${lines[i].n}: bad indent`);
  return doc;
}

// ---------------------------------------------------------------------------
// Structural check of a Collector config, for the components used here.

const COMPONENTS = {
  receivers: { otlp: (c) => c && c.protocols && Object.keys(c.protocols).length > 0
    && Object.entries(c.protocols).every(([p, v]) => ["http", "grpc"].includes(p) && v && typeof v.endpoint === "string") },
  processors: { memory_limiter: (c) => c && c.check_interval && Number.isInteger(c.limit_mib), batch: () => true },
  exporters: {
    otlphttp: (c) => c && typeof c.endpoint === "string",
    splunk_hec: (c) => c && typeof c.endpoint === "string" && typeof c.token === "string",
    elasticsearch: (c) => c && typeof c.endpoint === "string",
  },
};
const SECRET_KEYS = ["token", "api_key", "password", "key_file_contents"];

export function checkCollector(config, { loopbackOnly = false } = {}) {
  const errors = [];
  const allowedTop = ["receivers", "processors", "exporters", "connectors", "extensions", "service"];
  for (const key of Object.keys(config)) if (!allowedTop.includes(key)) errors.push(`unknown top-level key ${key}`);
  const pipelines = config.service && config.service.pipelines;
  if (!pipelines || !Object.keys(pipelines).length) errors.push("no service.pipelines");
  const used = { receivers: new Set(), processors: new Set(), exporters: new Set() };
  for (const [name, pipe] of Object.entries(pipelines || {})) {
    if (!/^(traces|metrics|logs)(\/[\w-]+)?$/.test(name)) errors.push(`pipeline ${name}: unknown signal`);
    for (const section of ["receivers", "processors", "exporters"]) {
      const ids = (pipe && pipe[section]) || [];
      if (!Array.isArray(ids)) { errors.push(`pipeline ${name}: ${section} is not a list`); continue; }
      if (section !== "processors" && ids.length === 0) errors.push(`pipeline ${name}: no ${section}`);
      for (const id of ids) {
        used[section].add(id);
        if (!config[section] || !Object.hasOwn(config[section], id)) errors.push(`pipeline ${name}: ${section} ${id} is not defined`);
      }
    }
  }
  for (const section of ["receivers", "processors", "exporters"]) {
    for (const [id, body] of Object.entries(config[section] || {})) {
      const type = id.split("/")[0];
      const check = COMPONENTS[section][type];
      if (!check) errors.push(`${section} ${id}: component type ${type} is not one this reference uses`);
      else if (!check(body)) errors.push(`${section} ${id}: missing required settings`);
      if (!used[section].has(id)) errors.push(`${section} ${id}: defined and not used by a pipeline`);
      for (const key of SECRET_KEYS) {
        if (body && typeof body[key] === "string" && !/^\$\{env:[A-Z0-9_]+\}$/.test(body[key])) {
          errors.push(`${section} ${id}: ${key} must come from \${env:...}`);
        }
      }
    }
  }
  if (loopbackOnly) {
    for (const [proto, body] of Object.entries((config.receivers && config.receivers.otlp && config.receivers.otlp.protocols) || {})) {
      try {
        features.checkExportSinks(proto === "http" ? { otlp: `http://${body.endpoint}` } : { otlpGrpc: `grpc://${body.endpoint}` });
      } catch (err) {
        errors.push(`receivers otlp ${proto}: vantio export cannot send plaintext to ${body.endpoint} (${err.message})`);
      }
    }
  }
  return errors;
}

const agent = () => parseYamlSubset(read("otel-collector/agent.yaml"));
const gateway = () => parseYamlSubset(read("otel-collector/gateway.yaml"));

test("the agent Collector config is well formed and listens where vantio export can send", () => {
  assert.deepEqual(checkCollector(agent(), { loopbackOnly: true }), []);
  assert.deepEqual(Object.keys(agent().service.pipelines).sort(), ["logs", "metrics", "traces"]);
});

test("the gateway Collector config is well formed", () => {
  assert.deepEqual(checkCollector(gateway()), []);
  assert.deepEqual(gateway().exporters.splunk_hec.sourcetype, "vantio:optics");
});

test("negative: the Collector check catches a broken config", () => {
  const cases = [
    [(c) => { c.service.pipelines.logs.exporters.push("otlphttp/missing"); }, /otlphttp\/missing is not defined/],
    [(c) => { c.exporters["otlphttp/unused"] = { endpoint: "x" }; }, /defined and not used/],
    [(c) => { c.exporters.splunk_hec.token = "literal-token-value"; }, /token must come from/],
    [(c) => { c.receivers.otlp.protocols = {}; }, /missing required settings/],
    [(c) => { c.extra = {}; }, /unknown top-level key extra/],
    [(c) => { c.service.pipelines["spans"] = { receivers: ["otlp"], exporters: ["splunk_hec"] }; }, /unknown signal/],
  ];
  for (const [mutate, pattern] of cases) {
    const config = gateway();
    mutate(config);
    assert.match(checkCollector(config).join("\n"), pattern);
  }
  const remote = agent();
  remote.receivers.otlp.protocols.http.endpoint = "0.0.0.0:4318";
  assert.match(checkCollector(remote, { loopbackOnly: true }).join("\n"), /cannot send plaintext/);
});

test("negative: the YAML reader refuses what it does not understand", () => {
  assert.throws(() => parseYamlSubset("a:\n  - b\n"), /block lists/);
  assert.throws(() => parseYamlSubset("a: 1\na: 2\n"), /duplicate key/);
  assert.throws(() => parseYamlSubset("a:\n    b: 1\n  c: 2\n"), /bad indent/);
});

test("the YAML reader agrees with PyYAML on both configs, when PyYAML is installed", (t) => {
  const probe = spawnSync("python3", ["-I", "-c", "import yaml"], { encoding: "utf8" });
  if (probe.error || probe.status !== 0) {
    t.skip("python3 with PyYAML is not installed");
    return;
  }
  for (const rel of ["otel-collector/agent.yaml", "otel-collector/gateway.yaml"]) {
    const out = spawnSync("python3", ["-I", "-c", "import json,sys,yaml; print(json.dumps(yaml.safe_load(open(sys.argv[1]))))", path.join(DIR, rel)], { encoding: "utf8" });
    assert.equal(out.status, 0, out.stderr);
    assert.deepEqual(parseYamlSubset(read(rel)), JSON.parse(out.stdout), rel);
  }
});

function findOnPath(names) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    for (const name of names) {
      const file = path.join(dir, name);
      try {
        fs.accessSync(file, fs.constants.X_OK);
        return file;
      } catch {
        // not here
      }
    }
  }
  return null;
}

test("otelcol validate accepts both configs, when a Collector binary is installed", (t) => {
  const contrib = findOnPath(["otelcol-contrib"]);
  const core = contrib || findOnPath(["otelcol"]);
  if (!core) {
    t.skip("no otelcol or otelcol-contrib on PATH; the structural checks above ran instead");
    return;
  }
  const env = {
    ...process.env,
    OPTICS_GATEWAY_ENDPOINT: "https://gateway.example.internal:4318",
    OTLP_BACKEND_ENDPOINT: "https://otlp.example.internal:4318",
    LOKI_OTLP_ENDPOINT: "https://loki.example.internal:3100/otlp",
    SPLUNK_HEC_ENDPOINT: "https://splunk.example.internal:8088/services/collector",
    SPLUNK_HEC_TOKEN: "00000000-0000-0000-0000-000000000000",
    ELASTIC_ENDPOINT: "https://elastic.example.internal:9200",
    ELASTIC_API_KEY: "placeholder",
  };
  const files = contrib ? ["agent.yaml", "gateway.yaml"] : ["agent.yaml"];
  for (const name of files) {
    const out = spawnSync(core, ["validate", `--config=${path.join(DIR, "otel-collector", name)}`], { encoding: "utf8", env, timeout: 60000 });
    assert.equal(out.status, 0, `${name}: ${out.stdout}${out.stderr}`);
  }
});

// ---------------------------------------------------------------------------
// Field names in the Grafana, Splunk, and Elastic content.

const LOKI_NAMES = new Set([...CONTRACT.otlp].map((key) => key.replace(/\./g, "_")));

export function lokiFieldErrors(dashboard) {
  const errors = [];
  const exprs = [];
  const walk = (panels) => {
    for (const panel of panels || []) {
      for (const target of panel.targets || []) exprs.push([panel.title, target.expr]);
      walk(panel.panels);
    }
  };
  walk(dashboard.panels);
  if (!exprs.length) errors.push("no queries");
  for (const [title, expr] of exprs) {
    const names = new Set();
    for (const m of expr.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"/g)) names.add(m[1]);
    for (const m of expr.matchAll(/\bby\s*\(([^)]*)\)/g)) for (const n of m[1].split(",")) names.add(n.trim());
    for (const m of expr.matchAll(/\|=\s*"([^"]*)"/g)) {
      if (!CONTRACT.logBodies.has(m[1])) errors.push(`${title}: line filter "${m[1]}" is not an exported log body`);
    }
    for (const name of names) if (!LOKI_NAMES.has(name)) errors.push(`${title}: ${name} is not an exported field`);
    for (const m of expr.matchAll(/\{{2}\s*([A-Za-z_][A-Za-z0-9_]*)\s*\}{2}/g)) {
      if (!LOKI_NAMES.has(m[1])) errors.push(`${title}: legend ${m[1]} is not an exported field`);
    }
  }
  return errors;
}

const SPLUNK_NATIVE = { host: "host.name", _time: null, index: null, sourcetype: null };

export function splunkFieldErrors(conf) {
  const errors = [];
  const searches = [...conf.matchAll(/^search = (.+)$/gm)].map((m) => m[1]);
  if (!searches.length) errors.push("no searches");
  for (const search of searches) {
    const bare = search.replace(/"[^"]*"/g, '""');
    const defined = new Set([...bare.matchAll(/\bas\s+([A-Za-z_][\w]*)/g), ...bare.matchAll(/\beval\s+([A-Za-z_][\w]*)\s*=/g)].map((m) => m[1]));
    const refs = new Set();
    for (const m of bare.matchAll(/'([^']+)'/g)) refs.add(m[1]);
    for (const m of bare.replace(/'[^']*'/g, "").matchAll(/\b[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+\b/g)) refs.add(m[0]);
    for (const m of bare.matchAll(/\bby\s+([^|]+)/g)) for (const n of m[1].split(",")) refs.add(n.trim());
    for (const ref of refs) {
      if (CONTRACT.otlp.has(ref) || defined.has(ref)) continue;
      if (Object.hasOwn(SPLUNK_NATIVE, ref)) {
        const from = SPLUNK_NATIVE[ref];
        if (from && !CONTRACT.otlp.has(from)) errors.push(`${ref} maps from ${from}, which is not exported`);
        continue;
      }
      errors.push(`${ref} is not an exported field`);
    }
  }
  return errors;
}

const ESQL_NATIVE = new Set(["@timestamp", "body.text"]);

export function esqlFieldErrors(text) {
  const errors = [];
  const queries = text.split("\n").filter((line) => line.startsWith("FROM "));
  if (!queries.length) errors.push("no queries");
  for (const query of queries) {
    const bare = query.replace(/^FROM \S+/, "").replace(/"[^"]*"/g, '""');
    const defined = new Set([...bare.matchAll(/\b([a-z_][a-z0-9_]*)\s*=(?!=)/g)].map((m) => m[1]));
    for (const m of bare.matchAll(/@?[a-z][a-z0-9_]*(?:\.[a-z0-9_]+)+|@timestamp/g)) {
      const ref = m[0];
      if (ESQL_NATIVE.has(ref)) continue;
      const attr = /^(?:resource\.)?attributes\.(.+)$/.exec(ref);
      if (!attr) errors.push(`${ref} is neither an attributes.* field nor a native field`);
      else if (!CONTRACT.otlp.has(attr[1])) errors.push(`${ref}: ${attr[1]} is not an exported field`);
    }
    for (const m of bare.matchAll(/\bBY\s+([^|]+)/g)) {
      for (const n of m[1].split(",").map((s) => s.trim())) {
        if (!n.includes(".") && !defined.has(n)) errors.push(`${n} is not defined in the query`);
      }
    }
    for (const m of query.matchAll(/body\.text == "([^"]*)"/g)) {
      if (!CONTRACT.logBodies.has(m[1])) errors.push(`body "${m[1]}" is not an exported log body`);
    }
  }
  return errors;
}

export function pipelineFieldErrors(pipeline) {
  const errors = [];
  const created = new Set();
  const reads = [];
  for (const step of pipeline.processors || []) {
    const [type, body] = Object.entries(step)[0];
    if (type === "json") {
      if (body.target_field !== "vantio_optics") errors.push("json processor must write vantio_optics");
      continue;
    }
    if (type === "set" && typeof body.field === "string" && body.field.startsWith("vantio_optics.")) created.add(body.field.slice(14));
    for (const key of ["field", "copy_from"]) {
      if (typeof body[key] === "string" && body[key].startsWith("vantio_optics.") && !(type === "set" && key === "field")) reads.push(body[key].slice(14));
    }
    if (typeof body.if === "string") for (const m of body.if.matchAll(/ctx\.vantio_optics\??\.([a-z_]+)/g)) reads.push(m[1]);
  }
  for (const name of reads) if (!CONTRACT.jsonl.has(name)) errors.push(`vantio_optics.${name} is not an exported JSON key`);
  for (const name of created) if (CONTRACT.jsonl.has(name)) errors.push(`vantio_optics.${name} overwrites an exported key`);
  return errors;
}

const dashboard = () => JSON.parse(read("grafana/optics-across-machines.json"));
const pipeline = () => JSON.parse(read("elastic/ingest-pipeline.json"));

test("every Grafana query field is an exported field", () => {
  assert.deepEqual(lokiFieldErrors(dashboard()), []);
});

test("the Grafana dashboard covers destinations, calls per host, verified=false share, and completeness", () => {
  const titles = [];
  const walk = (panels) => { for (const p of panels || []) { titles.push(p.title); walk(p.panels); } };
  walk(dashboard().panels);
  for (const title of ["Calls per host", "Destinations", "Share of calls marked verified=false", "Completeness and origin", "How each call was seen", "Calls with no known host"]) {
    assert.ok(titles.includes(title), title);
  }
  const ids = dashboard().panels.map((p) => p.id);
  assert.equal(new Set(ids).size, ids.length, "panel ids are unique");
});

test("every Splunk saved-search field is an exported field", () => {
  assert.deepEqual(splunkFieldErrors(read("splunk/savedsearches.conf")), []);
});

test("every Elastic ES|QL field is an exported field", () => {
  assert.deepEqual(esqlFieldErrors(read("elastic/queries.esql")), []);
});

test("every Elastic ingest-pipeline field is an exported JSON key", () => {
  assert.deepEqual(pipelineFieldErrors(pipeline()), []);
});

test("negative: a field the export does not send is caught in each format", () => {
  const dash = dashboard();
  dash.panels[1].targets[0].expr = 'sum by (gen_ai_usage_input_tokens) (count_over_time({service_name="vantio.optics"} | vantio_origin="real" [$__range]))';
  const lokiErrors = lokiFieldErrors(dash).join("\n");
  assert.match(lokiErrors, /gen_ai_usage_input_tokens is not an exported field/);
  assert.match(lokiErrors, /vantio_origin is not an exported field/);
  const bodyDash = dashboard();
  bodyDash.panels[1].targets[0].expr = 'count_over_time({service_name="vantio.optics"} |= "Blocked" [5m])';
  assert.match(lokiFieldErrors(bodyDash).join("\n"), /"Blocked" is not an exported log body/);

  const conf = read("splunk/savedsearches.conf").replace("by host, vantio.program", "by host, vantio.origin");
  assert.match(splunkFieldErrors(conf).join("\n"), /vantio\.origin is not an exported field/);
  assert.match(splunkFieldErrors("search = index=x | where 'vantio.prompt'=\"a\"").join("\n"), /vantio\.prompt is not an exported field/);

  const esql = read("elastic/queries.esql").replace("attributes.vantio.mediation", "attributes.vantio.run_status");
  assert.match(esqlFieldErrors(esql).join("\n"), /vantio\.run_status is not an exported field/);
  assert.match(esqlFieldErrors("FROM x | STATS c = COUNT(*) BY server.address").join("\n"), /neither an attributes/);

  const pipe = pipeline();
  pipe.processors[1].date.field = "vantio_optics.timestamp";
  assert.match(pipelineFieldErrors(pipe).join("\n"), /vantio_optics\.timestamp is not an exported JSON key/);
  const clobber = pipeline();
  clobber.processors[2].set.field = "vantio_optics.host";
  assert.match(pipelineFieldErrors(clobber).join("\n"), /overwrites an exported key/);
});

// ---------------------------------------------------------------------------
// Labels and wording.

function integrationFiles() {
  const out = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push(path.relative(DIR, full));
    }
  };
  walk(DIR);
  return out.sort();
}

const BACKEND_WORDS = {
  "grafana.md": /Grafana/, "grafana/optics-across-machines.json": /Grafana/,
  "splunk.md": /Splunk/, "splunk/savedsearches.conf": /Splunk/,
  "elastic.md": /Elasticsearch/, "elastic/queries.esql": /Elasticsearch/, "elastic/ingest-pipeline.json": /Elasticsearch/,
  "otel-collector/agent.yaml": /OpenTelemetry Collector/, "otel-collector/gateway.yaml": /OpenTelemetry Collector/,
  "README.md": /Grafana, Loki, Splunk, or Elasticsearch/,
};

export function labelErrors(rel, text) {
  const errors = [];
  const head = text.split("\n").slice(0, 6).join("\n");
  if (!/Roadmap/.test(head)) errors.push(`${rel}: no Roadmap label near the top`);
  if (!/[Nn]ot (been )?run (it |these [a-z ]+|this [a-z]+ )?against a real/.test(text)) errors.push(`${rel}: does not say it was not run against a real backend`);
  else if (BACKEND_WORDS[rel] && !BACKEND_WORDS[rel].test(text.split("\n").slice(0, 8).join("\n"))) errors.push(`${rel}: does not name the backend it was not run against`);
  for (const word of [/\bblock(s|ed|ing)?\b/i, /\benforc/i, /\bwithh(o|e)ld/i, /\bPhantom Engine\b/i, /\bprevent/i]) {
    if (word.test(text)) errors.push(`${rel}: uses ${word}`);
  }
  return errors;
}

test("every integration file is labelled Roadmap, says it was not run against the real backend, and stays observe-only", () => {
  const files = integrationFiles();
  assert.deepEqual(files, Object.keys(BACKEND_WORDS).sort());
  const errors = files.flatMap((rel) => labelErrors(rel, read(rel)));
  assert.deepEqual(errors, []);
});

test("negative: a page without the Roadmap label or with enforcement wording fails", () => {
  const page = read("splunk.md");
  assert.match(labelErrors("splunk.md", page.replace("**Roadmap.**", "**Preview.**")).join("\n"), /no Roadmap label/);
  assert.match(labelErrors("splunk.md", page.replace(/has not run these searches against a real Splunk/, "ran these searches")).join("\n"), /not run against/);
  assert.match(labelErrors("splunk.md", `${page}\nThis search blocks new destinations.\n`).join("\n"), /block/);
});

test("integration files carry no prompt, completion, or body capture fields", () => {
  for (const rel of integrationFiles()) {
    assert.doesNotMatch(read(rel), /gen_ai\.(input|output)\.messages|gen_ai\.prompt|gen_ai\.completion/, rel);
  }
});
