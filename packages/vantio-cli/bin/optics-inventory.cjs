"use strict";
// vantio inventory (VAN-595). Read-only. Lists the agent tooling configured on
// this machine: MCP servers, skills, agents, commands and plugins. It reads
// config files only. It never runs anything it finds, never opens a network
// connection, and never prints env values, header values or secret-looking
// args. The only write is the local snapshot under VANTIO_HOME (mode 0600),
// which --no-save skips.

const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { parseArgs } = require("node:util");

const SCHEMA_VERSION = 1;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_DIR_ENTRIES = 2000;
const EXIT = { OK: 0, ERROR: 1, CHANGED: 3 };

// ── source table ─────────────────────────────────────────────────────────────
// One row per config location. To add a tool, add a row.
//   root:  home | project | appdata (Windows %APPDATA%) | appsupport (macOS
//          ~/Library/Application Support) | config (Linux ~/.config) |
//          xdg ($XDG_CONFIG_HOME or ~/.config)
//   os:    limit the row to one platform (linux covers every non-macOS,
//          non-Windows platform)
//   read:  how to read entries from the file
//   confirmed: true when the path and format were checked against the tool's
//          own docs on 2026-12-08; false rows are best-effort
const SOURCES = [
  { tool: "claude_code", scope: "user", root: "home", rel: ".claude.json", read: "claude_json", confirmed: true },
  { tool: "claude_code", scope: "project", root: "project", rel: ".mcp.json", read: "mcp_servers_json", confirmed: true },
  { tool: "claude_code", scope: "user", root: "home", rel: ".claude/settings.json", read: "claude_settings", confirmed: true },
  { tool: "claude_code", scope: "project", root: "project", rel: ".claude/settings.json", read: "claude_settings", confirmed: true },
  { tool: "claude_code", scope: "project", root: "project", rel: ".claude/settings.local.json", read: "claude_settings", confirmed: true },
  { tool: "claude_code", scope: "user", root: "home", rel: ".claude/skills", read: "skill_dirs", confirmed: true },
  { tool: "claude_code", scope: "project", root: "project", rel: ".claude/skills", read: "skill_dirs", confirmed: true },
  { tool: "claude_code", scope: "user", root: "home", rel: ".claude/agents", read: "agent_files", confirmed: true },
  { tool: "claude_code", scope: "project", root: "project", rel: ".claude/agents", read: "agent_files", confirmed: true },
  { tool: "claude_code", scope: "user", root: "home", rel: ".claude/commands", read: "command_files", confirmed: true },
  { tool: "claude_code", scope: "project", root: "project", rel: ".claude/commands", read: "command_files", confirmed: true },
  { tool: "claude_code", scope: "user", root: "home", rel: ".claude/plugins/installed_plugins.json", read: "claude_plugins", confirmed: false },
  { tool: "cursor", scope: "user", root: "home", rel: ".cursor/mcp.json", read: "mcp_servers_json", confirmed: false },
  { tool: "cursor", scope: "project", root: "project", rel: ".cursor/mcp.json", read: "mcp_servers_json", confirmed: false },
  { tool: "vscode", scope: "project", root: "project", rel: ".vscode/mcp.json", read: "vscode_mcp", confirmed: true },
  { tool: "vscode", scope: "project", root: "project", rel: ".vscode/settings.json", read: "vscode_settings", confirmed: false },
  { tool: "vscode", scope: "user", root: "config", os: "linux", rel: "Code/User/mcp.json", read: "vscode_mcp", confirmed: false },
  { tool: "vscode", scope: "user", root: "appsupport", os: "darwin", rel: "Code/User/mcp.json", read: "vscode_mcp", confirmed: false },
  { tool: "vscode", scope: "user", root: "appdata", os: "win32", rel: "Code/User/mcp.json", read: "vscode_mcp", confirmed: false },
  { tool: "vscode", scope: "user", root: "config", os: "linux", rel: "Code/User/settings.json", read: "vscode_settings", confirmed: false },
  { tool: "vscode", scope: "user", root: "appsupport", os: "darwin", rel: "Code/User/settings.json", read: "vscode_settings", confirmed: false },
  { tool: "vscode", scope: "user", root: "appdata", os: "win32", rel: "Code/User/settings.json", read: "vscode_settings", confirmed: false },
  { tool: "codex", scope: "user", root: "home", rel: ".codex/config.toml", read: "codex_toml", confirmed: true },
  { tool: "codex", scope: "project", root: "project", rel: ".codex/config.toml", read: "codex_toml", confirmed: true },
  { tool: "gemini_cli", scope: "user", root: "home", rel: ".gemini/settings.json", read: "gemini_settings", confirmed: true },
  { tool: "gemini_cli", scope: "project", root: "project", rel: ".gemini/settings.json", read: "gemini_settings", confirmed: true },
  { tool: "windsurf", scope: "user", root: "home", rel: ".codeium/windsurf/mcp_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "windsurf", scope: "user", root: "home", rel: ".codeium/windsurf-next/mcp_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "windsurf", scope: "user", root: "xdg", os: "linux", rel: "devin/mcp_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "windsurf", scope: "user", root: "xdg", os: "darwin", rel: "devin/mcp_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "windsurf", scope: "user", root: "appdata", os: "win32", rel: "devin/mcp_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "zed", scope: "project", root: "project", rel: ".zed/settings.json", read: "zed_settings", confirmed: true },
  { tool: "zed", scope: "user", root: "config", os: "linux", rel: "zed/settings.json", read: "zed_settings", confirmed: false },
  { tool: "zed", scope: "user", root: "home", os: "darwin", rel: ".config/zed/settings.json", read: "zed_settings", confirmed: false },
  { tool: "zed", scope: "user", root: "appdata", os: "win32", rel: "Zed/settings.json", read: "zed_settings", confirmed: false },
  { tool: "claude_desktop", scope: "user", root: "appsupport", os: "darwin", rel: "Claude/claude_desktop_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "claude_desktop", scope: "user", root: "appdata", os: "win32", rel: "Claude/claude_desktop_config.json", read: "mcp_servers_json", confirmed: true },
  { tool: "claude_desktop", scope: "user", root: "config", os: "linux", rel: "Claude/claude_desktop_config.json", read: "mcp_servers_json", confirmed: true },
];

function osFamily(platform) {
  if (platform === "win32" || platform === "darwin") return platform;
  return "linux";
}

function pathApi(platform) {
  return platform === "win32" ? path.win32 : path.posix;
}

function rootDir(root, { platform, home, env }) {
  const P = pathApi(platform);
  switch (root) {
    case "home": return home;
    case "appdata": return env.APPDATA || P.join(home, "AppData", "Roaming");
    case "appsupport": return P.join(home, "Library", "Application Support");
    case "config": return P.join(home, ".config");
    case "xdg": return env.XDG_CONFIG_HOME || P.join(home, ".config");
    default: return null;
  }
}

/** Every concrete path the source table names for this platform. */
function resolveSources({ platform, home, env = {}, projectRoots = [] }) {
  const P = pathApi(platform);
  const fam = osFamily(platform);
  const out = [];
  const seen = new Set();
  for (const row of SOURCES) {
    if (row.os && row.os !== fam) continue;
    const bases = row.root === "project" ? projectRoots : [rootDir(row.root, { platform, home, env })];
    for (const base of bases) {
      if (!base) continue;
      const p = P.join(base, ...row.rel.split("/"));
      const id = `${row.read}|${p}`;
      if (seen.has(id)) continue;
      seen.add(id);
      out.push({ row, path: p, scope: row.scope, tool: row.tool });
    }
  }
  return out;
}

function displayPath(p, home, platform) {
  if (!home || typeof p !== "string") return p;
  const sep = platform === "win32" ? "\\" : "/";
  const h = home.endsWith(sep) ? home.slice(0, -1) : home;
  if (p === h) return "~";
  if (p.startsWith(h + sep)) return `~${sep}${p.slice(h.length + 1)}`;
  return p;
}

// ── masking ──────────────────────────────────────────────────────────────────
// Placeholders match VAN-592 (bin/optics-mask.cjs on that branch, not merged
// yet): {secret} for known key prefixes, JWTs and values named like secrets,
// {email} for email addresses, {id} for long random IDs. UUIDs, short IDs,
// model names and ordinary words stay readable. The segment rules below are a
// copy of VAN-592's; switch to the shared module once it is on main.
const SECRET = "{secret}";
const SECRET_NAME = /(token|secret|passw(or)?d|passwd|pwd|api[-_]?key|apikey|auth(orization)?$|credential|private[-_]?key|access[-_]?key|bearer|session|cookie|client[-_]?secret)/i;
const KEY_RE = new RegExp(
  "(?<![A-Za-z0-9])(?:" + [
    "sk-ant-[A-Za-z0-9_-]{16,}",
    "sk-[A-Za-z0-9_-]{16,}",
    "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}",
    "gh[pousr]_[A-Za-z0-9]{20,}",
    "github_pat_[A-Za-z0-9_]{20,}",
    "xox[abposr]-[A-Za-z0-9-]{10,}",
    "(?:AKIA|ASIA)[0-9A-Z]{16}",
    "AIza[0-9A-Za-z_-]{30,}",
    "npm_[A-Za-z0-9]{20,}",
    "glpat-[A-Za-z0-9_-]{16,}",
    "hf_[A-Za-z0-9]{20,}",
    "eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]*",
  ].join("|") + ")",
);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;
const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const HEX_RE = /(?<![0-9A-Za-z])[0-9a-fA-F]{24,}(?![0-9A-Za-z])/;
const RUN_RE = /[A-Za-z0-9_+=-]{24,}/g;
const TOKEN_RE = /[A-Za-z0-9._%+=~@-]+/g;

function charClass(ch) {
  if (ch >= "a" && ch <= "z") return 0;
  if (ch >= "A" && ch <= "Z") return 1;
  return 2;
}

// A 24+ character base64url run is random when its longest piece between "-"
// or "_" has 12+ characters and letters and digits switch 4+ times, or the
// character class changes on 40% or more of neighbouring characters.
function randomRun(segment) {
  for (const run of segment.match(RUN_RE) || []) {
    if (Math.max(...run.split(/[-_]/).map((piece) => piece.length)) < 12) continue;
    const alnum = run.replace(/[^A-Za-z0-9]/g, "");
    let changes = 0;
    let letterDigit = 0;
    for (let i = 1; i < alnum.length; i += 1) {
      const a = charClass(alnum[i - 1]);
      const b = charClass(alnum[i]);
      if (a !== b) changes += 1;
      if ((a === 2) !== (b === 2)) letterDigit += 1;
    }
    if (letterDigit >= 4 || changes / (alnum.length - 1) >= 0.4) return true;
  }
  return false;
}

function decoded(segment) {
  if (!segment.includes("%")) return segment;
  try { return decodeURIComponent(segment); } catch { return segment; }
}

/** One path segment or word: a placeholder, or the input unchanged. */
function maskSegment(segment) {
  if (typeof segment !== "string" || segment.length < 8) return segment;
  const plain = decoded(segment);
  if (KEY_RE.test(plain)) return SECRET;
  if (EMAIL_RE.test(plain)) return "{email}";
  if (UUID_RE.test(plain)) return segment;
  if (HEX_RE.test(plain) || randomRun(plain)) return "{id}";
  return segment;
}

/** A URL path: query and fragment dropped, each segment checked. */
function maskPath(p) {
  if (typeof p !== "string" || !p) return p;
  return p.split("#")[0].split("?")[0].split("/").map(maskSegment).join("/");
}

/** Free text: each word checked like a path segment. */
function maskText(text) {
  if (typeof text !== "string" || !text) return text;
  return text.replace(TOKEN_RE, maskSegment);
}

// scheme://user:pass@host/path?query -> scheme://host/masked-path
function maskUrlish(value) {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)(.*)$/i.exec(value);
  if (!m) return null;
  const [, scheme, authority, rest] = m;
  const at = authority.lastIndexOf("@");
  return scheme + (at === -1 ? authority : authority.slice(at + 1)) + maskPath(rest);
}

function maskArg(arg) {
  if (typeof arg !== "string") return SECRET;
  const url = maskUrlish(arg);
  if (url !== null) return url;
  const bearer = /^(bearer|basic|token)\s+\S+/i.exec(arg);
  if (bearer) return `${bearer[1]} ${SECRET}`;
  const eq = arg.indexOf("=");
  if (eq > 0) {
    const name = arg.slice(0, eq);
    const val = arg.slice(eq + 1);
    if (SECRET_NAME.test(name.replace(/^-+/, "")) && !/-mode$|-type$|-method$/i.test(name)) return `${name}=${SECRET}`;
    const inner = maskArg(val);
    return `${maskText(name)}=${inner}`;
  }
  return maskText(arg);
}

/** Masks secret-looking args, and the value after a secret-named flag. */
function maskArgs(args) {
  if (!Array.isArray(args)) return [];
  const out = [];
  let maskNext = false;
  for (const a of args) {
    if (maskNext) {
      out.push(SECRET);
      maskNext = false;
      continue;
    }
    if (typeof a === "string" && /^--?[A-Za-z]/.test(a) && !a.includes("=") && SECRET_NAME.test(a.replace(/^-+/, ""))) {
      out.push(a);
      maskNext = true;
      continue;
    }
    out.push(maskArg(typeof a === "string" ? a : String(a)));
  }
  return out;
}

/** Host and port only. No userinfo, path, query or fragment. */
function urlHost(value) {
  if (typeof value !== "string" || value === "") return null;
  if (/\$\{|\$[A-Z_]|%[A-Z_]+%/.test(value)) return "(unresolved)";
  try {
    const u = new URL(value);
    if (!u.host) return "(unparsed)";
    return u.host;
  } catch {
    return "(unparsed)";
  }
}

function maskedUrlPath(value) {
  try {
    return maskPath(new URL(value).pathname);
  } catch {
    return "";
  }
}

// ── parsers ──────────────────────────────────────────────────────────────────
/** JSON with // and /* comments and trailing commas (VS Code, Zed). */
function parseJsonc(text) {
  let out = "";
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i < n && text[i] !== "\n") i += 1;
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new SyntaxError("unterminated comment");
      i = end + 2;
    } else {
      out += c;
      i += 1;
    }
  }
  // Remove trailing commas outside strings.
  let clean = "";
  for (let k = 0; k < out.length; k += 1) {
    const c = out[k];
    if (c === '"') {
      let j = k + 1;
      while (j < out.length && out[j] !== '"') j += out[j] === "\\" ? 2 : 1;
      clean += out.slice(k, j + 1);
      k = j;
      continue;
    }
    if (c === ",") {
      let j = k + 1;
      while (j < out.length && /\s/.test(out[j])) j += 1;
      if (out[j] === "}" || out[j] === "]") continue;
    }
    clean += c;
  }
  return JSON.parse(clean.replace(/^﻿/, ""));
}

/**
 * A small TOML reader for Codex config: tables, dotted and quoted keys,
 * strings, numbers, booleans, arrays and inline tables. Array-of-tables
 * sections are read past and dropped. Anything it cannot read throws.
 */
function parseToml(text) {
  const root = {};
  let cur = root;
  let skipping = false;
  let i = 0;
  const n = text.length;

  const err = (m) => { throw new SyntaxError(`toml: ${m}`); };
  const ws = () => { while (i < n && (text[i] === " " || text[i] === "\t")) i += 1; };
  const wsnl = () => {
    for (;;) {
      while (i < n && /\s/.test(text[i])) i += 1;
      if (text[i] === "#") { while (i < n && text[i] !== "\n") i += 1; continue; }
      break;
    }
  };
  const eol = () => {
    ws();
    if (text[i] === "#") while (i < n && text[i] !== "\n") i += 1;
    if (i < n && text[i] !== "\n" && text[i] !== "\r") err("expected end of line");
  };
  const basicString = () => {
    if (text.startsWith('"""', i)) {
      const end = text.indexOf('"""', i + 3);
      if (end === -1) err("unterminated string");
      const s = text.slice(i + 3, end).replace(/^\r?\n/, "");
      i = end + 3;
      return s;
    }
    i += 1;
    let s = "";
    while (i < n && text[i] !== '"') {
      if (text[i] === "\n") err("newline in string");
      if (text[i] === "\\") {
        const e = text[i + 1];
        const map = { n: "\n", t: "\t", r: "\r", '"': '"', "\\": "\\", b: "\b", f: "\f" };
        if (e in map) { s += map[e]; i += 2; continue; }
        if (e === "u" || e === "U") {
          const len = e === "u" ? 4 : 8;
          s += String.fromCodePoint(parseInt(text.slice(i + 2, i + 2 + len), 16));
          i += 2 + len;
          continue;
        }
        err("bad escape");
      }
      s += text[i];
      i += 1;
    }
    if (text[i] !== '"') err("unterminated string");
    i += 1;
    return s;
  };
  const literalString = () => {
    if (text.startsWith("'''", i)) {
      const end = text.indexOf("'''", i + 3);
      if (end === -1) err("unterminated string");
      const s = text.slice(i + 3, end).replace(/^\r?\n/, "");
      i = end + 3;
      return s;
    }
    const end = text.indexOf("'", i + 1);
    if (end === -1 || text.slice(i + 1, end).includes("\n")) err("unterminated string");
    const s = text.slice(i + 1, end);
    i = end + 1;
    return s;
  };
  const key = () => {
    ws();
    if (text[i] === '"') return basicString();
    if (text[i] === "'") return literalString();
    const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i, i + 256));
    if (!m) err("bad key");
    i += m[0].length;
    return m[0];
  };
  const dotted = () => {
    const parts = [key()];
    for (;;) {
      ws();
      if (text[i] !== ".") break;
      i += 1;
      parts.push(key());
    }
    return parts;
  };
  const value = () => {
    ws();
    const c = text[i];
    if (c === '"') return basicString();
    if (c === "'") return literalString();
    if (c === "[") {
      i += 1;
      const arr = [];
      for (;;) {
        wsnl();
        if (text[i] === "]") { i += 1; return arr; }
        arr.push(value());
        wsnl();
        if (text[i] === ",") { i += 1; continue; }
        if (text[i] === "]") { i += 1; return arr; }
        err("bad array");
      }
    }
    if (c === "{") {
      i += 1;
      const obj = {};
      ws();
      if (text[i] === "}") { i += 1; return obj; }
      for (;;) {
        const k = dotted();
        ws();
        if (text[i] !== "=") err("expected =");
        i += 1;
        setPath(obj, k, value());
        ws();
        if (text[i] === ",") { i += 1; continue; }
        if (text[i] === "}") { i += 1; return obj; }
        err("bad inline table");
      }
    }
    const m = /^(true|false|[+-]?(inf|nan)|[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?|[0-9]{4}-[0-9]{2}-[0-9]{2}[T ]?[0-9:.Z+-]*)/.exec(text.slice(i, i + 64));
    if (!m || m[0] === "") err("bad value");
    i += m[0].length;
    if (m[0] === "true") return true;
    if (m[0] === "false") return false;
    const num = Number(m[0].replace(/_/g, ""));
    return Number.isNaN(num) ? m[0] : num;
  };
  function setPath(obj, parts, v) {
    let o = obj;
    for (const p of parts.slice(0, -1)) {
      if (o[p] === undefined) o[p] = {};
      if (typeof o[p] !== "object" || Array.isArray(o[p])) err("key conflict");
      o = o[p];
    }
    o[parts[parts.length - 1]] = v;
  }

  for (;;) {
    wsnl();
    if (i >= n) break;
    if (text[i] === "[") {
      const arrayTable = text[i + 1] === "[";
      i += arrayTable ? 2 : 1;
      const parts = dotted();
      ws();
      if (text[i] !== "]" || (arrayTable && text[i + 1] !== "]")) err("bad table header");
      i += arrayTable ? 2 : 1;
      eol();
      if (arrayTable) { skipping = true; continue; }
      skipping = false;
      let o = root;
      for (const p of parts) {
        if (o[p] === undefined) o[p] = {};
        if (typeof o[p] !== "object" || Array.isArray(o[p])) err("table conflict");
        o = o[p];
      }
      cur = o;
      continue;
    }
    const k = dotted();
    ws();
    if (text[i] !== "=") err("expected =");
    i += 1;
    const v = value();
    eol();
    if (!skipping) setPath(cur, k, v);
  }
  return root;
}

// ── safe file access ─────────────────────────────────────────────────────────
function within(child, parent) {
  if (!parent) return false;
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function safeRealpath(p) {
  try { return fs.realpathSync(p); } catch { return null; }
}

/**
 * Checks one path before it is read. Returns { real, stat } or { skip }.
 * A missing path returns { missing: true }.
 */
function checkPath(p, ctx) {
  let lst;
  try { lst = fs.lstatSync(p); } catch (e) {
    if (e && (e.code === "ENOENT" || e.code === "ENOTDIR")) return { missing: true };
    return { skip: "unreadable" };
  }
  const real = safeRealpath(p);
  if (!real) return lst.isSymbolicLink() ? { skip: "broken_symlink" } : { skip: "unreadable" };
  if (!ctx.allowedRoots.some((r) => within(real, r))) {
    return { skip: lst.isSymbolicLink() || real !== p ? "symlink_outside_allowed_roots" : "outside_allowed_roots" };
  }
  let st;
  try { st = fs.statSync(real); } catch { return { skip: "unreadable" }; }
  return { real, stat: st };
}

function readCapped(p, ctx) {
  const c = checkPath(p, ctx);
  if (c.missing || c.skip) return c;
  if (!c.stat.isFile()) return { skip: "not_a_regular_file" };
  if (c.stat.size > ctx.maxBytes) return { skip: "too_large" };
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(c.real, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { skip: "not_a_regular_file" };
    if (st.size > ctx.maxBytes) return { skip: "too_large" };
    const buf = Buffer.alloc(Math.min(st.size, ctx.maxBytes) + 1);
    let off = 0;
    for (;;) {
      const r = fs.readSync(fd, buf, off, buf.length - off, null);
      if (r === 0) break;
      off += r;
      if (off >= buf.length) return { skip: "too_large" };
    }
    return { buf: buf.subarray(0, off) };
  } catch {
    return { skip: "unreadable" };
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function listDir(p, ctx) {
  const c = checkPath(p, ctx);
  if (c.missing || c.skip) return c;
  if (!c.stat.isDirectory()) return { skip: "not_a_directory" };
  try {
    const names = fs.readdirSync(c.real).filter((x) => !x.startsWith(".")).sort();
    return { names: names.slice(0, MAX_DIR_ENTRIES), truncated: names.length > MAX_DIR_ENTRIES };
  } catch {
    return { skip: "unreadable" };
  }
}

function sha256(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

// ── entry builders ───────────────────────────────────────────────────────────
function isObj(v) {
  return v && typeof v === "object" && !Array.isArray(v);
}

function sortedKeys(o) {
  return isObj(o) ? Object.keys(o).sort() : [];
}

const TRANSPORTS = { stdio: "stdio", http: "http", "streamable-http": "http", streamablehttp: "http", streamable_http: "http", sse: "sse" };

function mcpEntry(name, cfg, base) {
  if (!isObj(cfg)) return null;
  // Zed's older shape: { command: { path, args, env } }.
  let command = cfg.command;
  let args = cfg.args;
  let env = cfg.env;
  if (isObj(command)) {
    args = command.args;
    env = command.env;
    command = command.path;
  }
  const url = typeof cfg.httpUrl === "string" ? cfg.httpUrl
    : typeof cfg.serverUrl === "string" ? cfg.serverUrl
      : typeof cfg.url === "string" ? cfg.url : null;
  let transport = TRANSPORTS[String(cfg.type || cfg.transport || "").toLowerCase()] || null;
  if (!transport) {
    if (typeof command === "string") transport = "stdio";
    else if (typeof cfg.httpUrl === "string") transport = "http";
    else if (url) transport = base.urlTransport || "http";
    else transport = "unknown";
  }
  const envKeys = new Set(sortedKeys(env));
  if (Array.isArray(cfg.env_vars)) cfg.env_vars.forEach((k) => typeof k === "string" && envKeys.add(k));
  const headerKeys = new Set([...sortedKeys(cfg.headers), ...sortedKeys(cfg.http_headers), ...sortedKeys(cfg.env_http_headers)]);
  if (typeof cfg.bearer_token_env_var === "string") headerKeys.add("Authorization");
  const isStdio = transport === "stdio";
  const entry = {
    kind: "mcp_server",
    tool: base.tool,
    name: maskText(name),
    scope: base.scope,
    source: base.source,
    transport,
    command: isStdio && typeof command === "string" ? maskArg(command) : null,
    args: isStdio ? maskArgs(Array.isArray(args) ? args.map(String) : []) : [],
    url_host: !isStdio && url ? urlHost(url) : null,
    env_keys: [...envKeys].sort(),
    header_keys: [...headerKeys].sort(),
  };
  if (base.project) entry.project = base.project;
  entry.sha256 = sha256(canonical({
    transport: entry.transport,
    command: entry.command,
    args: entry.args,
    url_host: entry.url_host,
    url_path: !isStdio && url ? maskedUrlPath(url) : null,
    env_keys: entry.env_keys,
    header_keys: entry.header_keys,
  }));
  return entry;
}

function serversFrom(map, base, out) {
  if (!isObj(map)) return;
  for (const name of Object.keys(map).sort()) {
    const e = mcpEntry(name, map[name], base);
    if (e) out.push(e);
  }
}

function fileEntry(kind, name, filePath, buf, base, ctx) {
  return {
    kind,
    tool: base.tool,
    name,
    scope: base.scope,
    source: base.source,
    path: displayPath(filePath, ctx.home, ctx.platform),
    sha256: sha256(buf),
  };
}

const READERS = {
  claude_json(obj, base, out, ctx) {
    serversFrom(obj.mcpServers, base, out);
    if (isObj(obj.projects)) {
      for (const proj of Object.keys(obj.projects).sort()) {
        const p = obj.projects[proj];
        if (isObj(p)) serversFrom(p.mcpServers, { ...base, scope: "project", project: proj }, out);
      }
    }
    void ctx;
  },
  mcp_servers_json(obj, base, out) { serversFrom(obj.mcpServers, base, out); },
  vscode_mcp(obj, base, out) { serversFrom(obj.servers, base, out); },
  vscode_settings(obj, base, out) {
    serversFrom(isObj(obj.mcp) ? obj.mcp.servers : undefined, base, out);
    serversFrom(obj["mcp.servers"], base, out);
  },
  gemini_settings(obj, base, out) { serversFrom(obj.mcpServers, { ...base, urlTransport: "sse" }, out); },
  zed_settings(obj, base, out) { serversFrom(obj.context_servers, base, out); },
  codex_toml(obj, base, out) { serversFrom(obj.mcp_servers, base, out); },
  claude_settings(obj, base, out) {
    if (!isObj(obj.enabledPlugins)) return;
    for (const name of Object.keys(obj.enabledPlugins).sort()) {
      const enabled = obj.enabledPlugins[name] === true;
      out.push({ kind: "plugin", tool: base.tool, name, scope: base.scope, source: base.source, path: null, enabled, sha256: sha256(canonical({ name, enabled })) });
    }
  },
  claude_plugins(obj, base, out, ctx) {
    const plugins = isObj(obj.plugins) ? obj.plugins : {};
    for (const name of Object.keys(plugins).sort()) {
      const installs = Array.isArray(plugins[name]) ? plugins[name] : [plugins[name]];
      const first = installs.find(isObj) || {};
      let defPath = null;
      let hash = sha256(canonical({ name, version: first.version || null }));
      if (typeof first.installPath === "string") {
        const manifest = path.join(first.installPath, ".claude-plugin", "plugin.json");
        const r = readCapped(manifest, ctx);
        if (r.buf) { hash = sha256(r.buf); defPath = displayPath(manifest, ctx.home, ctx.platform); }
        else if (r.skip) ctx.warn(manifest, r.skip);
      }
      out.push({ kind: "plugin", tool: base.tool, name, scope: base.scope, source: base.source, path: defPath, sha256: hash });
    }
  },
};

const DIR_READERS = {
  skill_dirs(dir, base, out, ctx) {
    const l = listDir(dir, ctx);
    if (l.missing) return false;
    if (l.skip) { ctx.warn(dir, l.skip); return false; }
    for (const name of l.names) {
      const f = path.join(dir, name, "SKILL.md");
      const r = readCapped(f, ctx);
      if (r.missing) continue;
      if (r.skip) { ctx.warn(f, r.skip); continue; }
      out.push(fileEntry("skill", name, f, r.buf, base, ctx));
    }
    return true;
  },
  agent_files(dir, base, out, ctx) { return mdFiles("agent", dir, base, out, ctx, 1); },
  command_files(dir, base, out, ctx) { return mdFiles("command", dir, base, out, ctx, 2); },
};

function mdFiles(kind, dir, base, out, ctx, depth, prefix = "") {
  const l = listDir(dir, ctx);
  if (l.missing) return false;
  if (l.skip) { ctx.warn(dir, l.skip); return false; }
  for (const name of l.names) {
    const f = path.join(dir, name);
    if (name.endsWith(".md")) {
      const r = readCapped(f, ctx);
      if (r.missing) continue;
      if (r.skip) { ctx.warn(f, r.skip); continue; }
      out.push(fileEntry(kind, prefix + name.slice(0, -3), f, r.buf, base, ctx));
    } else if (depth > 1) {
      const c = checkPath(f, ctx);
      if (c.skip) { ctx.warn(f, c.skip); continue; }
      if (c.stat && c.stat.isDirectory()) mdFiles(kind, f, base, out, ctx, depth - 1, `${prefix}${name}:`);
    }
  }
  return true;
}

function findProjectRoot(cwd) {
  let dir = cwd;
  for (;;) {
    if (fs.existsSync(path.join(dir, ".git"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function entryKey(e) {
  return [e.tool, e.kind, e.scope, e.source, e.project || "", e.name].join("\u0000");
}

/** Reads every source. Returns entries, warnings and counts. Never throws for a bad file. */
function scanInventory({ home, cwd, projectRoot, env = {}, platform = process.platform, maxBytes = MAX_FILE_BYTES }) {
  const root = projectRoot || findProjectRoot(cwd) || cwd;
  const projectRoots = [...new Set([root, cwd].filter(Boolean))];
  const allowed = [home, ...projectRoots, env.XDG_CONFIG_HOME, env.APPDATA]
    .filter(Boolean).map((p) => safeRealpath(p) || p);
  const warnings = [];
  const ctx = {
    home, platform, maxBytes, allowedRoots: allowed,
    warn(p, reason) { warnings.push({ path: displayPath(p, home, platform), reason }); },
  };
  const entries = [];
  let filesRead = 0;
  for (const src of resolveSources({ platform, home, env, projectRoots })) {
    const base = { tool: src.tool, scope: src.scope, source: displayPath(src.path, home, platform) };
    if (DIR_READERS[src.row.read]) {
      if (DIR_READERS[src.row.read](src.path, base, entries, ctx)) filesRead += 1;
      continue;
    }
    const r = readCapped(src.path, ctx);
    if (r.missing) continue;
    if (r.skip) { ctx.warn(src.path, r.skip); continue; }
    let obj;
    try {
      const text = r.buf.toString("utf8");
      obj = src.row.read === "codex_toml" ? parseToml(text) : parseJsonc(text);
    } catch {
      ctx.warn(src.path, "malformed");
      continue;
    }
    if (!isObj(obj)) { ctx.warn(src.path, "malformed"); continue; }
    filesRead += 1;
    const before = entries.length;
    try {
      READERS[src.row.read](obj, base, entries, ctx);
    } catch {
      entries.length = before;
      ctx.warn(src.path, "malformed");
    }
  }
  for (const e of entries) e.key = entryKey(e);
  const uniq = new Map();
  for (const e of entries) if (!uniq.has(e.key)) uniq.set(e.key, e);
  return { entries: [...uniq.values()], warnings, files_read: filesRead, project_root: root };
}

// ── change tracking ──────────────────────────────────────────────────────────
const FLAG_FIELDS = ["command", "args", "url_host", "transport", "sha256"];
const COMPARE_FIELDS = ["transport", "command", "args", "url_host", "env_keys", "header_keys", "path", "enabled"];

function summarizeEntry(e) {
  const s = { key: e.key, kind: e.kind, tool: e.tool, name: e.name, scope: e.scope, source: e.source };
  if (e.project) s.project = e.project;
  return s;
}

function diffEntries(prev, next) {
  const before = new Map(prev.map((e) => [e.key, e]));
  const after = new Map(next.map((e) => [e.key, e]));
  const added = [];
  const removed = [];
  const changed = [];
  for (const [k, e] of after) {
    const old = before.get(k);
    if (!old) { added.push(summarizeEntry(e)); continue; }
    if (old.sha256 === e.sha256 && COMPARE_FIELDS.every((f) => canonical(old[f]) === canonical(e[f]))) continue;
    const fields = COMPARE_FIELDS.filter((f) => canonical(old[f]) !== canonical(e[f]));
    if (e.kind !== "mcp_server" && old.sha256 !== e.sha256) fields.push("sha256");
    if (fields.length === 0) fields.push("sha256");
    changed.push({ ...summarizeEntry(e), changed_fields: fields, flagged: fields.some((f) => FLAG_FIELDS.includes(f)) });
  }
  for (const [k, e] of before) if (!after.has(k)) removed.push(summarizeEntry(e));
  return { added, removed, changed };
}

function vantioHome(env) {
  return env.VANTIO_HOME || path.join(os.homedir(), ".vantio");
}

function snapshotFile(env) {
  return path.join(vantioHome(env), "inventory", "snapshot.json");
}

function loadSnapshot(file) {
  let text;
  try { text = fs.readFileSync(file, "utf8"); } catch (e) {
    if (e && e.code === "ENOENT") return { missing: true };
    return { error: "snapshot unreadable" };
  }
  try {
    const snap = JSON.parse(text);
    if (!isObj(snap) || snap.schema_version !== SCHEMA_VERSION || !isObj(snap.scans)) return { error: "snapshot has an unknown shape" };
    return { snap };
  } catch {
    return { error: "snapshot is not valid JSON" };
  }
}

const SNAP_FIELDS = ["key", "kind", "tool", "name", "scope", "source", "project", "transport", "command", "args", "url_host", "env_keys", "header_keys", "path", "enabled", "sha256"];

function saveSnapshot(file, snap, scanKey, entries, now) {
  const scans = isObj(snap && snap.scans) ? { ...snap.scans } : {};
  scans[scanKey] = {
    scanned_at: now,
    entries: entries.map((e) => Object.fromEntries(SNAP_FIELDS.filter((f) => e[f] !== undefined).map((f) => [f, e[f]]))),
  };
  const body = `${JSON.stringify({ schema_version: SCHEMA_VERSION, scans }, null, 2)}\n`;
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, body, { mode: 0o600, flag: "wx" });
  try {
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw e;
  }
  try { fs.chmodSync(file, 0o600); } catch { /* not supported on every platform */ }
}

// ── output ───────────────────────────────────────────────────────────────────
function plural(n, one, many) {
  return `${n} ${n === 1 ? one : many}`;
}

function truncate(s, max) {
  if (s.length <= max) return s;
  return `${s.slice(0, max - 3)}...`;
}

function targetOf(e) {
  if (e.kind === "mcp_server") {
    if (e.transport === "stdio") return truncate([e.command || "", ...(e.args || [])].join(" ").trim(), 60);
    return e.url_host || "";
  }
  return e.sha256 ? `sha256:${e.sha256.slice(0, 12)}` : "";
}

function keysOf(e) {
  const parts = [];
  if (e.env_keys && e.env_keys.length) parts.push(`env: ${e.env_keys.join(",")}`);
  if (e.header_keys && e.header_keys.length) parts.push(`headers: ${e.header_keys.join(",")}`);
  return truncate(parts.join("; "), 40);
}

function formatTable(report) {
  const changeByKey = new Map();
  for (const a of report.changes.added) changeByKey.set(a.key, "added");
  for (const c of report.changes.changed) changeByKey.set(c.key, c.flagged ? "changed (flagged)" : "changed");
  const head = ["KIND", "TOOL", "SCOPE", "NAME", "TRANSPORT", "TARGET", "KEYS", "SOURCE", "CHANGE"];
  const rows = report.entries.map((e) => [
    e.kind, e.tool, e.scope, e.name, e.kind === "mcp_server" ? e.transport : "-",
    targetOf(e), keysOf(e), e.path || e.source, changeByKey.get(e.key) || "",
  ]);
  const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => String(r[i]).length)));
  const line = (r) => r.map((c, i) => (i === r.length - 1 ? String(c) : String(c).padEnd(widths[i]))).join("  ").trimEnd();
  let out = "";
  if (rows.length) out += `${[line(head), ...rows.map(line)].join("\n")}\n`;
  else out += "No MCP servers, skills, agents, commands or plugins found in the known locations.\n";
  if (report.changes.removed.length) {
    out += "\nRemoved since last run:\n";
    for (const r of report.changes.removed) out += `  ${r.kind}  ${r.tool}  ${r.scope}  ${r.name}  ${r.source}\n`;
  }
  const s = report.summary;
  out += `\nSummary: ${plural(s.mcp_servers, "MCP server", "MCP servers")}, ${plural(s.skills, "skill", "skills")}, ` +
    `${plural(s.agents, "agent", "agents")}, ${plural(s.commands, "command", "commands")}, ${plural(s.plugins, "plugin", "plugins")} ` +
    `from ${plural(s.files_read, "location", "locations")}; ${s.files_skipped} skipped.\n`;
  if (report.changes.previous_snapshot) {
    out += `Changes since last run: ${s.added} added, ${s.removed} removed, ${s.changed} changed (${s.flagged} flagged).\n`;
  } else {
    out += "Changes since last run: no earlier snapshot to compare.\n";
  }
  out += report.snapshot.saved ? `Snapshot saved: ${report.snapshot.path}\n` : "Snapshot not saved.\n";
  out += "Read-only. Nothing was run, and inventory uploads nothing.\n";
  return out;
}

const HELP = `\
vantio inventory — list local agent tooling (read-only)

Reads the known config locations for Claude Code, Cursor, VS Code, Codex,
Gemini CLI, Windsurf, Zed and Claude Desktop on this machine, and lists MCP
servers, skills, agents, commands and plugins. It never runs anything it
finds, opens no network connection, and uploads nothing. It observes only; it
does not block or change any tool.

For each MCP server it shows the name, transport (stdio, http or sse), the
command or the URL host, the env and header key names, the source file and
the scope. Env values, header values, URL paths and queries, and
secret-looking args are never printed. Masked values read {secret},
{email} or {id}.

Usage:
  vantio inventory [options]

Options:
  --json              JSON on stdout (snake_case keys, "schema_version": ${SCHEMA_VERSION})
  --no-save           Do not write the snapshot
  --fail-on-change    Exit 3 when anything was added, removed or changed
                      since the saved snapshot
  --project <dir>     Project directory (default: the git root above the
                      current directory, or the current directory)
  -h, --help          Show this help

Snapshot:
  $VANTIO_HOME/inventory/snapshot.json (default ~/.vantio), mode 0600. It
  stores a sha256 per entry and the masked fields above, keyed by project.
  The next run reports added, removed and changed entries. A changed
  command, args, URL host, transport or definition file is flagged.

Safety:
  Symlinks that resolve outside the home directory or the project are not
  followed. Files over 8 MiB, non-regular files and malformed files are
  skipped with a warning on stderr.

Exit codes:
  0   Inventory printed (a change is not an error by default)
  1   Error: bad option, or an unreadable snapshot (use --no-save to skip it)
  3   --fail-on-change was given and something changed since the snapshot

Examples:
  vantio inventory
  vantio inventory --json --no-save
  vantio inventory --fail-on-change
`;

/** Runs the command. Returns the exit code. */
function inventoryCommand(args, io = {}) {
  const stdout = io.stdout || process.stdout;
  const stderr = io.stderr || process.stderr;
  const env = io.env || process.env;
  const cwd = io.cwd || process.cwd();
  const platform = io.platform || process.platform;
  let values;
  try {
    ({ values } = parseArgs({
      args,
      options: {
        json: { type: "boolean", default: false },
        "no-save": { type: "boolean", default: false },
        "fail-on-change": { type: "boolean", default: false },
        project: { type: "string" },
        help: { type: "boolean", short: "h", default: false },
      },
      allowPositionals: false,
      strict: true,
    }));
  } catch (e) {
    stderr.write(`vantio inventory: ${e && e.message ? e.message : "bad arguments"}\nRun 'vantio inventory --help' for usage.\n`);
    return EXIT.ERROR;
  }
  if (values.help) {
    stdout.write(HELP);
    return EXIT.OK;
  }
  const home = io.home || os.homedir();
  const projectRoot = values.project ? path.resolve(cwd, values.project) : undefined;
  const scan = scanInventory({ home, cwd, projectRoot, env, platform });

  const file = snapshotFile(env);
  const loaded = loadSnapshot(file);
  if (loaded.error) {
    if (!values["no-save"]) {
      stderr.write(`vantio inventory: ${loaded.error}: ${file}\nRemove the file to start a new snapshot, or run with --no-save.\n`);
      return EXIT.ERROR;
    }
    stderr.write(`vantio inventory: warning: ${loaded.error}; not comparing (--no-save)\n`);
  }
  const scanKey = scan.project_root || "";
  const prevScan = loaded.snap && isObj(loaded.snap.scans[scanKey]) ? loaded.snap.scans[scanKey] : null;
  const prevEntries = prevScan && Array.isArray(prevScan.entries) ? prevScan.entries : null;
  const diff = prevEntries ? diffEntries(prevEntries, scan.entries) : { added: [], removed: [], changed: [] };
  const now = new Date().toISOString();

  const count = (k) => scan.entries.filter((e) => e.kind === k).length;
  const report = {
    schema_version: SCHEMA_VERSION,
    generated_at: now,
    platform,
    project_root: scan.project_root,
    entries: scan.entries,
    changes: { previous_snapshot: Boolean(prevEntries), ...diff },
    warnings: scan.warnings,
    summary: {
      mcp_servers: count("mcp_server"),
      skills: count("skill"),
      agents: count("agent"),
      commands: count("command"),
      plugins: count("plugin"),
      files_read: scan.files_read,
      files_skipped: scan.warnings.length,
      added: diff.added.length,
      removed: diff.removed.length,
      changed: diff.changed.length,
      flagged: diff.changed.filter((c) => c.flagged).length,
    },
    snapshot: { saved: false, path: displayPath(file, home, platform) },
    exit_code: EXIT.OK,
  };

  if (!values["no-save"]) {
    try {
      saveSnapshot(file, loaded.snap, scanKey, scan.entries, now);
      report.snapshot.saved = true;
    } catch (e) {
      stderr.write(`vantio inventory: could not write snapshot ${file}: ${e && e.code ? e.code : "error"}\n`);
      return EXIT.ERROR;
    }
  }
  const anyChange = diff.added.length + diff.removed.length + diff.changed.length > 0;
  report.exit_code = values["fail-on-change"] && anyChange ? EXIT.CHANGED : EXIT.OK;

  for (const w of scan.warnings) stderr.write(`vantio inventory: skipped ${w.path} (${w.reason})\n`);
  stdout.write(values.json ? `${JSON.stringify(report, null, 2)}\n` : formatTable(report));
  return report.exit_code;
}

module.exports = {
  SCHEMA_VERSION,
  SOURCES,
  EXIT,
  HELP,
  resolveSources,
  scanInventory,
  diffEntries,
  formatTable,
  displayPath,
  maskArg,
  maskArgs,
  maskPath,
  maskText,
  maskSegment,
  urlHost,
  parseJsonc,
  parseToml,
  inventoryCommand,
};
