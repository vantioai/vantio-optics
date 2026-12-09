#!/usr/bin/env node
/**
 * Offline check (VAN-582): retired product names stay out of the files that
 * ship in the npm packages, the Python wheel and the editor extension.
 * Modelled on vantio-open-core scripts/release/check_retired_name.mjs.
 *
 *   node scripts/check_shipped_names.mjs
 *
 * Patterns, run on every line of every SHIPPED file:
 *   sight-loop          "Sight Loop" in any case, with a space, hyphen,
 *                       underscore or nothing between the words.
 *   shadow-ai-discover  "Shadow AI Discover" in any case and spacing.
 *   enforce-product     "Enforce" as a product or tier name: "Observe, Enforce",
 *                       "Enforce and Control", "(Enforce)", "Enforce tier",
 *                       or the quoted value "Enforce" (for example a plane).
 *                       Capital E only, so the --mcp-enforce flag, the
 *                       "enforce" policy mode and code comments about that
 *                       mode do not match.
 *
 * SHIPPED lists files and directories. Every file under a listed directory is
 * read, so a new source file gets the same check. Binary files are skipped.
 *
 * ALLOW lists text kept on purpose in a given file. That text is cut from the
 * line before the patterns run, so anything else on the same line still
 * counts.
 *
 * PENDING lists files that still carry a retired name in text that another
 * open pull request already changes, with the most hits allowed. A pending
 * file may have fewer hits than its limit, never more. Once all of those pull
 * requests land, the limits drop to 0 and the entries can go.
 *
 * Exit 0: every listed path was read and nothing was found. Exit 1: at least
 * one hit, each printed as `FAIL path:line: pattern`. Exit 2: no hit, and a
 * listed path is missing. Exit 2 is not a pass.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const PATTERNS = [
  ["sight-loop", /sight[\s_-]*loop/i],
  ["shadow-ai-discover", /shadow[\s_-]*ai[\s_-]*discover/i],
  [
    "enforce-product",
    /Observe,?\s+(?:\+\s+)?Enforce\b|\bEnforce,?\s+(?:and|&|\+)\s+Control\b|\(Enforce\)|\bEnforce\s+(?:tier|plane|product|SKU|function set)\b|["'`]Enforce["'`]/,
  ],
];

export const SHIPPED = [
  "packages/vantio-cli/bin",
  "packages/vantio-cli/README.md",
  "packages/vantio-cli/package.json",
  "packages/vantio-optics-mcp/bin",
  "packages/vantio-optics-mcp/src",
  "packages/vantio-optics-mcp/README.md",
  "packages/vantio-optics-mcp/package.json",
  "packages/vantio-optics-mcp/server.json",
  "packages/vantio-agent-sdk/src",
  "packages/vantio-agent-sdk/README.md",
  "packages/vantio-agent-sdk/package.json",
  "packages/vantio-agent-sdk-py/vantio",
  "packages/vantio-agent-sdk-py/README.md",
  "packages/vantio-agent-sdk-py/pyproject.toml",
  "extensions/vantio-optics/extension.js",
  "extensions/vantio-optics/package.json",
  "extensions/vantio-optics/README.md",
];

/** Kept on purpose, per file. */
export const ALLOW = {
  // The stored `workflow` value in Python run files. Readers and the manual
  // document it as leftover storage. Changing it changes the record format,
  // which is an owner decision (VAN-582).
  "packages/vantio-agent-sdk-py/vantio/_http_observe.py": ['"workflow": "sight_loop"'],
};

/**
 * Hits that open pull requests already remove, as file -> most hits allowed.
 * vantio-optics#64 (VAN-383): package descriptions and keywords, server.json,
 *   the MCP README, tool descriptions and tool output, extension.js.
 * vantio-optics#77: the "Shadow AI Discover" note in optics_discover_local
 *   (#64 keeps the name in its new wording).
 * vantio-optics#76: the MCP README Enforce lines and the Node and Python SDK
 *   README first lines (#19 and #63 change the SDK README lines too).
 */
export const PENDING = {
  "extensions/vantio-optics/extension.js": 2,
  "extensions/vantio-optics/package.json": 2,
  "packages/vantio-agent-sdk/package.json": 2,
  "packages/vantio-agent-sdk/README.md": 1,
  "packages/vantio-agent-sdk-py/pyproject.toml": 2,
  "packages/vantio-agent-sdk-py/README.md": 1,
  "packages/vantio-optics-mcp/README.md": 3,
  "packages/vantio-optics-mcp/package.json": 1,
  "packages/vantio-optics-mcp/server.json": 1,
  "packages/vantio-optics-mcp/bin/vantio-optics-mcp.js": 1,
  "packages/vantio-optics-mcp/src/runs.js": 4,
  "packages/vantio-optics-mcp/src/server.js": 5,
};

const SKIP_DIRS = new Set(["node_modules", ".git", "__pycache__", "dist"]);

function* walk(root, rel) {
  for (const entry of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const child = `${rel}/${entry.name}`;
    if (entry.isDirectory()) yield* walk(root, child);
    else if (entry.isFile()) yield child;
  }
}

/** @returns {string | null} null for a binary file */
function readText(file) {
  const data = fs.readFileSync(file);
  if (data.subarray(0, 1024).includes(0)) return null;
  return data.toString("utf8");
}

/**
 * @param {string} root
 * @param {{ shipped?: string[], allow?: Record<string, string[]>, pending?: Record<string, number> }} [options]
 */
export function checkShippedNames(root, options = {}) {
  const shipped = options.shipped ?? SHIPPED;
  const allow = options.allow ?? ALLOW;
  const pending = options.pending ?? PENDING;
  const hits = [];
  const problems = [];
  const files = [];
  for (const entry of shipped) {
    const full = path.join(root, entry);
    if (!fs.existsSync(full)) {
      problems.push(`${entry}: missing`);
      continue;
    }
    if (fs.statSync(full).isDirectory()) files.push(...walk(root, entry));
    else files.push(entry);
  }

  let read = 0;
  for (const relative of files) {
    const text = readText(path.join(root, relative));
    if (text === null) continue;
    read += 1;
    const kept = allow[relative] ?? [];
    const found = [];
    text.split(/\r?\n/).forEach((original, index) => {
      let line = original;
      for (const item of kept) line = line.split(item).join("");
      for (const [name, pattern] of PATTERNS) {
        if (pattern.test(line)) found.push(`${relative}:${index + 1}: ${name}`);
      }
    });
    const limit = pending[relative] ?? 0;
    if (found.length > limit) hits.push(...found);
  }
  return { files: read, hits, problems };
}

/** @param {{ files: number, hits: string[], problems: string[] }} result */
export function report(result) {
  const lines = [
    `shipped-names files=${result.files} hits=${result.hits.length} cannot_run=${result.problems.length}`,
    ...result.hits.map((hit) => `FAIL ${hit}`),
    ...result.problems.map((problem) => `cannot run: ${problem}`),
  ];
  const code = result.hits.length ? 1 : result.problems.length ? 2 : 0;
  return { code, text: lines.join("\n") };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const { code, text } = report(checkShippedNames(root));
  console.log(text);
  process.exit(code);
}
