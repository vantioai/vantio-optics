// VAN-643 (Contract A), folded with VAN-541 and VAN-542 (Roadmap preview).
// `vantio policy suggest` compiles Optics run files from several
// environments into ONE unsigned document,
// vantio.optics.observed_policy_manifest.v1, with a source label on every
// entry. It is not a Phantom Engine policy and nothing reads it as a rule.
//
// CLI tests go through the real `vantio` entry point with a temporary HOME.
// Field rules are also checked on the module's own validator.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const MODULE_PATH = join(__dirname, "..", "bin", "policy-suggest.cjs");
const SCHEMA_PATH = join(__dirname, "..", "schemas", "run-record.v3.json");
const suggest = require(MODULE_PATH);

// Patterns, not real images.
const IMAGE = `sha256:${"0123456789abcdef".repeat(4)}`;
const OTHER_IMAGE = `sha256:${"fedcba9876543210".repeat(4)}`;
const REQUIRED_GAPS = [
  "socket_sampling_20ms_short_connections",
  "single_writer_pid",
  "no_file_open_sensor",
  "no_dns_observation",
  "no_browser_observation",
];

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), `van643-${prefix}-`));
}

function runCli(args, home) {
  const env = { ...process.env, HOME: home, VANTIO_TELEMETRY: "0", VANTIO_TELEMETRY_DISABLED: "1" };
  delete env.VANTIO_HOME;
  const r = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8", env, timeout: 20000 });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function call(hostname, extra = {}) {
  return { hostname, provider: "other", action: "OBSERVED", mediation: "node_https", ts: "2026-12-05T00:00:00Z", method: "POST", scheme: "https", path: "/v1/x", bytes: 10, ...extra };
}

// A schema v3 record that matches schemas/run-record.v3.json, origin real.
function runLog(traceId, calls, extra = {}) {
  const hosts = [...new Set(calls.map((c) => c.hostname).filter(Boolean))];
  return {
    vantio_run_log: "1",
    schema_version: 3,
    plane: "optics",
    data_note: "metadata only",
    trace_id: traceId,
    program: "agent",
    system_hostname: "host",
    started_at: "2026-12-05T00:00:00Z",
    generated_at: "2026-12-05T00:00:01Z",
    duration_ms: 1000,
    cli_version: "0.0.0-test",
    origin: "real",
    truncated: false,
    calls,
    summary: { total_calls: calls.length, total_bytes: 0, calls_without_host: 0, hosts },
    residual: { note: "none" },
    ...extra,
  };
}

function writeRuns(dir, logs) {
  mkdirSync(dir, { recursive: true });
  for (const log of logs) writeFileSync(join(dir, `${log.trace_id}.json`), JSON.stringify(log));
  return dir;
}

function suggestJson(args, home) {
  const r = runCli(["policy", "suggest", ...args], home);
  let json = null;
  if (r.stdout) json = JSON.parse(r.stdout);
  return { ...r, json };
}

function rowFor(json, host) {
  return json.entries.find((o) => o.key.class === "reach" && o.key.host === host);
}

function inHome(prefix, fn) {
  const home = tmp(prefix);
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}

function validManifest() {
  return inHome("valid", (home) => {
    const runs = writeRuns(join(home, "staging"), [runLog("0xv1", [call("api.example.test", { port: 443 })])]);
    const r = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
    assert.equal(r.code, 0, r.stderr);
    return r.json;
  });
}

describe("Contract A fields (vantio.optics.observed_policy_manifest.v1)", () => {
  test("a manifest carries the schema id and every flag false", () => {
    const m = validManifest();
    assert.equal(m.schema, "vantio.optics.observed_policy_manifest.v1");
    assert.equal(m.pe_loadable, false);
    assert.equal(m.auto_promote, false);
    assert.equal(m.auto_enforce_from_observation, false);
    assert.equal(m.signed, false);
    assert.equal(m.complete_allow_list, false);
    assert.equal(m.live_enforcement, "NOT_PROVEN");
    assert.equal(m.status, "roadmap-preview");
    assert.deepEqual(suggest.manifestProblems(m), []);
  });

  test("the validator refuses a wrong schema id and any flag that is not false", () => {
    const m = validManifest();
    const cases = [
      ["schema", "vantio.optics.observed_policy_manifest.v2", /schema must be/],
      ["schema", "vantio.ai/v1alpha1", /schema must be/],
      ["pe_loadable", true, /pe_loadable must be false/],
      ["pe_loadable", undefined, /pe_loadable must be false/],
      ["auto_promote", true, /auto_promote must be false/],
      ["auto_promote", "false", /auto_promote must be false/],
      ["auto_enforce_from_observation", true, /auto_enforce_from_observation must be false/],
      ["signed", true, /signed must be false/],
      ["complete_allow_list", true, /complete_allow_list must be false/],
      ["live_enforcement", "PROVEN", /live_enforcement must be NOT_PROVEN/],
    ];
    for (const [field, value, re] of cases) {
      const bad = structuredClone(m);
      if (value === undefined) delete bad[field]; else bad[field] = value;
      assert.match(suggest.manifestProblems(bad).join("; "), re, `${field}=${String(value)}`);
    }
    // Every flag flipped at once: each one is named.
    const all = { ...structuredClone(m), pe_loadable: true, auto_promote: true, auto_enforce_from_observation: true };
    assert.equal(suggest.manifestProblems(all).length, 3);
  });

  test("the manifest records the catalog path and the HMAC path it read; an empty one fails", () => {
    const m = validManifest();
    assert.equal(m.read.catalog_path, "@vantio/cli/bin/llm-hosts.cjs");
    assert.ok(existsSync(join(__dirname, "..", "bin", "llm-hosts.cjs")), "the recorded catalog is the module read");
    assert.equal(m.read.hmac_path, "$VANTIO_HOME/mcp-observations.jsonl");
    assert.equal(m.read.hmac_file, "absent");
    assert.equal(m.read.hmac_records, 0);
    assert.doesNotMatch(JSON.stringify(m.read), /\/home\/|\/root\/|\/Users\//, "no home folder is written");
    for (const field of ["catalog_path", "hmac_path"]) {
      for (const value of ["", "   ", undefined, null]) {
        const bad = structuredClone(m);
        if (value === undefined) delete bad.read[field]; else bad.read[field] = value;
        assert.match(suggest.manifestProblems(bad).join("; "), new RegExp(`read\\.${field} must not be empty`), `${field}=${JSON.stringify(value)}`);
      }
    }
    const noRead = structuredClone(m);
    delete noRead.read;
    assert.equal(suggest.manifestProblems(noRead).filter((p) => /must not be empty/.test(p)).length, 2);
  });

  test("the command refuses to write a manifest when a read path is empty", () => {
    for (const io of [{ catalogPath: "" }, { hmacPath: "" }]) {
      inHome("emptypath", (home) => {
        const runs = writeRuns(join(home, "staging"), [runLog("0xp1", [call("api.example.test")])]);
        const out = { text: "", err: "" };
        const code = suggest.policyCommand(
          ["suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging"],
          { stdout: { write: (t) => { out.text += t; } }, stderr: { write: (t) => { out.err += t; } }, home, ...io },
        );
        assert.equal(code, 1, JSON.stringify(io));
        assert.equal(out.text, "", "no manifest");
        assert.match(out.err, /MANIFEST_REFUSED: .*must not be empty/);
      });
    }
  });

  test("gaps[] is mandatory, non-empty and names every known gap; missing, empty or short gaps fail", () => {
    const m = validManifest();
    const ids = m.gaps.map((g) => g.id);
    for (const id of REQUIRED_GAPS) assert.ok(ids.includes(id), id);
    for (const g of m.gaps) assert.ok(typeof g.detail === "string" && g.detail.length > 0, g.id);
    const missing = structuredClone(m);
    delete missing.gaps;
    assert.match(suggest.manifestProblems(missing).join("; "), /gaps is missing/);
    const empty = { ...structuredClone(m), gaps: [] };
    assert.match(suggest.manifestProblems(empty).join("; "), /gaps is empty/);
    const token = { ...structuredClone(m), gaps: [{ id: "x" }] };
    assert.match(suggest.manifestProblems(token).join("; "), /gaps is missing socket_sampling_20ms_short_connections/);
    for (const id of REQUIRED_GAPS) {
      const short = { ...structuredClone(m), gaps: m.gaps.filter((g) => g.id !== id) };
      assert.match(suggest.manifestProblems(short).join("; "), new RegExp(id), id);
    }
    const noId = { ...structuredClone(m), gaps: [...m.gaps, { detail: "no id" }] };
    assert.match(suggest.manifestProblems(noId).join("; "), /without an id/);
  });

  test("forbidden payload keys come from the run record's own rule and are listed in the manifest", () => {
    const schema = JSON.parse(readFileSync(SCHEMA_PATH, "utf8"));
    // The observation surface the list is named from.
    assert.match(schema.description, /Metadata only: never prompts, completions, bodies or header values/);
    for (const key of ["prompt", "completion", "body", "headers", "query_string", "url", "authorization", "api_key"]) {
      assert.ok(suggest.FORBIDDEN_PAYLOAD_KEYS.includes(key), key);
    }
    // None of them is a field the run record schema defines.
    const defined = new Set([...Object.keys(schema.properties), ...Object.keys(schema.$defs.call.properties), ...Object.keys(schema.$defs.summary.properties)]);
    for (const key of suggest.FORBIDDEN_PAYLOAD_KEYS) assert.equal(defined.has(key), false, `${key} is a schema field`);
    const m = validManifest();
    assert.deepEqual(m.forbidden_payload_keys, [...suggest.FORBIDDEN_PAYLOAD_KEYS]);
    const noList = { ...structuredClone(m), forbidden_payload_keys: [] };
    assert.match(suggest.manifestProblems(noList).join("; "), /forbidden_payload_keys must not be empty/);
  });

  test("negative: a manifest that carries any forbidden payload key fails, at any depth", () => {
    const m = validManifest();
    for (const key of suggest.FORBIDDEN_PAYLOAD_KEYS) {
      const top = { ...structuredClone(m), [key]: "x" };
      assert.match(suggest.manifestProblems(top).join("; "), new RegExp(`forbidden payload key '${key}'`), key);
      const deep = structuredClone(m);
      deep.entries[0][key] = "x";
      assert.match(suggest.manifestProblems(deep).join("; "), new RegExp(`at \\$\\.entries\\[0\\]\\.${key}`), key);
    }
    const dashed = structuredClone(m);
    dashed.entries[0]["Request-Body"] = "x";
    assert.match(suggest.manifestProblems(dashed).join("; "), /forbidden payload key 'Request-Body'/);
  });

  test("negative: a manifest that carries a policy or signature key fails; the real one has none", () => {
    const m = validManifest();
    for (const key of suggest.FORBIDDEN_MANIFEST_KEYS) {
      const bad = { ...structuredClone(m), [key]: {} };
      assert.match(suggest.manifestProblems(bad).join("; "), new RegExp(`policy key '${key}'`), key);
    }
    const text = JSON.stringify(m);
    assert.doesNotMatch(text, /"(apiVersion|kind|spec|allow|deny|rules|signature|envelope)"\s*:/);
  });
});

describe("Contract A refusals (failUnreadable, forbidden keys, sign)", () => {
  test("negative: a run file with a forbidden payload key is refused and no manifest is written", () => {
    for (const [where, mutate] of [
      ["call", (log) => { log.calls[0].prompt = "hello"; }],
      ["top", (log) => { log.headers = { a: "b" }; }],
      ["nested", (log) => { log.calls[0].meta = { response_body: "x" }; }],
      ["case", (log) => { log.calls[0].URL = "https://api.example.test/?k=v"; }],
    ]) {
      inHome("forbid", (home) => {
        const log = runLog("0xfk", [call("api.example.test")]);
        mutate(log);
        const runs = writeRuns(join(home, "staging"), [log]);
        const out = join(home, "manifest.json");
        const r = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", out], home);
        assert.equal(r.code, 1, where);
        assert.match(r.stderr, /FORBIDDEN_PAYLOAD_KEY/, where);
        assert.equal(r.stdout, "", where);
        assert.equal(existsSync(out), false, where);
        assert.doesNotMatch(r.stderr, /hello|k=v/, "the value is never echoed");
      });
    }
  });

  test("failUnreadable: broken JSON, a symlink, a FIFO, an unreadable file, or an invalid/newer record stops with no manifest", () => {
    const cases = [
      ["broken", (runs) => writeFileSync(join(runs, "broken.json"), "{not json"), /broken\.json/],
      ["symlink", (runs, home) => {
        const outside = join(home, "outside.json");
        writeFileSync(outside, JSON.stringify(runLog("0xo9", [call("linked.example.test")])));
        symlinkSync(outside, join(runs, "linked.json"));
      }, /linked\.json: is a symbolic link/],
      ["fifo", (runs) => spawnSync("mkfifo", [join(runs, "pipe.json")]), /pipe\.json: is not a regular file/],
      ["invalid", (runs) => writeFileSync(join(runs, "bad.json"), JSON.stringify({ ...runLog("0xbad", []), plane: "other" })), /bad\.json: does not match/],
      ["newer", (runs) => writeFileSync(join(runs, "new.json"), JSON.stringify({ ...runLog("0xnew", []), schema_version: 4 })), /new\.json: schema_version 4 is newer/],
    ];
    if (process.getuid && process.getuid() !== 0) {
      cases.push(["mode000", (runs) => { const p = join(runs, "locked.json"); writeFileSync(p, "{}"); chmodSync(p, 0); }, /locked\.json/]);
    }
    for (const [name, setup, re] of cases) {
      inHome(`unread-${name}`, (home) => {
        const runs = writeRuns(join(home, "staging"), [runLog("0xgood", [call("good.example.test")])]);
        const made = setup(runs, home);
        if (name === "fifo" && made.status !== 0) return;
        const out = join(home, "manifest.json");
        const r = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", out], home);
        assert.equal(r.code, 1, `${name}: ${r.stderr}`);
        assert.match(r.stderr, /UNREADABLE: could not read/, name);
        assert.match(r.stderr, re, name);
        assert.equal(r.stdout, "", name);
        assert.equal(existsSync(out), false, name);
      });
    }
  });

  test("failUnreadable: --from a missing file or a file that is not a run log stops with no manifest", () => {
    inHome("from", (home) => {
      const other = join(home, "other.json");
      writeFileSync(other, JSON.stringify({ not: "a run" }));
      for (const path of [join(home, "missing.json"), other]) {
        const r = runCli(["policy", "suggest", "--target-environment", "staging", "--from", path, "--environment", "staging"], home);
        assert.equal(r.code, 1, path);
        assert.match(r.stderr, /UNREADABLE/);
        assert.equal(r.stdout, "");
      }
    });
  });

  test("failUnreadable: an HMAC file that is a symlink or has a broken line stops with no manifest; a good one is read and counted", () => {
    inHome("hmac", (home) => {
      const runs = writeRuns(join(home, "staging"), [runLog("0xh1", [call("api.example.test")])]);
      const args = ["--target-environment", "staging", "--runs", runs, "--environment", "staging"];
      const hmacFile = join(home, ".vantio", "mcp-observations.jsonl");
      mkdirSync(dirname(hmacFile), { recursive: true });
      writeFileSync(hmacFile, `${JSON.stringify({ schema: "vantio.mcp_observation.v1", tool_hmac: "ab".repeat(32) })}\n${JSON.stringify({ schema: "vantio.mcp_observation.v1" })}\n`);
      const ok = suggestJson(args, home);
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(ok.json.read.hmac_file, "read");
      assert.equal(ok.json.read.hmac_records, 1);
      assert.doesNotMatch(ok.stdout, /abab/, "no HMAC value is copied");

      writeFileSync(hmacFile, "{broken\n");
      const broken = runCli(["policy", "suggest", ...args], home);
      assert.equal(broken.code, 1);
      assert.match(broken.stderr, /UNREADABLE: could not read \$VANTIO_HOME\/mcp-observations\.jsonl: line 1/);
      assert.equal(broken.stdout, "");

      rmSync(hmacFile);
      const target = join(home, "elsewhere.jsonl");
      writeFileSync(target, "");
      symlinkSync(target, hmacFile);
      const linked = runCli(["policy", "suggest", ...args], home);
      assert.equal(linked.code, 1);
      assert.match(linked.stderr, /symbolic link/);
      assert.equal(linked.stdout, "");
    });
  });

  test("--sign and other signing requests exit 1 and write nothing", () => {
    inHome("sign", (home) => {
      const runs = writeRuns(join(home, "staging"), [runLog("0xs3", [call("api.example.test")])]);
      const outDir = join(home, "out");
      mkdirSync(outDir);
      const cases = [
        ["--sign"], ["--sign=true"], ["--signature", "x"], ["--envelope"], ["--private-key", "k"], ["--activate"],
        ["--out", join(outDir, "policy.signed.json")], ["--out", join(outDir, "policy.sig")],
      ];
      for (const extra of cases) {
        const r = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", join(outDir, "manifest.json"), ...extra], home);
        assert.equal(r.code, 1, extra.join(" "));
        assert.match(r.stderr, /SUGGEST_REFUSES_SIGN/, extra.join(" "));
        assert.equal(r.stdout, "", extra.join(" "));
        assert.deepEqual(readdirSync(outDir), [], extra.join(" "));
      }
    });
  });

  test("an --out path that is a symlink is refused and its target is untouched; a plain path gets the manifest", () => {
    inHome("out", (home) => {
      const runs = writeRuns(join(home, "staging"), [runLog("0xs4", [call("api.example.test")])]);
      const target = join(home, "victim.txt");
      writeFileSync(target, "keep\n");
      const link = join(home, "manifest.json");
      symlinkSync(target, link);
      const base = ["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging"];
      const r = runCli([...base, "--out", link], home);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /symbolic link/);
      assert.equal(readFileSync(target, "utf8"), "keep\n");
      const plain = join(home, "plain.json");
      const ok = runCli([...base, "--out", plain], home);
      assert.equal(ok.code, 0, ok.stderr);
      assert.equal(JSON.parse(readFileSync(plain, "utf8")).schema, "vantio.optics.observed_policy_manifest.v1");
    });
  });

  test("an unknown environment label or a bad image is refused and nothing is written", () => {
    inHome("env", (home) => {
      const runs = writeRuns(join(home, "prod"), [runLog("0xg1", [call("api.example.test")])]);
      const r = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "production"], home);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /ENVIRONMENT_REFUSED/);
      assert.equal(r.stdout, "");
      const t = runCli(["policy", "suggest", "--target-environment", "prod", "--runs", runs, "--environment", "staging"], home);
      assert.equal(t.code, 1);
      assert.match(t.stderr, /ENVIRONMENT_REFUSED/);
      const img = runCli(["policy", "suggest", "--target-environment", "staging", "--image", "sha256:abc", "--runs", runs, "--environment", "staging"], home);
      assert.equal(img.code, 1);
      assert.match(img.stderr, /IMAGE_REFUSED/);
    });
  });
});

describe("policy suggest merges environments into the Contract A manifest (VAN-541, VAN-542)", () => {
  test("help says Roadmap preview, unsigned, not a policy, and names the flags and read paths", () => {
    inHome("help", (home) => {
      const top = runCli(["--help"], home);
      assert.equal(top.code, 0);
      assert.match(top.stdout, /vantio policy suggest\s+\(Roadmap preview\)/);
      const help = runCli(["policy", "suggest", "--help"], home);
      assert.equal(help.code, 0);
      for (const re of [/Roadmap preview/, /UNSIGNED/, /vantio\.optics\.observed_policy_manifest\.v1/, /pe_loadable: false/, /auto_promote: false/, /auto_enforce_from_observation: false/, /NOT_PROVEN/, /not a complete allow list/, /llm-hosts\.cjs/, /mcp-observations\.jsonl/]) {
        assert.match(help.stdout, re);
      }
      assert.doesNotMatch(help.stdout, /\b(blocks|enforces|is enforced|protected)\b/i);
    });
  });

  test("an empty run folder gives a manifest with no entries and no default provider host", () => {
    inHome("empty", (home) => {
      mkdirSync(join(home, ".vantio", "runs"), { recursive: true });
      const { code, json, stderr, stdout } = suggestJson(["--target-environment", "staging", "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      assert.deepEqual(json.entries, []);
      assert.equal(json.read.runs[0].source, "~/.vantio/runs");
      assert.ok(json.gaps.length > 0, "gaps stay non-empty on an empty run");
      assert.doesNotMatch(stdout, /openai|anthropic/i);
    });
  });

  test("hosts and methods come from calls; no port is invented; the catalog label is set", () => {
    inHome("hosts", (home) => {
      const runs = writeRuns(join(home, "staging"), [
        runLog("0xaaa1", [call("API.Example.test", { method: "post" }), call("api.example.test", { method: "GET" }), call("api.openai.com", { port: 443 })]),
      ]);
      const { code, json, stderr } = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      const api = rowFor(json, "api.example.test");
      assert.deepEqual(api.methods, ["GET", "POST"]);
      assert.equal(api.key.port, "absent");
      assert.equal(api.status, "draft-candidate-port-absent");
      assert.equal(api.catalog, "not-in-catalog");
      const provider = rowFor(json, "api.openai.com");
      assert.equal(provider.catalog, "provider-catalog");
      assert.equal(provider.status, "draft-candidate");
      assert.doesNotMatch(JSON.stringify(json), /\/v1\/x/, "no call path is copied");
    });
  });

  test("every entry carries its source labels: environments plus environment and trace id per run", () => {
    inHome("merge", (home) => {
      const staging = writeRuns(join(home, "staging"), [runLog("0xs1", [call("api.example.test")], { program: "/usr/local/bin/node" })]);
      const ci = writeRuns(join(home, "ci"), [runLog("0xc1", [call("api.example.test"), call("ci-only.example.test")])]);
      const dev = writeRuns(join(home, "dev"), [runLog("0xd1", [call("registry.example.test")], { program: "node" })]);
      const { code, json, stderr } = suggestJson([
        "--name", "node-coding-agent", "--target-environment", "staging", "--image", IMAGE,
        "--runs", staging, "--environment", "staging",
        "--runs", ci, "--environment", "ci", "--run-image", IMAGE,
        "--runs", dev, "--environment", "dev",
      ], home);
      assert.equal(code, 0, stderr);
      assert.equal(json.name, "node-coding-agent");
      assert.deepEqual(json.read.runs.map((r) => [r.environment, r.run_image, r.run_files]), [["staging", "unbound", 1], ["ci", IMAGE, 1], ["dev", "unbound", 1]]);

      const api = rowFor(json, "api.example.test");
      assert.deepEqual(api.environments, ["ci", "staging"]);
      assert.deepEqual(api.observed_in, [{ environment: "ci", trace_id: "0xc1" }, { environment: "staging", trace_id: "0xs1" }]);
      assert.equal(api.image, IMAGE);
      assert.equal(api.status, "draft-candidate-port-absent");

      const ciOnly = rowFor(json, "ci-only.example.test");
      assert.deepEqual(ciOnly.observed_in, [{ environment: "ci", trace_id: "0xc1" }]);
      assert.equal(ciOnly.status, "draft-candidate-port-absent", "ci on the same digest is a candidate");

      const devOnly = rowFor(json, "registry.example.test");
      assert.deepEqual(devOnly.environments, ["dev"]);
      assert.equal(devOnly.status, "unreviewed");
      assert.match(devOnly.reason, /target environment staging did not see it/);

      const exe = json.entries.find((o) => o.key.class === "executable" && o.key.path === "/usr/local/bin/node");
      assert.equal(exe.status, "draft-candidate");
      const base = json.entries.find((o) => o.key.class === "executable" && o.key.name === "node");
      assert.equal(base.status, "unreviewed");
      assert.match(base.reason, /basename only/);
      // Candidates are marked, never promoted: the flags stay false.
      assert.equal(json.auto_promote, false);
      assert.equal(json.pe_loadable, false);
    });
  });

  test("negative: a dev-only host is not a candidate, and a ci entry on a different or missing digest is not either", () => {
    inHome("neg", (home) => {
      const ci = writeRuns(join(home, "ci"), [runLog("0xc2", [call("api.example.test", { port: 443 })], { program: "/usr/bin/git" })]);
      const dev = writeRuns(join(home, "dev"), [runLog("0xd2", [call("dev-tool.example.test", { port: 443 })], { program: "/usr/bin/gdb" })]);
      const base = ["--target-environment", "staging", "--runs", ci, "--environment", "ci", "--run-image", OTHER_IMAGE, "--runs", dev, "--environment", "dev"];
      const candidates = (json) => json.entries.filter((e) => e.status.startsWith("draft-candidate"));

      const mismatch = suggestJson([...base, "--image", IMAGE], home);
      assert.equal(mismatch.code, 0, mismatch.stderr);
      assert.deepEqual(candidates(mismatch.json), []);
      assert.match(rowFor(mismatch.json, "api.example.test").reason, /ci did not see it on --image/);
      assert.equal(rowFor(mismatch.json, "dev-tool.example.test").status, "unreviewed");
      assert.equal(mismatch.json.entries.length, 4, "every entry stays visible");

      assert.deepEqual(candidates(suggestJson(base, home).json), [], "no --image");
      const unbound = suggestJson(["--target-environment", "staging", "--image", IMAGE, "--runs", ci, "--environment", "ci"], home);
      assert.deepEqual(candidates(unbound.json), [], "unbound ci run");

      // Matching digest: the same ci entries become candidates, so the negatives are the digest.
      const match = suggestJson(["--target-environment", "staging", "--image", IMAGE, "--runs", ci, "--environment", "ci", "--run-image", IMAGE], home);
      assert.deepEqual(candidates(match.json).map((e) => e.key.host || e.key.path).sort(), ["/usr/bin/git", "api.example.test"]);
    });
  });

  test("negative: demo or unknown-origin records, the demo host and non-OBSERVED calls are never candidates", () => {
    inHome("demo", (home) => {
      const runs = writeRuns(join(home, "staging"), [
        runLog("0xe1", [call("optics-demo.invalid", { port: 443 }), call("other-action.example.test", { port: 443, action: "ERROR" })]),
        runLog("0xe2", [call("demo-origin.example.test", { port: 443 })], { origin: "demo" }),
        { vantio_run_log: "1", schema_version: 2, trace_id: "0xe3", calls: [call("old.example.test", { port: 443 })] },
      ]);
      const { code, json, stderr } = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      assert.equal(rowFor(json, "optics-demo.invalid").status, "unreviewed");
      assert.match(rowFor(json, "demo-origin.example.test").reason, /run origin is demo, not real/);
      assert.match(rowFor(json, "old.example.test").reason, /run origin is unknown, not real/);
      assert.equal(rowFor(json, "other-action.example.test"), undefined);
      assert.equal(json.counts.calls_ignored_not_observed, 1);
      assert.equal(json.counts.run_files_not_real_origin, 2);
    });
  });

  // VAN-541 limits (Zach, 2026-12-05). One negative test per limit not covered above.
  test("limit: under strace it opens only run files, the runs folder and the HMAC file under HOME, and opens no socket", (t) => {
    if (spawnSync("strace", ["-V"]).status !== 0) { t.skip("strace not on PATH"); return; }
    inHome("trace", (home) => {
      const vantio = join(home, ".vantio");
      writeRuns(join(vantio, "runs"), [runLog("0xt1", [call("api.example.test", { port: 443 })])]);
      writeFileSync(join(vantio, "runs", "notes.txt"), "not a run file\n");
      writeFileSync(join(vantio, "config.json"), JSON.stringify({ apiKey: "placeholder" }));
      writeFileSync(join(vantio, "seen-destinations.json"), "{}");
      writeFileSync(join(vantio, "mcp-observations.jsonl"), `${JSON.stringify({ tool_hmac: "ab" })}\n`);
      const log = join(home, "strace.txt");
      const env = { ...process.env, HOME: home, VANTIO_TELEMETRY: "0", VANTIO_TELEMETRY_DISABLED: "1" };
      delete env.VANTIO_HOME;
      const r = spawnSync("strace", ["-f", "-qq", "-e", "trace=open,openat,socket,connect", "-o", log, process.execPath, CLI_PATH,
        "policy", "suggest", "--target-environment", "staging", "--environment", "staging"], { encoding: "utf8", env, timeout: 60000 });
      assert.equal(r.status, 0, r.stderr);
      const lines = readFileSync(log, "utf8").split("\n");
      assert.deepEqual(lines.filter((l) => /\b(socket|connect)\(/.test(l)), [], "no socket and no connect: no Enterprise or network call");
      const opened = lines.map((l) => (l.match(/open(?:at)?\([^"]*"([^"]+)"/) || [])[1]).filter((p) => p && p.startsWith(home) && p !== log);
      assert.deepEqual([...new Set(opened)].sort(), [
        join(vantio, "mcp-observations.jsonl"),
        join(vantio, "runs"),
        join(vantio, "runs", "0xt1.json"),
      ]);
    });
  });

  test("limit: no file open, port or image digest is invented", () => {
    inHome("invent", (home) => {
      const runs = writeRuns(join(home, "staging"), [runLog("0xi1", [call("api.example.test"), call("files.example.test", { method: "PUT" })], { program: "/usr/bin/node" })]);
      const { code, json, stdout, stderr } = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      // Ports: a call with no stored port stays absent.
      for (const e of json.entries.filter((x) => x.key.class === "reach")) assert.equal(e.key.port, "absent", e.key.host);
      assert.doesNotMatch(stdout, /"port":\s*\d/);
      // Image digest: none named, so none appears.
      assert.equal(json.image, "none");
      for (const e of json.entries) assert.equal(e.image, "unbound");
      assert.equal(json.read.runs[0].run_image, "unbound");
      assert.doesNotMatch(stdout, /sha256:/);
      // File opens: the run record has none, so there is no file or path entry.
      assert.deepEqual([...new Set(json.entries.map((e) => e.key.class))].sort(), ["executable", "reach"]);
      assert.doesNotMatch(stdout, /"(paths|files|file_opens|touch)"\s*:/);
    });
  });

  test("limit: a missing default runs folder is an empty run with no default provider host", () => {
    inHome("nofolder", (home) => {
      const { code, json, stdout, stderr } = suggestJson(["--target-environment", "staging", "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      assert.deepEqual(json.entries, []);
      assert.equal(json.read.runs[0].run_files, 0);
      assert.doesNotMatch(stdout, /openai|anthropic|googleapis|"host"/i);
    });
  });

  test("the modules load no network module, write no signature and keep retired or overclaiming words out", () => {
    for (const file of ["policy-suggest.cjs", "observation-digest.cjs"]) {
      const src = readFileSync(join(__dirname, "..", "bin", file), "utf8");
      assert.doesNotMatch(src, /require\(["']node:(https?|net|tls|dgram|dns|http2)["']\)/, file);
      assert.doesNotMatch(src, /\bfetch\(/, file);
      assert.doesNotMatch(src, /signature_b64\s*:|\.sign\(|createSign/, file);
      assert.doesNotMatch(src, /shadow\s*ai|attest|simulat/i, file);
    }
  });
});
