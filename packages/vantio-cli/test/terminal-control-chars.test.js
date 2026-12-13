// VAN-403: text from a run file reaches the terminal without control characters.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";

const __dirname = dirname(fileURLToPath(import.meta.url));
const CLI_PATH = join(__dirname, "..", "bin", "vantio.js");
const features = createRequire(import.meta.url)("../bin/optics-features.cjs");
// Any C0 or C1 control character other than the CLI's own newline.
const CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

function runCli(args, home) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI_PATH, ...args], {
      env: { PATH: process.env.PATH, HOME: home, VANTIO_TELEMETRY_DISABLED: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function fixture(hostile) {
  const home = mkdtempSync(join(tmpdir(), "vantio-ctl-"));
  const dir = join(home, ".vantio", "runs");
  mkdirSync(dir, { recursive: true });
  const trace = hostile ? "0xesc\u001b[2J" : "0xplainrun";
  writeFileSync(join(dir, "0xfirst.json"), JSON.stringify({
    vantio_run_log: "1",
    trace_id: trace,
    program: hostile ? "agent\u001b[1m.js" : "agent.js",
    generated_at: "2026-11-24T00:00:01.000Z",
    summary: { total_calls: 1 },
    calls: [{
      hostname: hostile ? "api.openai.com\u001b]0;PWNED\u0007" : "api.openai.com",
      path: hostile ? "/v1\u001b[31mred\r\nFAKE LINE\u009b" : "/v1/chat/completions",
      bytes: 1,
      ts: "2026-11-24T00:00:00.000Z",
    }],
  }));
  writeFileSync(join(dir, "0xsecond.json"), JSON.stringify({
    vantio_run_log: "1",
    trace_id: "0xsecond",
    generated_at: "2026-11-23T00:00:00.000Z",
    calls: [],
  }));
  return home;
}

const COMMANDS = [
  ["tail"],
  ["search", "api"],
  ["discover", "--since=30d"],
  ["prove", "--list"],
  ["diff", "0xfirst", "0xsecond"],
  ["prove", "--run=0xfirst", "--format=md"],
  ["coverage"],
  ["destinations", "--dry-run"],
];

test("hostile run fields print with control characters replaced", async () => {
  const home = fixture(true);
  try {
    for (const args of COMMANDS) {
      const result = await runCli(args, home);
      assert.equal(result.code, 0, `${args.join(" ")}: ${result.stderr}`);
      assert.doesNotMatch(result.stdout, CONTROL, args.join(" "));
      assert.doesNotMatch(result.stderr, CONTROL, args.join(" "));
      assert.doesNotMatch(result.stdout, /^FAKE LINE/m, args.join(" "));
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("ordinary values print unchanged", async () => {
  const home = fixture(false);
  try {
    const tail = await runCli(["tail"], home);
    assert.equal(tail.code, 0, tail.stderr);
    assert.match(tail.stdout, /api\.openai\.com/);
    assert.match(tail.stdout, /\/v1\/chat\/completions/);
    assert.match(tail.stdout, /0xplainrun/);
    const diff = await runCli(["diff", "0xfirst", "0xsecond"], home);
    assert.match(diff.stdout, /- api\.openai\.com {2}\(1 call\(s\)\)/);
    const coverage = await runCli(["coverage"], home);
    assert.equal(coverage.code, 0, coverage.stderr);
    assert.match(coverage.stdout, /^ {2}api\.openai\.com$/m);
    assert.match(coverage.stdout, /program agent\.js {2}calls 1/);
    const destinations = await runCli(["destinations", "--dry-run"], home);
    assert.equal(destinations.code, 0, destinations.stderr);
    assert.match(destinations.stdout, /Destination\n {2}api\.openai\.com\nProgram\n {2}agent\.js\n/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a live New destination line has control characters replaced", () => {
  const hostile = features.formatLiveAlert({
    clock: "12:00:00\u001b[2J",
    destination: "api.openai.com\u001b]0;PWNED\u0007",
    program: "agent\r\nFAKE LINE",
  });
  assert.doesNotMatch(hostile, CONTROL);
  assert.doesNotMatch(hostile, /^FAKE LINE/m);
  const plain = features.formatLiveAlert({ clock: "12:00:00", destination: "api.openai.com", program: "agent.js" });
  assert.equal(plain, "New destination\n  First connection: 12:00:00\n  Destination: api.openai.com\n  Program: agent.js\n");
});

// Every text field the Markdown proof prints. Each value carries an escape
// sequence and a CRLF, so a field that skips the filter shows up as a raw
// control character or as a line that starts with "FAKE".
const MD_FIELDS = {
  trace_id: "TRACE",
  started_at: "STARTED",
  generated_at: "GENERATED",
  pid: "PID",
  cli_version: "CLIVER",
  total_calls: "TOTAL",
  summary_host: "SUMHOST",
  hostname: "CALLHOST",
  ts: "CALLTS",
};
// No Markdown punctuation in the markers, so the expected text is the same
// whether or not a field is also Markdown-escaped (open-core escapes it).
const evil = (tag) => `${tag}\u001b(31m\r\nFAKE ${tag}\u009b`;
const shown = (tag) => `${tag}?(31m??FAKE ${tag}?`;

function markdownFixture() {
  const home = mkdtempSync(join(tmpdir(), "vantio-ctl-md-"));
  const dir = join(home, ".vantio", "runs");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "0xmd.json"), JSON.stringify({
    vantio_run_log: "1",
    trace_id: evil(MD_FIELDS.trace_id),
    started_at: evil(MD_FIELDS.started_at),
    generated_at: evil(MD_FIELDS.generated_at),
    pid: evil(MD_FIELDS.pid),
    cli_version: evil(MD_FIELDS.cli_version),
    summary: { total_calls: evil(MD_FIELDS.total_calls), hosts: [evil(MD_FIELDS.summary_host)] },
    calls: [
      { hostname: evil(MD_FIELDS.hostname), bytes: 1, ts: evil(MD_FIELDS.ts) },
      { hostname: "api.openai.com", bytes: 2, ts: "2026-11-24T00:00:00.000Z" },
    ],
  }));
  return home;
}

test("prove --format=md filters every field before the report is assembled", async () => {
  const home = markdownFixture();
  try {
    const out = join(home, "proof.md");
    const toStdout = await runCli(["prove", "--run=0xmd", "--format=md"], home);
    const toFile = await runCli(["prove", "--run=0xmd", "--format=md", `--out=${out}`], home);
    assert.equal(toStdout.code, 0, toStdout.stderr);
    assert.equal(toFile.code, 0, toFile.stderr);
    const { readFileSync } = await import("node:fs");
    for (const [where, text] of [["stdout", toStdout.stdout], ["--out file", readFileSync(out, "utf8")]]) {
      assert.doesNotMatch(text, CONTROL, where);
      assert.doesNotMatch(text, /^FAKE/m, where);
      for (const [field, tag] of Object.entries(MD_FIELDS)) {
        assert.ok(text.includes(shown(tag)), `${where}: field ${field} was not filtered`);
      }
      // One physical line per call row: two calls, two rows.
      const section = text.slice(text.indexOf("## Call log"));
      const rows = section.split("\n").filter((line) => /^\| \d+ \|/.test(line));
      assert.equal(rows.length, 2, `${where}: ${rows.join("\n")}`);
      for (const row of rows) assert.equal(row.split("|").length, 9, `${where}: ${row}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("prove --format=md with ordinary values is unchanged", async () => {
  const home = fixture(false);
  try {
    const result = await runCli(["prove", "--run=0xfirst", "--format=md"], home);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /\| Trace ID \| `0xplainrun` \|/);
    assert.match(result.stdout, /\| 1 \| `api\.openai\.com` \| .* \| `2026-11-24T00:00:00\.000Z` \|/);
    assert.doesNotMatch(result.stdout, /\?/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a run file name is filtered in the 'not a Vantio run log' and 'could not read' messages", async () => {
  const home = mkdtempSync(join(tmpdir(), "vantio-ctl-name-"));
  try {
    const dir = join(home, ".vantio", "runs");
    mkdirSync(dir, { recursive: true });
    const notRun = "0xnotrun\u001b]0;PWNED\u0007\nFAKE LINE";
    const corrupt = "0xcorrupt\u001b[2J\nFAKE LINE";
    writeFileSync(join(dir, `${notRun}.json`), JSON.stringify({ hello: "world" }));
    writeFileSync(join(dir, `${corrupt}.json`), "{not json");
    for (const args of [["tail", "--run=0xnotrun"], ["prove", "--run=0xnotrun", "--format=md"], ["tail", "--run=0xcorrupt"]]) {
      const result = await runCli(args, home);
      assert.equal(result.code, 1, `${args.join(" ")}: ${result.stderr}`);
      assert.match(result.stderr, /not a Vantio run log|could not read/, args.join(" "));
      assert.doesNotMatch(result.stderr, CONTROL, args.join(" "));
      assert.doesNotMatch(result.stderr, /^FAKE LINE/m, args.join(" "));
    }
    // A reader that skips a run file names it in a "skipped" line (VAN-404).
    const newer = "0xnewer\u001b[2J\nFAKE LINE";
    writeFileSync(join(dir, `${newer}.json`), JSON.stringify({ vantio_run_log: "1", schema_version: 99, calls: [] }));
    const discover = await runCli(["discover"], home);
    assert.match(discover.stderr, /skipped .*0xnewer/, discover.stderr);
    assert.doesNotMatch(discover.stderr, CONTROL, "discover");
    assert.doesNotMatch(discover.stderr, /^FAKE LINE/m, "discover");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
