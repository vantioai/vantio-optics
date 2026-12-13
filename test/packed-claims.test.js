// VAN-611 (VAN-582, VAN-601): the packed npm tarballs and the Python wheel
// sources carry no price, no present-tense enforce claim, no "proof", no
// "every AI" and no retired loop name.
// VAN-641: no claim that Optics stops a call, none of the rejected names, and
// in prose no --mcp-enforce, no MCP block mode, and no telemetry sentence
// about what the ping carries that leaves out `hosts`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkPackedClaims, packThisTree, report } from "../scripts/check_packed_claims.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "packed-claims-test-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("the packed packages of this tree pass the claims check", (t) => {
  const dest = tempDir(t);
  const inputs = packThisTree(repoRoot, dest);
  assert.equal(inputs.length, 4);
  const { code, text } = report(checkPackedClaims(inputs));
  assert.equal(code, 0, text);
});

for (const [name, line] of [
  ["price", "Phantom Engine ($799/enrolled node/mo)"],
  ["price", 'sku: "$799 / enrolled Linux node / month"'],
  ["enforce-claim", "Observe, Enforce, and Control on enrolled Linux hosts"],
  ["enforce-claim", "VANTIO_API_KEY is set. Enforcement is provided by Phantom Engine."],
  ["enforce-claim", "Fleet-wide discover with enforce status requires Vantio Phantom Engine."],
  ["proof", "Run `vantio prove` to export a local proof artifact from this run."],
  ["proof", 'workflow: "Governance + proof at scale"'],
  ["every-ai", "Prints every AI process and connection"],
  ["retired-loop", `Markdown ${["Sight", "Loop"].join(" ")} report`],
  // VAN-641
  ["stops-call", "Optics stops the call when the host is not allowed."],
  ["stops-call", "[ ∅ VANTIO ] VANTIO_API_KEY is set. Optics is observational and this call is not blocked."],
  ["shadow-ai", "Find Shadow AI in your fleet"],
  ["shadow-ai", "shadow_ai inventory"],
  ["kernel-simulator", "Preview with the dry-run kernel simulator"],
  ["attest-everything", "Optics attests everything the agent touched"],
]) {
  test(`negative: a tarball with "${line}" fails as ${name}`, (t) => {
    const dir = tempDir(t);
    fs.mkdirSync(path.join(dir, "package"));
    fs.writeFileSync(path.join(dir, "package", "index.js"), `// ok\nconst s = ${JSON.stringify(line)};\n`);
    const tgz = path.join(dir, "bad-1.0.0.tgz");
    execFileSync("tar", ["-czf", tgz, "-C", dir, "package"]);
    const { code, text } = report(checkPackedClaims([tgz]));
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`FAIL bad-1\\.0\\.0\\.tgz:package/index\\.js:2: ${name}`));
  });
}

test("negative: the observe-only wording and the stored workflow value pass", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "a.py"), [
    "Phantom Engine is in development (Roadmap).",
    "Run `vantio prove` to export an observation report of this run.",
    `"workflow": "${["sight", "loop"].join("_")}",`,
    "Optics observes only: it does not block, redact, or change a call.",
  ].join("\n"));
  assert.equal(report(checkPackedClaims([dir])).code, 0);
});

// VAN-641: prose-only rules. They fail in a README or a .md page and pass in
// code, where the --mcp-enforce refusal and its tests stay.
for (const [name, line] of [
  ["mcp-enforce", "Pass `--mcp-enforce` to withhold flagged MCP frames."],
  ["mcp-enforce", "Set VANTIO_MCP_INJECTION=block to stop injected frames."],
  ["mcp-enforce", "VANTIO_MCP_MODE=enforce turns on the MCP block mode."],
  ["telemetry-hosts", "The telemetry payload contains anonymousId, runtime and callCount."],
  ["telemetry-hosts", "Never sent in the usage ping: prompts or completions. The ping's fields are listed below."],
]) {
  test(`negative: a packed README with "${line}" fails as ${name}`, (t) => {
    const dir = tempDir(t);
    fs.mkdirSync(path.join(dir, "package"));
    fs.writeFileSync(path.join(dir, "package", "README.md"), `# ok\n${line}\n`);
    const tgz = path.join(dir, "bad-1.0.0.tgz");
    execFileSync("tar", ["-czf", tgz, "-C", dir, "package"]);
    const { code, text } = report(checkPackedClaims([tgz]));
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`FAIL bad-1\\.0\\.0\\.tgz:package/README\\.md:2: ${name}`));
  });
}

test("negative: VAN-641 wording that passes", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "README.md"), [
    "Optics does not stop the call.",
    "Do not claim Optics blocks, redacts, or caps spend.",
    "[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment.",
    "The telemetry payload contains anonymousId, `hosts` and callCount.",
    "Telemetry is off unless VANTIO_TELEMETRY=1.",
    "Field mapping to OpenTelemetry GenAI terms is documented separately.",
  ].join("\n"));
  // Code keeps the refusal of the removed flag.
  fs.writeFileSync(path.join(dir, "vantio.js"), 'if (a === "--mcp-enforce") fail("--mcp-enforce was removed.");\n');
  const { code, text } = report(checkPackedClaims([dir]));
  assert.equal(code, 0, text);
});

test("negative: `only` runs just the named rules", (t) => {
  const dir = tempDir(t);
  fs.writeFileSync(path.join(dir, "README.md"), "Export a proof for $999.\n");
  assert.equal(report(checkPackedClaims([dir], { only: ["shadow-ai"] })).code, 0);
  assert.equal(report(checkPackedClaims([dir])).code, 1);
});

test("negative: an input that cannot be read is exit 2, not a pass", () => {
  const { code, text } = report(checkPackedClaims([path.join(os.tmpdir(), "no-such-artifact.tgz")]));
  assert.equal(code, 2, text);
});

// VAN-583: the SDK READMEs that shipped in @vantio/agent-sdk 0.2.4 and
// vantio-agent-sdk 3.1.3 said a policy is served and fetched, and that PII is
// redacted. The code does neither. These lines are quoted from those READMEs.
const VAN583_SHIPPED_LINES = [
  ["policy-served", "Enforcement policy is served by the Phantom Engine control plane; the SDK applies it **locally** — Vantio is not a network proxy. The SDK ships two building blocks so you can fetch and enforce that policy yourself."],
  ["policy-served", "### `fetchPolicy(apiKey, opts?)` — load the cloud-managed policy"],
  ["policy-served", "GETs `/api/v1/config` with the `x-vantio-identity` header."],
  ["policy-served", "Fetches your tenant's governance policy from `GET /api/v1/config`. Fails open — if the"],
  ["redaction-claim", "// text       → \"ssn [VANTIO_REDACTED:SSN], mail [VANTIO_REDACTED:EMAIL]\""],
  ["redaction-claim", "### `redactPII(text, piiTypes?)` — strip PII locally"],
  ["redaction-claim", "        raise RuntimeError(\"OpenAI is blocked by policy\")"],
  ["redaction-claim", "    prompt = result.text   # PII scrubbed before the LLM call"],
  ["redaction-claim", "## redact_pii() — local PII scrubbing"],
  ["redaction-claim", "| `enforce` | `bool` | Master switch — when `False`, calls are observed but never blocked/redacted |"],
];

function tgzWith(dir, file, text) {
  fs.mkdirSync(path.join(dir, "package"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package", file), text);
  const tgz = path.join(dir, "sdk-1.0.0.tgz");
  execFileSync("tar", ["-czf", tgz, "-C", dir, "package"]);
  return tgz;
}

for (const [name, line] of VAN583_SHIPPED_LINES) {
  test(`VAN-583: a packed README with ${JSON.stringify(line.slice(0, 60))} fails as ${name}`, (t) => {
    const tgz = tgzWith(tempDir(t), "README.md", `# sdk\n${line}\n`);
    const { code, text } = report(checkPackedClaims([tgz]));
    assert.equal(code, 1, text);
    assert.match(text, new RegExp(`FAIL sdk-1\\.0\\.0\\.tgz:package/README\\.md:2: ${name}`));
  });
}

test("VAN-583: wheel METADATA and sdist PKG-INFO are read as prose", (t) => {
  const dir = tempDir(t);
  fs.mkdirSync(path.join(dir, "x.dist-info"));
  fs.writeFileSync(path.join(dir, "x.dist-info", "METADATA"), `Name: x\n\n${VAN583_SHIPPED_LINES[3][1]}\n`);
  fs.writeFileSync(path.join(dir, "PKG-INFO"), `Name: x\n\n${VAN583_SHIPPED_LINES[7][1]}\n`);
  const { code, text } = report(checkPackedClaims([dir]));
  assert.equal(code, 1, text);
  assert.match(text, /x\.dist-info\/METADATA:3: policy-served/);
  assert.match(text, /PKG-INFO:3: redaction-claim/);
});

test("VAN-583 negative: the same words in code are not read by the README rules", (t) => {
  const tgz = tgzWith(tempDir(t), "index.js", VAN583_SHIPPED_LINES.map(([, l]) => `// ${l}`).join("\n"));
  const { code, text } = report(checkPackedClaims([tgz]));
  assert.equal(code, 0, text);
});

test("VAN-583 negative: the rewritten placeholder copy passes", (t) => {
  for (const file of ["packages/vantio-agent-sdk/README.md", "packages/vantio-agent-sdk-py/README.md"]) {
    const text = fs.readFileSync(path.join(repoRoot, file), "utf8");
    assert.match(text, /Roadmap: a control-plane policy service and local redaction are part of Phantom Engine, which is in development/, file);
    assert.doesNotMatch(text, /\/api\/v1\/config/, file);
  }
  const tgz = tgzWith(tempDir(t), "README.md", [
    "`fetchPolicy(apiKey, opts?)` makes no network call and does not send `apiKey`.",
    "`redactPII(text, piiTypes?)` does not change the text.",
    "Optics observes only: it does not block, redact, or change a call.",
    "Roadmap: a control-plane policy service and local redaction are part of Phantom Engine, which is in development.",
  ].join("\n"));
  assert.equal(report(checkPackedClaims([tgz])).code, 0);
});
