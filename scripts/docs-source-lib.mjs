// Checks that bind the Optics docs to the package source (VAN-731).
//
// Ported from vantio-open-core `docs/scripts/docs-release-lib.mjs` (main
// a56bdfe2), which ran them while the Optics packages lived there. The specs
// are in scripts/docs-source/*.json and name this repository's docs and source.
// Each check returns a list of problems; an empty list passes.
//
// Differences from open-core, all stricter or adapted to this tree's docs:
// - exports: each package's names must be in that package's own README.
// - removed names: lines inside fenced code blocks are not headings.
// - env vars: every VANTIO_* or DO_NOT_TRACK name in runtime source must be in
//   the catalog, every catalog name must be read, and each public name must
//   be in the doc the catalog names for it.
// - status tokens: also the `--json` schema id, every status literal the
//   source writes, and every `action_taken` value in the SDK examples.
// - supported paths: each path names the doc that describes it.
// - LLM hosts: every host must also be listed in the supported-paths doc.
// - packaging: also the Python wheel and sdist as built, in the Python tests.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative, sep } from "node:path";

const SKIP_DIRS = new Set([".git", "node_modules", "__pycache__", ".pytest_cache", "dist"]);
const SOURCE_EXT = /\.(?:c?js|mjs|ts|py)$/;

export function readJson(root, rel) {
  return JSON.parse(readFileSync(join(root, rel), "utf8"));
}

export function readText(root, rel) {
  return readFileSync(join(root, rel), "utf8");
}

function posix(rel) {
  return rel.split(sep).join("/");
}

function sameSet(left, right) {
  const a = [...new Set(left)].sort();
  const b = [...new Set(right)].sort();
  return a.length === b.length && a.every((item, index) => item === b[index]);
}

export function setDiff(expected, actual) {
  const exp = new Set(expected);
  const act = new Set(actual);
  return {
    missing: [...exp].filter((item) => !act.has(item)).sort(),
    unexpected: [...act].filter((item) => !exp.has(item)).sort(),
  };
}

export function hasToken(text, name) {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(text);
}

function walkFiles(dir, out = []) {
  if (!existsSync(dir)) return out;
  if (statSync(dir).isFile()) {
    out.push(dir);
    return out;
  }
  for (const ent of readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(ent.name) || ent.name.endsWith(".egg-info")) continue;
    const abs = join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, out);
    else if (ent.isFile()) out.push(abs);
  }
  return out;
}

function sourceFiles(root, dirs) {
  const out = [];
  for (const dir of dirs) {
    const abs = join(root, dir);
    if (!existsSync(abs)) throw new Error(`scan path ${dir} does not exist`);
    for (const file of walkFiles(abs)) if (SOURCE_EXT.test(file)) out.push(file);
  }
  return out;
}

// ---------------------------------------------------------------- exports

function tsExportNames(source) {
  return [...source.matchAll(/^export (?:async )?(?:function|const|class|type|interface|enum) ([A-Za-z0-9_]+)/gm)].map(
    (match) => match[1],
  );
}

function pythonAllNames(source) {
  const block = source.match(/__all__\s*=\s*\[([\s\S]*?)\]/);
  if (!block) return [];
  return [...block[1].matchAll(/["']([A-Za-z0-9_]+)["']/g)].map((match) => match[1]);
}

export function exportedNames(source, kind) {
  return kind === "python-all" ? pythonAllNames(source) : tsExportNames(source);
}

// A removed name may appear only under a heading that marks history or a
// migration. Fenced code is not a heading, so `# v2` inside a code block does
// not open a historical section.
export function removedNameViolations(text, removedNames, headingPattern) {
  const historical = new RegExp(headingPattern, "i");
  let heading = "";
  let fenced = false;
  const hits = [];
  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      fenced = !fenced;
    } else if (!fenced) {
      const match = /^(#{1,6})\s+(.*)$/.exec(line);
      if (match) {
        heading = match[2];
        continue;
      }
    }
    if (historical.test(heading)) continue;
    for (const name of removedNames) if (line.includes(name)) hits.push(name);
  }
  return [...new Set(hits)];
}

export function publicExportProblems(root, spec) {
  const problems = [];
  for (const pkg of spec.packages) {
    const found = exportedNames(readText(root, pkg.source), pkg.kind);
    const diff = setDiff(pkg.names, found);
    if (diff.missing.length || diff.unexpected.length) {
      problems.push(`${pkg.id} exports drifted; missing [${diff.missing.join(", ")}] unexpected [${diff.unexpected.join(", ")}]`);
    }
    const doc = readText(root, pkg.doc);
    for (const name of pkg.names) {
      if (!hasToken(doc, name)) problems.push(`${pkg.id} export ${name} is not in ${pkg.doc}`);
    }
    for (const removed of spec.removed) {
      if (found.includes(removed)) problems.push(`${pkg.id} still exports removed name ${removed}`);
    }
  }
  for (const rel of spec.removed_docs) {
    const hits = removedNameViolations(readText(root, rel), spec.removed, spec.historical_heading);
    if (hits.length) problems.push(`${rel} names removed ${hits.join(", ")} outside a historical section`);
  }
  return problems;
}

// ---------------------------------------------------------------- env vars

const ENV_NAME = "(VANTIO_[A-Z0-9_]+|DO_NOT_TRACK)";
const ENV_READS = [
  new RegExp(`\\benv\\.${ENV_NAME}\\b`, "g"),
  new RegExp(`\\benv\\[\\s*["']${ENV_NAME}["']\\s*\\]`, "g"),
  new RegExp(`environ(?:\\.get|\\.setdefault|\\.pop)?\\(\\s*["']${ENV_NAME}["']`, "g"),
  new RegExp(`environ\\[\\s*["']${ENV_NAME}["']\\s*\\]`, "g"),
  new RegExp(`getenv\\(\\s*["']${ENV_NAME}["']`, "g"),
];

export function scanEnvNames(root, dirs) {
  const mentioned = new Set();
  const read = new Set();
  for (const file of sourceFiles(root, dirs)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(new RegExp(`\\b${ENV_NAME}\\b`, "g"))) mentioned.add(match[1]);
    for (const re of ENV_READS) for (const match of text.matchAll(re)) read.add(match[1]);
  }
  return { mentioned, read };
}

export function envVarProblems(root, spec) {
  const problems = [];
  const { mentioned, read } = scanEnvNames(root, spec.scan);
  const catalog = new Map(spec.vars.map((item) => [item.name, item]));
  if (catalog.size !== spec.vars.length) problems.push("env catalog lists a name twice");
  const notCataloged = [...mentioned].filter((name) => !catalog.has(name)).sort();
  if (notCataloged.length) problems.push(`runtime env vars missing from catalog: ${notCataloged.join(", ")}`);
  const notRead = [...catalog.keys()].filter((name) => !read.has(name)).sort();
  if (notRead.length) problems.push(`catalog names not read in runtime code: ${notRead.join(", ")}`);
  for (const item of spec.vars) {
    if (item.audience === "internal" || item.audience === "removed") {
      if (!item.reason || !String(item.reason).trim()) problems.push(`${item.name} ${item.audience} var needs a reason`);
      continue;
    }
    if (item.audience !== "public") {
      problems.push(`${item.name} has unknown audience ${item.audience}`);
      continue;
    }
    if (!Array.isArray(item.docs) || item.docs.length === 0) {
      problems.push(`${item.name} public var names no doc`);
      continue;
    }
    for (const rel of item.docs) {
      if (!hasToken(readText(root, rel), item.name)) problems.push(`${item.name} is not documented in ${rel}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- status tokens

function quotedStrings(block) {
  return [...block.matchAll(/"([^"]+)"/g)].map((match) => match[1]);
}

function dictKeys(block) {
  return [...block.matchAll(/"([^"]+)"\s*:/g)].map((match) => match[1]);
}

function extractBlock(source, start, end) {
  const from = source.indexOf(start);
  if (from < 0) return null;
  const to = source.indexOf(end, from + start.length);
  if (to < 0) return null;
  return source.slice(from + start.length, to);
}

function extractVocabulary(source) {
  const block = source.match(/const VOCABULARY = Object\.freeze\(\[([\s\S]*?)\]\)/);
  return block ? quotedStrings(block[1]) : [];
}

function extractActionTokens(source) {
  const block = source.match(/export type VantioActionTaken =([\s\S]*?);/);
  return block ? quotedStrings(block[1]) : [];
}

function constString(source, name) {
  const match = new RegExp(`const ${name} = "([^"]+)"`).exec(source);
  return match ? match[1] : null;
}

const STATUS_LITERAL = /\b(?:optics_status|application_status|opticsStatus|applicationStatus)["']?\s*[:=]\s*["']([A-Za-z_]+)["']/g;
const ACTION_LITERAL = /\baction_taken["']?\s*[:=]\s*["']([A-Za-z_]+)["']/g;

export function statusTokenProblems(root, spec) {
  const problems = [];
  const displaySource = readText(root, spec.display_source);
  const display = extractVocabulary(displaySource);
  const displayDiff = setDiff(spec.display_tokens, display);
  if (displayDiff.missing.length || displayDiff.unexpected.length) {
    problems.push(`display tokens drifted; missing [${displayDiff.missing.join(", ")}] unexpected [${displayDiff.unexpected.join(", ")}]`);
  }
  if (constString(displaySource, "SCHEMA_STATUS") !== spec.schema_status) {
    problems.push(`SCHEMA_STATUS in ${spec.display_source} is not ${spec.schema_status}`);
  }
  if (constString(displaySource, "CLI_SCHEMA") !== spec.cli_schema) {
    problems.push(`CLI_SCHEMA in ${spec.display_source} is not ${spec.cli_schema}`);
  }
  const displayDoc = readText(root, spec.display_doc);
  if (!displayDoc.includes(spec.schema_status)) problems.push(`${spec.display_doc} missing schema_status ${spec.schema_status}`);
  if (!displayDoc.includes(spec.cli_schema)) problems.push(`${spec.display_doc} missing --json schema ${spec.cli_schema}`);
  for (const token of spec.display_tokens) {
    if (!hasToken(displayDoc, token)) problems.push(`display token ${token} is not in ${spec.display_doc}`);
  }
  const allowed = new Set(spec.display_tokens);
  for (const file of sourceFiles(root, spec.status_literal_scan)) {
    const text = readFileSync(file, "utf8");
    for (const match of text.matchAll(STATUS_LITERAL)) {
      if (!allowed.has(match[1])) problems.push(`${posix(relative(root, file))} writes status ${match[1]}, not a display token`);
    }
  }

  const actions = extractActionTokens(readText(root, spec.action_source));
  const actionDiff = setDiff(spec.action_tokens, actions);
  if (actionDiff.missing.length || actionDiff.unexpected.length) {
    problems.push(`action tokens drifted; missing [${actionDiff.missing.join(", ")}] unexpected [${actionDiff.unexpected.join(", ")}]`);
  }
  const actionDoc = readText(root, spec.action_doc);
  for (const token of spec.action_tokens) {
    if (!hasToken(actionDoc, token)) problems.push(`action token ${token} is not in ${spec.action_doc}`);
  }
  const actionSet = new Set(spec.action_tokens);
  for (const rel of [spec.action_source, spec.action_doc]) {
    for (const match of readText(root, rel).matchAll(ACTION_LITERAL)) {
      if (!actionSet.has(match[1])) problems.push(`${rel} uses action_taken ${match[1]}, not a VantioActionTaken value`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- supported paths

function collapseWs(text) {
  return text.replace(/\s+/g, " ").trim();
}

function leadingProse(source) {
  const text = source.replace(/^﻿/, "");
  const doc = text.match(/^"""([\s\S]*?)"""/) || text.match(/^'''([\s\S]*?)'''/);
  if (doc) return doc[1];
  const buf = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("//")) buf.push(line.replace(/^\/\/\s?/, ""));
    else if (line.startsWith("#") && !line.startsWith("#!")) buf.push(line.replace(/^#\s?/, ""));
    else if (buf.length === 0 && line.trim() === "") continue;
    else break;
  }
  return buf.join("\n");
}

function isPathContinuation(after) {
  const s = after.replace(/^\s+/, "");
  if (!s) return false;
  if (s.startsWith("|") || s.startsWith("/")) return true;
  if (s.startsWith("()")) return true;
  const and = s.match(/^and\s+([A-Za-z_][A-Za-z0-9_]*)/);
  if (and) {
    const prose = new Set(["observe", "the", "a", "an", "not", "file", "inline"]);
    if (!prose.has(and[1])) return true;
  }
  if (/^,\s*(?:and\s+)?(?:curl|wget|httpie|aria2c)\b/.test(s)) return true;
  const word = s.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  if (!word) return false;
  const rest = s.slice(word[1].length);
  if (rest.startsWith("/")) return true;
  if (rest.startsWith(".") && /^[A-Za-z_]/.test(rest.slice(1))) return true;
  if (rest.startsWith("()")) return true;
  return false;
}

function boundedIndex(haystack, needle, from) {
  let at = from;
  while (at < haystack.length) {
    const index = haystack.indexOf(needle, at);
    if (index < 0) return -1;
    const prev = index === 0 ? "" : haystack[index - 1];
    if (!/[A-Za-z0-9_]/.test(prev)) return index;
    at = index + 1;
  }
  return -1;
}

function needleHaystack(source, needle) {
  const collapsedNeedle = collapseWs(needle);
  const prose = collapseWs(leadingProse(source));
  if (boundedIndex(prose, collapsedNeedle, 0) >= 0) return prose;
  return collapseWs(source);
}

// A needle fails when every bounded match is only the start of a longer path clause.
export function needleIsTruncatedPrefix(source, needle) {
  const collapsedNeedle = collapseWs(needle);
  if (!collapsedNeedle) return true;
  const haystack = needleHaystack(source, needle);
  let from = 0;
  let matches = 0;
  while (from < haystack.length) {
    const at = boundedIndex(haystack, collapsedNeedle, from);
    if (at < 0) break;
    matches += 1;
    if (!isPathContinuation(haystack.slice(at + collapsedNeedle.length))) return false;
    from = at + 1;
  }
  return matches > 0;
}

function sourceHasNeedle(source, needle) {
  return boundedIndex(needleHaystack(source, needle), collapseWs(needle), 0) >= 0;
}

export function supportedPathProblems(root, spec) {
  const problems = [];
  const ids = new Set();
  for (const path of spec.paths) {
    if (ids.has(path.id)) problems.push(`${path.id} is listed twice`);
    ids.add(path.id);
    const source = readText(root, path.source);
    if (!sourceHasNeedle(source, path.source_needle)) {
      problems.push(`${path.id} source needle missing in ${path.source}`);
    } else if (needleIsTruncatedPrefix(source, path.source_needle)) {
      problems.push(`${path.id} source needle is a prefix of a longer path sentence in ${path.source}`);
    }
    if (!collapseWs(readText(root, path.doc)).includes(collapseWs(path.doc_phrase))) {
      problems.push(`${path.id} doc phrase missing in ${path.doc}`);
    }
    if (path.state !== "supported" && path.state !== "unsupported") problems.push(`${path.id} has unknown state ${path.state}`);
  }
  for (const path of spec.paths) {
    const needle = collapseWs(path.source_needle);
    for (const other of spec.paths) {
      if (path.source !== other.source || path.id === other.id) continue;
      const longer = collapseWs(other.source_needle);
      if (needle === longer) continue;
      if (longer.startsWith(needle) && isPathContinuation(longer.slice(needle.length))) {
        problems.push(`${path.id} source needle is a prefix of ${other.id}`);
      }
    }
  }
  return problems;
}

export function hostCatalogProblems(root, spec) {
  const problems = [];
  for (const source of spec.sources) {
    const block = extractBlock(readText(root, source.file), source.start, source.end);
    if (block == null) {
      problems.push(`could not extract ${source.id} from ${source.file}`);
      continue;
    }
    const found = source.extract === "dict-keys" ? dictKeys(block) : quotedStrings(block);
    const diff = setDiff(spec.hosts, found);
    if (diff.missing.length || diff.unexpected.length || found.length !== new Set(found).size) {
      problems.push(`${source.id} host catalog drifted; missing [${diff.missing.join(", ")}] unexpected [${diff.unexpected.join(", ")}]`);
    }
  }
  const doc = readText(root, spec.doc);
  for (const host of spec.hosts) {
    if (!doc.includes(`\`${host}\``)) problems.push(`host ${host} is not listed in ${spec.doc}`);
  }
  return problems;
}

// ---------------------------------------------------------------- packaging

export function npmPackPaths(pkgDir) {
  const result = spawnSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: pkgDir,
    encoding: "utf8",
    timeout: 60000,
  });
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || "npm pack --dry-run failed").trim());
  const start = result.stdout.indexOf("[");
  const parsed = JSON.parse(start >= 0 ? result.stdout.slice(start) : result.stdout);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return entry.files.map((file) => file.path);
}

export function denialHits(paths, denies) {
  const hits = [];
  for (const rel of paths) {
    const normalized = posix(rel);
    if (normalized.split("/").includes("..")) hits.push(`${normalized} escapes the package`);
    for (const deny of denies) if (normalized.includes(deny)) hits.push(`${normalized} matches ${deny}`);
  }
  return hits;
}

function tomlStringList(text, key) {
  const match = text.match(new RegExp(`${key}\\s*=\\s*\\[([^\\]]*)\\]`));
  return match ? [...match[1].matchAll(/"([^"]+)"/g)].map((item) => item[1]) : [];
}

// The npm packages are packed here. The Python wheel and sdist are built and
// read by packages/vantio-agent-sdk-py/tests/test_packaging_exclusion.py,
// which runs in the test-python job where `build` is installed. This side
// checks the declared wheel packages and every file the sdist could take.
export function packagingProblems(root, spec, packPaths = npmPackPaths) {
  const problems = [];
  const denies = [...spec.path_denies, ...spec.customer_denies];
  for (const pkg of spec.public_packages) {
    const dir = join(root, pkg.path);
    if (pkg.kind === "npm") {
      let paths;
      try {
        paths = packPaths(dir);
      } catch (err) {
        problems.push(`${pkg.id}: npm pack failed: ${err.message}`);
        continue;
      }
      if (!paths.length) problems.push(`${pkg.id}: npm pack listed no files`);
      const hits = denialHits(paths, denies);
      if (hits.length) problems.push(`${pkg.id}: ${hits.join(", ")}`);
    } else if (pkg.kind === "python") {
      const pyproject = readText(root, join(pkg.path, "pyproject.toml"));
      const packages = tomlStringList(pyproject, "packages");
      if (!sameSet(packages, pkg.wheel_packages)) {
        problems.push(`${pkg.id} wheel packages [${packages.join(", ")}] != [${pkg.wheel_packages.join(", ")}]`);
      }
      const all = walkFiles(dir).map((abs) => posix(relative(dir, abs)));
      const hits = denialHits(all, denies);
      if (hits.length) problems.push(`${pkg.id}: ${hits.join(", ")}`);
    } else {
      problems.push(`${pkg.id} unknown kind ${pkg.kind}`);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- all

export const SPEC_DIR = "scripts/docs-source";

export function loadSpecs(root) {
  return {
    exports: readJson(root, `${SPEC_DIR}/public-exports.json`),
    env: readJson(root, `${SPEC_DIR}/env-vars.json`),
    status: readJson(root, `${SPEC_DIR}/status-tokens.json`),
    paths: readJson(root, `${SPEC_DIR}/supported-paths.json`),
    hosts: readJson(root, `${SPEC_DIR}/llm-hosts.json`),
    packaging: readJson(root, `${SPEC_DIR}/packaging-exclusion.json`),
  };
}

function run(fn) {
  try {
    return fn();
  } catch (err) {
    return [`check threw: ${err.message}`];
  }
}

export function checkDocsSource(root, { specs = loadSpecs(root), packPaths } = {}) {
  const checks = [
    ["public-exports-documented", () => publicExportProblems(root, specs.exports)],
    ["env-vars-documented", () => envVarProblems(root, specs.env)],
    ["status-tokens-documented", () => statusTokenProblems(root, specs.status)],
    [
      "supported-paths-match-catalogs",
      () => [...supportedPathProblems(root, specs.paths), ...hostCatalogProblems(root, specs.hosts)],
    ],
    ["public-packages-exclude-internal-docs", () => packagingProblems(root, specs.packaging, packPaths)],
  ].map(([id, fn]) => {
    const problems = run(fn);
    return { id, ok: problems.length === 0, problems };
  });
  return { ok: checks.every((check) => check.ok), checks };
}
