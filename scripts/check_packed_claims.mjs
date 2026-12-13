#!/usr/bin/env node
/**
 * Claims check on what ships (VAN-582, VAN-601, VAN-611, VAN-583).
 *
 * Reads the packed artifacts and fails on wording Optics must not ship:
 * prices, a present-tense claim that Optics or Phantom Engine enforces,
 * blocks or protects, "proof" for an observation report, "every AI", and
 * the retired loop name. In README and other prose files (VAN-583) it also
 * fails on SDK copy that says a policy is served or fetched from a control
 * plane, or that text is redacted or scrubbed: the shipped SDKs do neither.
 *
 *   node scripts/check_packed_claims.mjs <file.tgz|file.whl|file.tar.gz|dir> ...
 *   node scripts/check_packed_claims.mjs            # packs this tree first
 *
 * With no arguments it runs `npm pack` for @vantio/cli, @vantio/agent-sdk
 * (whatever `dist/` holds) and @vantio/optics-mcp into a temp folder, and reads
 * the Python SDK's wheel and sdist sources (vantio/, README.md, pyproject.toml,
 * CHANGELOG.md).
 *
 * Exit 0: every input was read and nothing matched. Exit 1: at least one
 * hit, printed as `FAIL <artifact>:<file>:<line>: <pattern>`. Exit 2: no hit,
 * but an input could not be read. Exit 2 is not a pass.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PATTERNS = [
  ["price", /\$\s?\d{2,}|\/\s?(?:enrolled\s+)?(?:Linux\s+)?node\s?\/\s?mo(?:nth)?\b|\bper (?:enrolled )?node\b/i],
  [
    "enforce-claim",
    /Observe,?\s+(?:\+\s+)?Enforce\b|Enforcement (?:is provided|requires)|enforce status|Phantom Engine (?:blocks|enforces|protects|prevents|provides|covers|is runtime protection)/i,
  ],
  ["proof", /\bproofs?\b|auditor-ready|Governance \+ proof/i],
  ["every-ai", /\bevery AI\b/i],
  ["retired-loop", /sight[\s_-]*loop/i],
];

/**
 * VAN-583: prose only (README, .md, .txt, METADATA, PKG-INFO). The SDK code
 * keeps fetchPolicy/redactPII as warning placeholders, so code is not read.
 */
export const README_PATTERNS = [
  [
    "policy-served",
    /(?:enforcement|governance) policy (?:is )?(?:served|managed|provided|fetched)|served by (?:the )?Phantom Engine|\bfetch and enforce\b|cloud-managed policy|tenant's governance policy|\b(?:GETs?|Fetch(?:es)?|Loads?)\b[^.\n]*\/api\/v1\/config/i,
  ],
  [
    "redaction-claim",
    /\[VANTIO_REDACTED:|\bPII scrub|\bscrub(?:s|bing|bed)? PII|PII scrubbed|\bstrip(?:s|ping)? PII|blocked by policy|never blocked\/redacted/i,
  ],
];

const README_FILE = /\.(?:md|txt)$|(?:^|\/)(?:METADATA|PKG-INFO|README)$/;

/** Text kept on purpose, cut from the line before the patterns run. */
export const ALLOW = [
  // The stored `workflow` value in Python run files (see check_shipped_names.mjs).
  `"workflow": "${["sight", "loop"].join("_")}"`,
];

const TEXT_EXT = /\.(?:js|cjs|mjs|ts|d\.ts|json|md|txt|py|pyi|toml|cfg|html|css|yml|yaml)$|(?:^|\/)(?:METADATA|PKG-INFO|README|LICENSE)$/;

function walk(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) {
      if (entry.name === "node_modules" || entry.name === "__pycache__") continue;
      out.push(...walk(full));
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function extract(input, tmp) {
  const dest = fs.mkdtempSync(path.join(tmp, "a-"));
  if (/\.(?:tgz|tar\.gz)$/.test(input)) {
    execFileSync("tar", ["-xzf", input, "-C", dest]);
  } else if (/\.whl$/.test(input)) {
    execFileSync("python3", ["-I", "-m", "zipfile", "-e", input, dest]);
  } else {
    throw new Error("not a .tgz, .tar.gz or .whl file");
  }
  return dest;
}

/**
 * @param {string[]} inputs  artifacts or directories
 * @returns {{ read: number, files: number, hits: string[], problems: string[] }}
 */
export function checkPackedClaims(inputs) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "packed-claims-"));
  const hits = [];
  const problems = [];
  let read = 0;
  let files = 0;
  try {
    for (const input of inputs) {
      let root;
      try {
        root = fs.statSync(input).isDirectory() ? input : extract(input, tmp);
      } catch (err) {
        problems.push(`${input}: ${err && err.message ? err.message.split("\n")[0] : "unreadable"}`);
        continue;
      }
      read += 1;
      const label = path.basename(input);
      for (const file of walk(root)) {
        const rel = path.relative(root, file);
        if (!TEXT_EXT.test(rel)) continue;
        const buf = fs.readFileSync(file);
        if (buf.subarray(0, 1024).includes(0)) continue;
        files += 1;
        buf.toString("utf8").split(/\r?\n/).forEach((original, index) => {
          let line = original;
          for (const item of ALLOW) line = line.split(item).join("");
          for (const [name, pattern] of PATTERNS) {
            if (pattern.test(line)) hits.push(`${label}:${rel}:${index + 1}: ${name}`);
          }
          if (README_FILE.test(rel)) {
            for (const [name, pattern] of README_PATTERNS) {
              if (pattern.test(line)) hits.push(`${label}:${rel}:${index + 1}: ${name}`);
            }
          }
        });
      }
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  return { read, files, hits, problems };
}

export function report(result) {
  const lines = [
    `packed-claims inputs=${result.read} files=${result.files} hits=${result.hits.length} cannot_read=${result.problems.length}`,
    ...result.hits.map((hit) => `FAIL ${hit}`),
    ...result.problems.map((p) => `cannot read: ${p}`),
  ];
  const code = result.hits.length ? 1 : result.problems.length ? 2 : 0;
  return { code, text: lines.join("\n") };
}

/** Pack this tree's npm packages and list the Python wheel sources. */
export function packThisTree(root, dest) {
  const inputs = [];
  for (const pkg of ["vantio-cli", "vantio-agent-sdk", "vantio-optics-mcp"]) {
    const out = execFileSync("npm", ["pack", "--silent", "--pack-destination", dest], {
      cwd: path.join(root, "packages", pkg),
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim().split("\n").pop();
    inputs.push(path.join(dest, out));
  }
  const py = path.join(root, "packages", "vantio-agent-sdk-py");
  const pyDir = fs.mkdtempSync(path.join(dest, "py-"));
  fs.cpSync(path.join(py, "vantio"), path.join(pyDir, "vantio"), { recursive: true, filter: (s) => !/__pycache__/.test(s) });
  for (const f of ["README.md", "pyproject.toml", "CHANGELOG.md"]) fs.copyFileSync(path.join(py, f), path.join(pyDir, f));
  inputs.push(pyDir);
  return inputs;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let inputs = process.argv.slice(2);
  let dest = null;
  if (inputs.length === 0) {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
    dest = fs.mkdtempSync(path.join(os.tmpdir(), "packed-claims-src-"));
    inputs = packThisTree(root, dest);
  }
  const { code, text } = report(checkPackedClaims(inputs));
  if (dest) fs.rmSync(dest, { recursive: true, force: true });
  console.log(text);
  process.exit(code);
}
