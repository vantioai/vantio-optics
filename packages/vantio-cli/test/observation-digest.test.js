// VAN-644 (Roadmap preview): Contract B, vantio.optics.observation_digest.v1.
// SHA-256 of canonical JSON (the form docs/PROTOCOL-0.1.md defines in
// vantio-enterprise-private), completeness "partial", gaps[] inside the
// hashed bytes. `vantio prove --observation-digest` prints it unsigned.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const digest = require(join(__dirname, "..", "bin", "observation-digest.cjs"));

// Golden vectors: bytes and SHA-256 produced by
// vantio_enterprise_protocol/canonical.py canonical_bytes() (the PROTOCOL-0.1
// implementation) on 2026-12-12. The third vector orders a key above U+FFFF
// after U+FF21, which is code point order and not UTF-16 order.
const VECTORS = [
  {
    input: { b: 1, a: "ok" },
    bytes: '{"a":"ok","b":1}',
    sha256: "b03c2053d5beec6824a46c652186f57de77eae6db41cbcad89b0131e3603b0f9",
  },
  {
    input: { z: [3, 1, 2], a: { y: null, x: true, "é": "ü" }, n: -7, f: false },
    bytes: '{"a":{"x":true,"y":null,"é":"ü"},"f":false,"n":-7,"z":[3,1,2]}',
    sha256: "ad8f485f405ed7cc0c3d81146c332671544d1dfae2d92a709e7f5fabc87f45fd",
  },
  {
    input: { ctl: "a\"b\\c\n\t\u0001\u001f\u007f/", emoji: "\u{1F600}", "Ａ": 1, "\u{1F600}k": 2, A: 0 },
    bytes: '{"A":0,"ctl":"a\\"b\\\\c\\n\\t\\u0001\\u001f\u007f/","emoji":"\u{1F600}","Ａ":1,"\u{1F600}k":2}',
    sha256: "113a9da3abe326aefaf868c338bff5ec01c9b81c4d81fc5e0a07a6311feb4c39",
  },
];

function runLog(extra = {}) {
  return {
    vantio_run_log: "1",
    schema_version: 3,
    plane: "optics",
    data_note: "metadata only",
    trace_id: "0xdig1",
    program: "/usr/bin/node",
    system_hostname: "host",
    started_at: "2026-12-05T00:00:00Z",
    generated_at: "2026-12-05T00:00:01Z",
    duration_ms: 1000,
    cli_version: "0.0.0-test",
    origin: "real",
    truncated: false,
    calls: [
      { hostname: "API.example.test", provider: "other", action: "OBSERVED", mediation: "node_https", ts: "2026-12-05T00:00:00Z", path: "/v1/secret-path" },
      { hostname: null, provider: null, action: "OBSERVED", mediation: "node_net", ts: null },
    ],
    summary: { total_calls: 1, total_bytes: 0, calls_without_host: 1, hosts: ["api.example.test"] },
    residual: { note: "none" },
    ...extra,
  };
}

function runCli(args, home) {
  const env = { ...process.env, HOME: home, VANTIO_TELEMETRY: "0", VANTIO_TELEMETRY_DISABLED: "1" };
  delete env.VANTIO_HOME;
  const r = spawnSync(process.execPath, [CLI_PATH, ...args], { encoding: "utf8", env, timeout: 20000, cwd: home });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function inHome(fn) {
  const home = mkdtempSync(join(tmpdir(), "van644-"));
  try { return fn(home); } finally { rmSync(home, { recursive: true, force: true }); }
}

describe("canonical JSON (PROTOCOL-0.1 form)", () => {
  test("matches the enterprise implementation's bytes and SHA-256 on the golden vectors", () => {
    for (const v of VECTORS) {
      const bytes = digest.canonicalBytes(v.input);
      assert.equal(bytes.toString("utf8"), v.bytes);
      assert.equal(createHash("sha256").update(bytes).digest("hex"), v.sha256);
    }
  });

  test("negative: floats, NaN, lone surrogates, undefined and non-JSON types are refused", () => {
    for (const bad of [{ n: 1.5 }, { n: NaN }, { n: Infinity }, { n: 2 ** 60 }, { s: "\uD800" }, { ["\uDC00"]: 1 }, { u: undefined }, { d: new Date(0) }, { f: () => 1 }, { b: 1n }]) {
      assert.throws(() => digest.canonicalBytes(bad), /CANONICAL|allowed|surrogate|undefined/, JSON.stringify(Object.keys(bad)));
    }
  });
});

describe("Contract B fields (vantio.optics.observation_digest.v1)", () => {
  test("schema id, unsigned, completeness partial, gaps inside the document, digest over the document only", () => {
    const out = digest.buildObservationDigest(runLog(), { origin: "real", completeness: "complete" });
    assert.deepEqual(Object.keys(out).sort(), ["digest", "document"]);
    const d = out.document;
    assert.equal(d.schema, "vantio.optics.observation_digest.v1");
    assert.equal(d.completeness, "partial");
    assert.equal(d.signed, false);
    assert.equal(d.promotes_to_enforcement, false);
    assert.equal(d.live_enforcement, "NOT_PROVEN");
    assert.equal(d.status, "roadmap-preview");
    for (const id of digest.REQUIRED_GAP_IDS) assert.ok(d.gaps.some((g) => g.id === id), id);
    assert.equal(d.record.record_completeness, "complete", "the record's own state is kept apart from the constant");
    assert.deepEqual(d.observation, { calls_with_host: 1, calls_without_host: 1, hosts: ["api.example.test"], programs: ["/usr/bin/node"] });
    assert.doesNotMatch(JSON.stringify(out), /secret-path/, "no call path is copied");
    assert.equal(out.digest.algorithm, "sha256");
    assert.equal(out.digest.covers, "document");
    assert.equal(out.digest.value, createHash("sha256").update(digest.canonicalBytes(d)).digest("hex"));
    assert.deepEqual(digest.verifyObservationDigest(out), []);
  });

  test("gaps[] is in the hashed bytes: changing a gap changes the digest; changing only the digest block does not", () => {
    const out = digest.buildObservationDigest(runLog(), {});
    const changed = structuredClone(out.document);
    changed.gaps[0].detail += " ";
    assert.notEqual(digest.sha256Hex(digest.canonicalBytes(changed)), out.digest.value);
    const tampered = structuredClone(out);
    tampered.document.gaps.pop();
    assert.match(digest.verifyObservationDigest(tampered).join("; "), /digest\.value does not match/);
    const relabelled = structuredClone(out);
    relabelled.digest.canonical_json = "other text";
    assert.deepEqual(digest.verifyObservationDigest(relabelled), [], "the digest block itself is not hashed");
  });

  test("negative: a digest that keeps gaps[] outside the hashed document fails", () => {
    const out = digest.buildObservationDigest(runLog(), {});
    const outside = { document: structuredClone(out.document), digest: null, gaps: out.document.gaps };
    delete outside.document.gaps;
    outside.digest = { algorithm: "sha256", covers: "document", value: digest.sha256Hex(digest.canonicalBytes(outside.document)) };
    const problems = digest.verifyObservationDigest(outside).join("; ");
    assert.match(problems, /outside the hashed document: gaps/);
    assert.match(problems, /document\.gaps is missing/);
  });

  test("negative: completeness other than partial fails, even with a matching digest", () => {
    for (const value of ["complete", "unknown", "", null, undefined]) {
      const out = digest.buildObservationDigest(runLog(), {});
      if (value === undefined) delete out.document.completeness; else out.document.completeness = value;
      out.digest.value = digest.sha256Hex(digest.canonicalBytes(out.document));
      assert.match(digest.verifyObservationDigest(out).join("; "), /completeness must be "partial"/, String(value));
    }
  });

  test("negative: wrong schema, signed true, promotion true, empty or short gaps, wrong algorithm all fail", () => {
    const base = digest.buildObservationDigest(runLog(), {});
    const cases = [
      [(o) => { o.document.schema = "vantio.optics.observation_digest.v2"; }, /schema must be/],
      [(o) => { o.document.signed = true; }, /signed must be false/],
      [(o) => { o.document.promotes_to_enforcement = true; }, /promotes_to_enforcement must be false/],
      [(o) => { o.document.live_enforcement = "PROVEN"; }, /live_enforcement must be NOT_PROVEN/],
      [(o) => { o.document.gaps = []; }, /document\.gaps is empty/],
      [(o) => { o.document.gaps = [{ id: "x" }]; }, /document\.gaps is missing socket_sampling_20ms_short_connections/],
      [(o) => { o.digest.algorithm = "sha1"; }, /digest\.algorithm must be sha256/],
      [(o) => { delete o.digest; }, /digest is missing/],
    ];
    for (const [mutate, re] of cases) {
      const o = structuredClone(base);
      mutate(o);
      if (o.digest && o.digest.algorithm === "sha256") o.digest.value = digest.sha256Hex(digest.canonicalBytes(o.document));
      assert.match(digest.verifyObservationDigest(o).join("; "), re);
    }
  });
});

describe("vantio prove --observation-digest (unsigned)", () => {
  test("prove --from prints the Contract B document and a digest that verifies; help says unsigned and no promotion", () => {
    inHome((home) => {
      const file = join(home, "run.json");
      writeFileSync(file, JSON.stringify(runLog()));
      const r = runCli(["prove", `--from=${file}`, "--observation-digest"], home);
      assert.equal(r.code, 0, r.stderr);
      const out = JSON.parse(r.stdout);
      assert.equal(out.document.schema, "vantio.optics.observation_digest.v1");
      assert.equal(out.document.record.origin, "real");
      assert.deepEqual(digest.verifyObservationDigest(out), []);
      // Same bytes, same digest.
      const again = JSON.parse(runCli(["prove", `--from=${file}`, "--observation-digest"], home).stdout);
      assert.equal(again.digest.value, out.digest.value);
      const help = runCli(["prove", "--help"], home);
      assert.match(help.stdout, /--observation-digest/);
      assert.match(help.stdout, /Roadmap preview/);
      assert.match(help.stdout, /UNSIGNED observation digest/);
      assert.match(help.stdout, /does not sign anything/);
      assert.match(help.stdout, /does not turn an\s+observation into a rule/);
    });
  });

  test("--out writes the digest to a file", () => {
    inHome((home) => {
      const file = join(home, "run.json");
      writeFileSync(file, JSON.stringify(runLog()));
      const dest = join(home, "digest.json");
      const r = runCli(["prove", `--from=${file}`, "--observation-digest", `--out=${dest}`], home);
      assert.equal(r.code, 0, r.stderr);
      assert.deepEqual(digest.verifyObservationDigest(JSON.parse(readFileSync(dest, "utf8"))), []);
    });
  });

  test("negative: a sign request, --json, --format, --list, a non-run file, broken JSON and an invalid record are refused with no digest", () => {
    inHome((home) => {
      const good = join(home, "run.json");
      writeFileSync(good, JSON.stringify(runLog()));
      const other = join(home, "other.json");
      writeFileSync(other, JSON.stringify({ not: "a run" }));
      const broken = join(home, "broken.json");
      writeFileSync(broken, "{nope");
      const invalid = join(home, "invalid.json");
      writeFileSync(invalid, JSON.stringify(runLog({ plane: "other" })));
      const cases = [
        [[`--from=${good}`, "--sign"], /--sign|Unknown option|unknown option/i],
        [[`--from=${good}`, "--json"], /its own output/],
        [[`--from=${good}`, "--format=md"], /its own output/],
        [["--list"], /its own output/],
        [[`--from=${other}`], /needs a Vantio run log/],
        [[`--from=${broken}`], /could not read/],
        [[`--from=${invalid}`], /does not match/],
      ];
      for (const [args, re] of cases) {
        const dest = join(home, "digest-out.json");
        const r = runCli(["prove", ...args, "--observation-digest", `--out=${dest}`], home);
        assert.equal(r.code, 1, `${args.join(" ")}: ${r.stderr}`);
        assert.match(r.stderr, re, args.join(" "));
        assert.equal(existsSync(dest), false, args.join(" "));
      }
    });
  });
});
