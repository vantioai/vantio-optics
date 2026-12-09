// VAN-592: secret-looking path segments, emails and long random IDs are masked
// before a run record or the live journal is written. The case list is shared
// with the Python SDK (tests/mask_cases.json there) so both runtimes keep one
// rule set.
import { describe, test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const MASK_PATH = join(__dirname, "..", "bin", "optics-mask.cjs");
const INTERCEPTOR_PATH = join(__dirname, "..", "bin", "interceptor.cjs");
const FIXTURE_PATH = join(__dirname, "fixtures", "mask-cases.json");
const PY_FIXTURE = join(__dirname, "..", "..", "vantio-agent-sdk-py", "tests", "mask_cases.json");
const doc = JSON.parse(readFileSync(FIXTURE_PATH, "utf8"));
const joined = (input) => (Array.isArray(input) ? input.join("") : input);
const WARNING = "VANTIO_UNMASK_PATHS=1: recorded paths are stored without masking";

// Fake values, assembled so this file holds no key prefix next to its body.
const FAKE_KEY = ["sk", "-", "FAKEfake0123456789abcdef"].join("");
const FAKE_EMAIL = "jane.doe@example.com";
const FAKE_ID = "Zq3XbP9LmN2kR7tY1wVu5sHd";

describe("mask rules (shared case list)", () => {
  const { maskPath, maskText, maskHost } = require(MASK_PATH);

  test("the Python copy of the case list is byte-identical", () => {
    assert.equal(readFileSync(PY_FIXTURE, "utf8"), readFileSync(FIXTURE_PATH, "utf8"));
  });

  test("the case list covers every rule and has negative cases", () => {
    const names = doc.paths.map((c) => c.name).join("\n");
    for (const rule of ["openai key", "anthropic key", "github token", "github fine-grained token", "slack token",
      "aws access key id", "google api key", "jwt", "email", "40-char hex", "base64url signed segment"]) {
      assert.ok(names.includes(rule), rule);
    }
    assert.ok(doc.paths.filter((c) => c.name.startsWith("negative:")).length >= 10);
  });

  for (const c of doc.paths) {
    test(`path: ${c.name}`, () => assert.equal(maskPath(joined(c.input)), c.expected));
  }
  for (const c of doc.texts) {
    test(`text: ${c.name}`, () => assert.equal(maskText(joined(c.input)), c.expected));
  }
  for (const c of doc.hosts) {
    test(`host: ${c.name}`, () => assert.equal(maskHost(joined(c.input)), c.expected));
  }

  test("masking twice gives the same result", () => {
    for (const c of doc.paths) assert.equal(maskPath(maskPath(joined(c.input))), c.expected);
  });
});

describe("VANTIO_UNMASK_PATHS opt-out", () => {
  const script = `
    const { maskPath, maskText, maskHost } = require(${JSON.stringify(MASK_PATH)});
    const out = [maskPath("/v1/keys/${FAKE_KEY}?q=1"), maskPath("/users/${FAKE_EMAIL}"), maskText("${FAKE_EMAIL}"), maskHost("u:p@h.example")];
    process.stdout.write(JSON.stringify(out));
  `;
  const run = (env) => spawnSync(process.execPath, ["-e", script], {
    env: { PATH: process.env.PATH, ...env },
    encoding: "utf8",
  });

  test("=1 keeps values readable (query still dropped) and warns once on stderr", () => {
    const r = run({ VANTIO_UNMASK_PATHS: "1" });
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(JSON.parse(r.stdout), [`/v1/keys/${FAKE_KEY}`, `/users/${FAKE_EMAIL}`, FAKE_EMAIL, "u:p@h.example"]);
    assert.equal(r.stderr.split(WARNING).length - 1, 1, r.stderr);
  });

  test("unset, or any other value, masks and prints no warning", () => {
    for (const value of [undefined, "0", "true"]) {
      const r = run(value === undefined ? {} : { VANTIO_UNMASK_PATHS: value });
      assert.equal(r.status, 0, r.stderr);
      assert.deepEqual(JSON.parse(r.stdout), ["/v1/keys/{secret}", "/users/{email}", "{email}", "h.example"]);
      assert.equal(r.stderr, "");
    }
  });
});

// Every regular file under VANTIO_HOME, read as text.
function filesUnder(root) {
  const out = [];
  if (!existsSync(root)) return out;
  for (const name of readdirSync(root)) {
    const path = join(root, name);
    const info = statSync(path);
    if (info.isDirectory()) out.push(...filesUnder(path));
    else if (info.isFile()) out.push({ path, text: readFileSync(path, "utf8") });
  }
  return out;
}

const AGENT = `
const http = require("http");
const http2 = require("http2");
(async () => {
  await fetch(process.env.TARGET + process.env.P1 + "?api_key=x").then((r) => r.text()).catch(() => {});
  await new Promise((done) => {
    http.get(process.env.TARGET + process.env.P2, (res) => { res.resume(); res.on("end", done); }).on("error", done);
  });
  await new Promise((done) => {
    const session = http2.connect(process.env.H2);
    const stream = session.request({ ":path": process.env.P3 });
    stream.on("data", () => {});
    stream.on("end", () => { session.close(); done(); });
    stream.on("error", done);
    stream.end();
  });
})();
`;

describe("masking happens before the run record is written", { timeout: 60000 }, () => {
  let server;
  let h2Server;
  let target;
  let h2;
  const seen = [];
  const P1 = `/v1/keys/${FAKE_KEY}`;
  const P2 = `/users/${FAKE_EMAIL}/files/${FAKE_ID}`;
  const P3 = `/v1/threads/thread_${FAKE_ID}/runs`;

  before(async () => {
    server = http.createServer((req, res) => {
      seen.push(req.url);
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    target = `http://127.0.0.1:${server.address().port}`;
    h2Server = http2.createServer();
    h2Server.on("stream", (stream, headers) => {
      seen.push(headers[":path"]);
      stream.respond({ ":status": 200 });
      stream.end("{}");
    });
    await new Promise((r) => h2Server.listen(0, "127.0.0.1", r));
    h2 = `http://127.0.0.1:${h2Server.address().port}`;
  });

  after(() => {
    server.close();
    h2Server.close();
  });

  function runAgent(extraEnv) {
    const home = mkdtempSync(join(tmpdir(), "vantio-mask-"));
    const vantioHome = join(home, ".vantio");
    return new Promise((resolve) => {
      const child = spawn(process.execPath, ["--require", INTERCEPTOR_PATH, "-e", AGENT], {
        env: {
          PATH: process.env.PATH,
          HOME: home,
          VANTIO_HOME: vantioHome,
          VANTIO_EXTRA_LLM_HOSTS: "127.0.0.1",
          VANTIO_TELEMETRY_DISABLED: "1",
          TARGET: target,
          H2: h2,
          P1,
          P2,
          P3,
          ...extraEnv,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr.on("data", (c) => (stderr += c));
      const killer = setTimeout(() => child.kill("SIGKILL"), 15000);
      child.on("close", (code) => {
        clearTimeout(killer);
        const files = filesUnder(vantioHome);
        rmSync(home, { recursive: true, force: true });
        resolve({ code, stderr, files });
      });
    });
  }

  test("fetch, http and http2 paths are masked in every written file; the request itself is unchanged", async () => {
    seen.length = 0;
    const { code, stderr, files } = await runAgent({});
    assert.equal(code, 0, stderr);
    // Observe only: the server got the real paths.
    assert.ok(seen.includes(`${P1}?api_key=x`), JSON.stringify(seen));
    assert.ok(seen.includes(P2), JSON.stringify(seen));
    assert.ok(seen.includes(P3), JSON.stringify(seen));

    const runFile = files.find((f) => /[\\/]runs[\\/][^\\/]+\.json$/.test(f.path));
    assert.ok(runFile, files.map((f) => f.path).join(", "));
    const paths = JSON.parse(runFile.text).calls.filter((c) => c.hostname === "127.0.0.1").map((c) => c.path).sort();
    assert.deepEqual(paths, ["/users/{email}/files/{id}", "/v1/keys/{secret}", "/v1/threads/{id}/runs"]);

    assert.ok(files.length >= 1);
    for (const f of files) {
      for (const raw of [FAKE_KEY, FAKE_EMAIL, FAKE_ID, "api_key"]) {
        assert.ok(!f.text.includes(raw), `${raw} found in ${f.path}`);
      }
    }
    assert.ok(!stderr.includes(WARNING));
  });

  test("VANTIO_UNMASK_PATHS=1 writes the raw path and warns once", async () => {
    const { code, stderr, files } = await runAgent({ VANTIO_UNMASK_PATHS: "1" });
    assert.equal(code, 0, stderr);
    const runFile = files.find((f) => /[\\/]runs[\\/][^\\/]+\.json$/.test(f.path));
    assert.ok(runFile);
    const paths = JSON.parse(runFile.text).calls.filter((c) => c.hostname === "127.0.0.1").map((c) => c.path).sort();
    assert.deepEqual(paths, [P2, P1, P3].sort());
    assert.ok(!runFile.text.includes("api_key"), "the query string is still dropped");
    assert.equal(stderr.split(WARNING).length - 1, 1, stderr);
  });
});
