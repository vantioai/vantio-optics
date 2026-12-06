// VAN-541 and VAN-542: `vantio policy suggest` (preview) drafts an UNSIGNED
// starter policy from Optics run files and merges runs from several
// environments. The format is PROPOSED (vantio-phantom-engine PR #288).
//
// Every test goes through the real `vantio` entry point with a temporary HOME.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const MODULE_PATH = join(__dirname, "..", "bin", "policy-suggest.cjs");

// Patterns, not real images.
const IMAGE = `sha256:${"0123456789abcdef".repeat(4)}`;
const OTHER_IMAGE = `sha256:${"fedcba9876543210".repeat(4)}`;

function tmp(prefix) {
  return mkdtempSync(join(tmpdir(), `van541-${prefix}-`));
}

function runCli(args, home) {
  const env = { ...process.env, HOME: home, VANTIO_TELEMETRY: "0", VANTIO_TELEMETRY_DISABLED: "1" };
  delete env.VANTIO_HOME;
  const r = spawnSync(process.execPath, [CLI_PATH, ...args], {
    encoding: "utf8",
    env,
    timeout: 20000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

function call(hostname, extra = {}) {
  return { hostname, method: "POST", scheme: "https", path: "/v1/x", action: "OBSERVED", bytes: 10, ts: "2026-12-05T00:00:00Z", ...extra };
}

function runLog(traceId, calls, extra = {}) {
  return {
    vantio_run_log: "1",
    schema_version: 2,
    trace_id: traceId,
    started_at: "2026-12-05T00:00:00Z",
    generated_at: "2026-12-05T00:00:01Z",
    calls,
    ...extra,
  };
}

function writeRuns(dir, logs) {
  mkdirSync(dir, { recursive: true });
  for (const log of logs) writeFileSync(join(dir, `${log.trace_id}.json`), JSON.stringify(log));
  return dir;
}

function suggestJson(args, home) {
  const r = runCli(["policy", "suggest", "--json", ...args], home);
  return { ...r, json: r.stdout ? JSON.parse(r.stdout) : null };
}

function rowFor(json, host) {
  return json.observations.find((o) => o.key.class === "reach" && o.key.host === host);
}

describe("vantio policy suggest (preview)", () => {
  test("top-level help lists policy suggest as preview and the command help says unsigned and not enforced", () => {
    const home = tmp("help");
    try {
      const top = runCli(["--help"], home);
      assert.equal(top.code, 0);
      assert.match(top.stdout, /vantio policy suggest\s+\(preview\)/);
      const help = runCli(["policy", "suggest", "--help"], home);
      assert.equal(help.code, 0);
      assert.match(help.stdout, /PROPOSED/);
      assert.match(help.stdout, /UNSIGNED/);
      assert.match(help.stdout, /not a complete allow list/);
      assert.match(help.stdout, /NOT_PROVEN/);
      assert.doesNotMatch(help.stdout, /\b(blocks|enforces|is enforced|protected)\b/i);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("an empty run folder gives an empty starter with no default provider host", () => {
    const home = tmp("empty");
    try {
      const runs = join(home, ".vantio", "runs");
      mkdirSync(runs, { recursive: true });
      const { code, json, stderr } = suggestJson(["--target-environment", "staging", "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      assert.deepEqual(json.agent_scope.spec.reach.endpoints, []);
      assert.deepEqual(json.agent_scope.spec.reach.destinations, []);
      assert.deepEqual(json.agent_scope.spec.touch.paths, []);
      assert.deepEqual(json.agent_scope.spec.touch.executables, []);
      assert.deepEqual(json.observations, []);
      assert.equal(json.suggest.signed, false);
      assert.equal(json.suggest.enforced, false);
      assert.equal(json.suggest.complete_allow_list, false);
      assert.equal(json.suggest.live_enforcement, "NOT_PROVEN");
      assert.equal(json.format_status, "PROPOSED");
      // YAML output: same emptiness, plus the plain-language header.
      const yaml = runCli(["policy", "suggest", "--target-environment", "staging", "--environment", "staging"], home);
      assert.equal(yaml.code, 0);
      assert.match(yaml.stdout, /UNSIGNED starter made from observed calls/);
      assert.match(yaml.stdout, /It is not a complete allow list/);
      assert.match(yaml.stdout, /It is not signed and it is not enforced\. live_enforcement: NOT_PROVEN/);
      assert.match(yaml.stdout, /endpoints: \[\]/);
      assert.match(yaml.stdout, /executables: \[\]/);
      assert.match(yaml.stdout, /observations: \[\]/);
      assert.doesNotMatch(yaml.stdout, /openai|anthropic|:443|port: 80\b/i);
      assert.doesNotMatch(yaml.stdout, /signature|envelope:/i);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("hosts and methods are taken from calls; no port is invented", () => {
    const home = tmp("hosts");
    try {
      const runs = writeRuns(join(home, "staging"), [
        runLog("0xaaa1", [call("API.Example.test", { method: "post" }), call("api.example.test", { method: "GET" }), call("files.example.test", { method: "PUT", scheme: "http" })]),
      ]);
      const { code, json, stderr } = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 0, stderr);
      const api = rowFor(json, "api.example.test");
      assert.ok(api, "host is lowercased and merged");
      assert.deepEqual(api.methods, ["GET", "POST"]);
      assert.deepEqual(api.schemes, ["https"]);
      assert.deepEqual(api.sources, ["0xaaa1"]);
      assert.equal(api.key.port, "absent");
      assert.equal(api.status, "promoted-port-absent");
      const files = rowFor(json, "files.example.test");
      assert.deepEqual(files.methods, ["PUT"]);
      // Run files store no port, so nothing goes into spec.reach.endpoints.
      assert.deepEqual(json.agent_scope.spec.reach.endpoints, []);
      assert.doesNotMatch(JSON.stringify(json), /"port":\s*(80|443)\b/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("a stored integer port puts a target-environment host into spec.reach.endpoints", () => {
    const home = tmp("port");
    try {
      const runs = writeRuns(join(home, "staging"), [runLog("0xaaa2", [call("api.example.test", { port: 8443 })])]);
      const { code, json } = suggestJson(["--target", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 0);
      assert.deepEqual(json.agent_scope.spec.reach.endpoints, [{ host: "api.example.test", port: 8443 }]);
      assert.equal(rowFor(json, "api.example.test").status, "in-starter");
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("--sign and other signing requests exit non-zero and write nothing", () => {
    const home = tmp("sign");
    try {
      const runs = writeRuns(join(home, "staging"), [runLog("0xaaa3", [call("api.example.test")])]);
      const outDir = join(home, "out");
      mkdirSync(outDir);
      const cases = [
        ["--sign"],
        ["--sign=true"],
        ["--signature", "x"],
        ["--envelope"],
        ["--out", join(outDir, "policy.signed.yaml")],
        ["--out", join(outDir, "policy.sig")],
      ];
      for (const extra of cases) {
        const r = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", join(outDir, "starter.yaml"), ...extra], home);
        assert.notEqual(r.code, 0, extra.join(" "));
        assert.match(r.stderr, /SUGGEST_REFUSES_SIGN/, extra.join(" "));
        assert.equal(r.stdout, "", extra.join(" "));
        assert.deepEqual(readdirSync(outDir), [], extra.join(" "));
      }
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("an --out path that is a symlink is refused and its target is untouched", () => {
    const home = tmp("out");
    try {
      const runs = writeRuns(join(home, "staging"), [runLog("0xaaa4", [call("api.example.test")])]);
      const target = join(home, "victim.txt");
      writeFileSync(target, "keep\n");
      const link = join(home, "starter.yaml");
      symlinkSync(target, link);
      const r = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", link], home);
      assert.equal(r.code, 1);
      assert.match(r.stderr, /symbolic link/);
      assert.equal(readFileSync(target, "utf8"), "keep\n");
      const dangling = join(home, "dangling.yaml");
      symlinkSync(join(home, "not-there.yaml"), dangling);
      const d = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", dangling], home);
      assert.equal(d.code, 1);
      assert.equal(existsSync(join(home, "not-there.yaml")), false);
      // A plain path is written.
      const plain = join(home, "plain.yaml");
      const ok = runCli(["policy", "suggest", "--target-environment", "staging", "--runs", runs, "--environment", "staging", "--out", plain], home);
      assert.equal(ok.code, 0, ok.stderr);
      assert.match(readFileSync(plain, "utf8"), /kind: AgentScope/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("multi-env merge: target entries and ci entries on the named digest are promoted; others stay visible", () => {
    const home = tmp("merge");
    try {
      const staging = writeRuns(join(home, "staging"), [runLog("0xs1", [call("api.example.test")], { program: "/usr/local/bin/node" })]);
      const ci = writeRuns(join(home, "ci"), [runLog("0xc1", [call("api.example.test"), call("ci-only.example.test")])]);
      const dev = writeRuns(join(home, "dev"), [runLog("0xd1", [call("registry.example.test")], { program: "node" })]);
      const { code, json, stderr } = suggestJson([
        "--name", "node-coding-agent",
        "--target-environment", "staging",
        "--image", IMAGE,
        "--runs", staging, "--environment", "staging",
        "--runs", ci, "--environment", "ci", "--run-image", IMAGE,
        "--runs", dev, "--environment", "dev",
      ], home);
      assert.equal(code, 0, stderr);
      assert.equal(json.agent_scope.metadata.name, "node-coding-agent");

      const api = rowFor(json, "api.example.test");
      assert.deepEqual(api.environments, ["ci", "staging"]);
      assert.equal(api.image, IMAGE);
      assert.equal(api.status, "promoted-port-absent");

      const ciOnly = rowFor(json, "ci-only.example.test");
      assert.deepEqual(ciOnly.environments, ["ci"]);
      assert.equal(ciOnly.status, "promoted-port-absent", "ci on the same digest is promoted");

      const devOnly = rowFor(json, "registry.example.test");
      assert.deepEqual(devOnly.environments, ["dev"]);
      assert.equal(devOnly.image, "unbound");
      assert.equal(devOnly.status, "unreviewed");
      assert.match(devOnly.reason, /target environment staging did not see it/);

      // The absolute program path from the target run is copied; a basename is not.
      assert.deepEqual(json.agent_scope.spec.touch.executables, ["/usr/local/bin/node"]);
      const base = json.observations.find((o) => o.key.class === "executable" && o.key.name === "node");
      assert.equal(base.status, "unreviewed");
      assert.match(base.reason, /basename only/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("negative: a dev-only host is not promoted, and a ci entry on a different digest is not promoted", () => {
    const home = tmp("neg");
    try {
      const ci = writeRuns(join(home, "ci"), [runLog("0xc2", [call("api.example.test", { port: 443 })], { program: "/usr/bin/git" })]);
      const dev = writeRuns(join(home, "dev"), [runLog("0xd2", [call("dev-tool.example.test", { port: 443 })], { program: "/usr/bin/gdb" })]);
      const base = ["--target-environment", "staging", "--runs", ci, "--environment", "ci", "--run-image", OTHER_IMAGE, "--runs", dev, "--environment", "dev"];

      const mismatch = suggestJson([...base, "--image", IMAGE], home);
      assert.equal(mismatch.code, 0, mismatch.stderr);
      assert.deepEqual(mismatch.json.agent_scope.spec.reach.endpoints, []);
      assert.deepEqual(mismatch.json.agent_scope.spec.touch.executables, []);
      const ciRow = rowFor(mismatch.json, "api.example.test");
      assert.equal(ciRow.status, "unreviewed");
      assert.equal(ciRow.image, "unbound");
      assert.match(ciRow.reason, /ci did not see it on --image/);
      const devRow = rowFor(mismatch.json, "dev-tool.example.test");
      assert.equal(devRow.status, "unreviewed");
      assert.equal(mismatch.json.observations.length, 4, "every entry stays visible");

      // No --image at all: ci cannot promote either.
      const noImage = suggestJson(base, home);
      assert.equal(noImage.code, 0);
      assert.deepEqual(noImage.json.agent_scope.spec.reach.endpoints, []);
      assert.equal(rowFor(noImage.json, "api.example.test").status, "unreviewed");

      // Unbound ci run with a named --image: still not promoted.
      const unbound = suggestJson(["--target-environment", "staging", "--image", IMAGE, "--runs", ci, "--environment", "ci"], home);
      assert.equal(rowFor(unbound.json, "api.example.test").status, "unreviewed");

      // Matching digest: the same ci entry is promoted, which shows the negative cases are the digest.
      const match = suggestJson(["--target-environment", "staging", "--image", IMAGE, "--runs", ci, "--environment", "ci", "--run-image", IMAGE], home);
      assert.deepEqual(match.json.agent_scope.spec.reach.endpoints, [{ host: "api.example.test", port: 443 }]);
      assert.deepEqual(match.json.agent_scope.spec.touch.executables, ["/usr/bin/git"]);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("the demo host, non-OBSERVED calls and a non-v2 file never reach spec", () => {
    const home = tmp("demo");
    try {
      const runs = writeRuns(join(home, "staging"), [
        runLog("0xe1", [call("optics-demo.invalid", { port: 443 }), call("withheld.example.test", { port: 443, action: "BLOCKED" })]),
        runLog("0xe2", [call("old.example.test", { port: 443 })], { schema_version: 1 }),
      ]);
      const { code, json } = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 0);
      assert.deepEqual(json.agent_scope.spec.reach.endpoints, []);
      assert.equal(rowFor(json, "optics-demo.invalid").status, "unreviewed");
      assert.equal(rowFor(json, "old.example.test").status, "unreviewed");
      assert.equal(rowFor(json, "withheld.example.test"), undefined);
      assert.equal(json.suggest.counts.calls_ignored_not_observed, 1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("a bad run file is skipped with one stderr line and exit 2; symlinks and FIFOs are not read", () => {
    const home = tmp("bad");
    try {
      const runs = writeRuns(join(home, "staging"), [runLog("0xf1", [call("good.example.test")])]);
      writeFileSync(join(runs, "broken.json"), "{not json");
      const outside = join(home, "outside.json");
      writeFileSync(outside, JSON.stringify(runLog("0xf9", [call("linked.example.test")])));
      symlinkSync(outside, join(runs, "linked.json"));
      const fifo = spawnSync("mkfifo", [join(runs, "pipe.json")]);
      writeFileSync(join(runs, "other.json"), JSON.stringify({ not: "a run" }));
      const { code, json, stderr } = suggestJson(["--target-environment", "staging", "--runs", runs, "--environment", "staging"], home);
      assert.equal(code, 2);
      assert.match(stderr, /skipped .*broken\.json/);
      assert.match(stderr, /skipped .*linked\.json: is a symbolic link/);
      if (fifo.status === 0) assert.match(stderr, /skipped .*pipe\.json: is not a regular file/);
      assert.doesNotMatch(stderr, /other\.json/);
      assert.ok(rowFor(json, "good.example.test"));
      assert.equal(rowFor(json, "linked.example.test"), undefined);
      assert.equal(json.suggest.inputs[0].run_files, 1);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("an unknown environment label is refused and nothing is written", () => {
    const home = tmp("env");
    try {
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
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("the module loads no network module and writes no signature field", () => {
    const src = readFileSync(MODULE_PATH, "utf8");
    assert.doesNotMatch(src, /require\(["']node:(https?|net|tls|dgram|dns|http2)["']\)/);
    assert.doesNotMatch(src, /\bfetch\(/);
    assert.doesNotMatch(src, /signature_b64|signature:\s*[^/]/);
  });
});
