// VAN-645: the docs say where run-log readers look, and that must be what
// this tree's bin/vantio.js does. The test runs `vantio prove --list` with a
// run log only under $VANTIO_HOME/runs and a decoy only under ~/.vantio/runs,
// then checks every doc line that names VANTIO_HOME against that result.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const REPO = join(__dirname, "..", "..", "..");
const MANUAL = join(REPO, "docs", "products", "optics");

// prove, search, tail, diff, discover and status read through one runs
// directory in bin/vantio.js. coverage, destinations and export read both
// homes and are not covered by these claims.
const READERS = /`(?:vantio )?(?:prove|search|tail|diff|discover|status)`|\bCLI readers?\b|Commands that read logs|^These commands read/;
const SAYS_IGNORED = /\bignore|\bdo(?:es)? not (?:read|honor|use)|\bonly\b/i;
const GENERIC = /\bCLI readers? (?:ignore|does not|do not)|The CLI reader does not|Commands that read logs/;

function writeRun(runs, traceId) {
  mkdirSync(runs, { recursive: true, mode: 0o700 });
  const at = new Date().toISOString();
  const call = { hostname: "api.openai.com", provider: "openai", method: "POST", path: "/v1/chat/completions", status: 200, action: "OBSERVED", bytes: 10, ts: at };
  writeFileSync(join(runs, `${traceId}.json`), JSON.stringify({
    vantio_run_log: "1",
    schema_version: 2,
    plane: "optics",
    trace_id: traceId,
    started_at: at,
    generated_at: at,
    calls: [call],
    summary: { total_calls: 1, total_bytes: 10, hosts: ["api.openai.com"], by_host: { "api.openai.com": { calls: 1, bytes: 10 } } },
  }));
}

function docLines() {
  const files = readdirSync(MANUAL)
    .filter((name) => name.endsWith(".md") || name === "llms-full.txt")
    .map((name) => join(MANUAL, name));
  files.push(join(REPO, "packages", "vantio-cli", "README.md"));
  const out = [];
  for (const file of files) {
    if (!existsSync(file)) continue;
    readFileSync(file, "utf8").split("\n").forEach((line, i) => {
      if (line.includes("VANTIO_HOME")) out.push({ where: `${file.slice(REPO.length + 1)}:${i + 1}`, line });
    });
  }
  return out;
}

// Lines that tell a reader the run-log commands do not follow VANTIO_HOME.
export function ignoredClaims(lines) {
  return lines.filter(({ line }) => READERS.test(line) && SAYS_IGNORED.test(line) && !/\bwhen `?VANTIO_HOME`? is set\b/.test(line));
}

// Lines that say "the CLI reader" without naming which commands.
export function genericClaims(lines) {
  return lines.filter(({ line }) => GENERIC.test(line));
}

let root;
let readersHonorHome;

before(() => {
  root = mkdtempSync(join(tmpdir(), "vantio-docs-home-"));
  const home = join(root, "home");
  const vhome = join(root, "vhome");
  writeRun(join(vhome, "runs"), "0xdoc645vhome");
  writeRun(join(home, ".vantio", "runs"), "0xdoc645default");
  const r = spawnSync(process.execPath, [CLI_PATH, "prove", "--list"], {
    env: { PATH: process.env.PATH, HOME: home, VANTIO_HOME: vhome, VANTIO_TELEMETRY_DISABLED: "1" },
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  const sawHome = r.stdout.includes("0xdoc645vhome");
  const sawDefault = r.stdout.includes("0xdoc645default");
  assert.notEqual(sawHome, sawDefault, r.stdout);
  readersHonorHome = sawHome;
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

test("docs about VANTIO_HOME match what prove --list reads in this tree", () => {
  const lines = docLines();
  assert.ok(lines.length > 0);
  if (readersHonorHome) {
    assert.deepEqual(ignoredClaims(lines).map((l) => l.where), []);
  } else {
    assert.ok(ignoredClaims(lines).length > 0, "no doc says the run-log readers ignore VANTIO_HOME");
  }
  assert.deepEqual(genericClaims(lines).map((l) => l.where), []);
});

test("the line checks flag stale and generic claims and pass accurate ones", () => {
  const line = (text) => ({ where: "x", line: text });
  assert.equal(ignoredClaims([line("- CLI readers ignore `VANTIO_HOME`. Writers honor it.")]).length, 1);
  assert.equal(ignoredClaims([line("`vantio discover`, `search`, and `prove` read `~/.vantio` only, not `VANTIO_HOME`.")]).length, 1);
  assert.equal(ignoredClaims([line("`vantio prove` reads `$VANTIO_HOME/runs` when `VANTIO_HOME` is set, otherwise `~/.vantio/runs`.")]).length, 0);
  assert.equal(ignoredClaims([line("The MCP reader honors `VANTIO_HOME`.")]).length, 0);
  assert.equal(ignoredClaims([line("These commands read `~/.vantio/runs`. They do not honor `VANTIO_HOME`.")]).length, 1);
  assert.equal(genericClaims([line("The MCP reader honors `VANTIO_HOME`. The CLI reader does not.")]).length, 1);
  assert.equal(genericClaims([line("Commands that read logs use `~/.vantio/runs`. They do not read `VANTIO_HOME`.")]).length, 1);
  assert.equal(genericClaims([line("`vantio prove` and `status` do not read `VANTIO_HOME`.")]).length, 0);
});
