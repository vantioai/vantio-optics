// VAN-729 follow-up: npm/PyPI publish metadata must name vantio-optics, not the
// archived private vantio-open-core repo (registry records for old versions
// cannot be edited; the next upload uses these files).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OPTICS_REPO = "https://github.com/vantioai/vantio-optics";
const OPTICS_ISSUES = `${OPTICS_REPO}/issues`;
const OPEN_CORE = "vantio-open-core";

const PACKAGE_JSON_PATHS = [
  "package.json",
  "packages/vantio-cli/package.json",
  "packages/vantio-agent-sdk/package.json",
  "packages/vantio-optics-mcp/package.json",
  "extensions/vantio-optics/package.json",
];

const PACKAGE_READMES = [
  "packages/vantio-cli/README.md",
  "packages/vantio-agent-sdk/README.md",
  "packages/vantio-agent-sdk-py/README.md",
  "packages/vantio-optics-mcp/README.md",
  "extensions/vantio-optics/README.md",
];

function readJson(rel) {
  return JSON.parse(fs.readFileSync(path.join(root, rel), "utf8"));
}

/** Strings in publish metadata that must not name open-core. */
export function packageJsonPublishProblems(pkg, label) {
  const problems = [];
  if (!pkg) return [`${label}: not an object`];
  for (const field of ["homepage", "bugs"]) {
    const val = pkg[field];
    const url = typeof val === "string" ? val : val?.url;
    if (typeof url === "string" && url.includes(OPEN_CORE)) {
      problems.push(`${label}: ${field} points at open-core (${url})`);
    }
  }
  const repo = pkg.repository;
  const repoUrl = typeof repo === "string" ? repo : repo?.url;
  if (typeof repoUrl === "string") {
    if (repoUrl.includes(OPEN_CORE)) {
      problems.push(`${label}: repository points at open-core (${repoUrl})`);
    } else if (!repoUrl.includes("vantio-optics")) {
      problems.push(`${label}: repository must name vantio-optics (${repoUrl})`);
    }
  } else {
    problems.push(`${label}: repository url missing`);
  }
  return problems;
}

export function pyprojectUrlProblems(text, label) {
  const problems = [];
  const section = /\[project\.urls\]([\s\S]*?)(?:\n\[|\n*$)/.exec(text);
  if (!section) return [`${label}: [project.urls] missing`];
  for (const line of section[1].split("\n")) {
    const m = /^(\w[\w ]*)\s*=\s*"([^"]+)"/.exec(line.trim());
    if (!m) continue;
    const [, name, url] = m;
    if (url.includes(OPEN_CORE)) problems.push(`${label}: ${name} points at open-core (${url})`);
    if (/Repository|Issues|Source|Homepage/i.test(name) && /github\.com\/vantioai\//.test(url) && !url.includes("vantio-optics")) {
      problems.push(`${label}: ${name} must name vantio-optics (${url})`);
    }
  }
  const repo = /Repository\s*=\s*"([^"]+)"/.exec(text);
  if (!repo) problems.push(`${label}: Repository url missing`);
  else if (repo[1] !== OPTICS_REPO) problems.push(`${label}: Repository must be ${OPTICS_REPO} (got ${repo[1]})`);
  const issues = /Issues\s*=\s*"([^"]+)"/.exec(text);
  if (issues && issues[1] !== OPTICS_ISSUES) {
    problems.push(`${label}: Issues must be ${OPTICS_ISSUES} (got ${issues[1]})`);
  }
  return problems;
}

export function readmeLinkProblems(text, label) {
  const problems = [];
  for (const match of text.matchAll(/\]\((https?:\/\/[^)]+)\)/g)) {
    if (match[1].includes(OPEN_CORE)) problems.push(`${label}: link ${match[1]}`);
  }
  if (/\bvantioai\/vantio-open-core\b/.test(text)) {
    problems.push(`${label}: prose names vantio-open-core`);
  }
  return problems;
}

test("package.json publish fields name vantio-optics", () => {
  const all = [];
  for (const rel of PACKAGE_JSON_PATHS) {
    all.push(...packageJsonPublishProblems(readJson(rel), rel));
  }
  assert.deepEqual(all, []);
});

test("pyproject.toml project.urls name vantio-optics", () => {
  const text = fs.readFileSync(path.join(root, "packages/vantio-agent-sdk-py/pyproject.toml"), "utf8");
  assert.deepEqual(pyprojectUrlProblems(text, "packages/vantio-agent-sdk-py/pyproject.toml"), []);
});

test("server.json repository names vantio-optics", () => {
  const server = readJson("packages/vantio-optics-mcp/server.json");
  assert.equal(server.repository?.url, OPTICS_REPO);
});

test("package READMEs do not link to vantio-open-core", () => {
  const all = [];
  for (const rel of PACKAGE_READMES) {
    all.push(...readmeLinkProblems(fs.readFileSync(path.join(root, rel), "utf8"), rel));
  }
  assert.deepEqual(all, []);
});

test("negative: open-core repository metadata is reported", () => {
  const stale = {
    homepage: "https://vantio.ai/optics",
    bugs: { url: `https://github.com/vantioai/${OPEN_CORE}/issues` },
    repository: { type: "git", url: `git+https://github.com/vantioai/${OPEN_CORE}.git` },
  };
  assert.deepEqual(packageJsonPublishProblems(stale, "stale"), [
    "stale: bugs points at open-core (https://github.com/vantioai/vantio-open-core/issues)",
    "stale: repository points at open-core (git+https://github.com/vantioai/vantio-open-core.git)",
  ]);
});