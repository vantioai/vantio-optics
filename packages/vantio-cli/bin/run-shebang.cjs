"use strict";

// `vantio run <program>`: when <program> is a script whose first line names
// node or python, report that runtime, so the run attaches the same hook as
// `vantio run node <script>` or `vantio run <python> <script>`.
// Reads at most the first 256 bytes of a regular file. Never executes it.
// An interpreter that cannot be found means no runtime: the launch is
// unchanged, and the run keeps /proc sampling only.

const { accessSync, closeSync, constants, openSync, readSync, statSync } = require("node:fs");
const { basename, delimiter, isAbsolute, join, resolve } = require("node:path");

const MAX_FIRST_LINE = 256;

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

// Resolve a command the way a shell would: a name with a slash is a path,
// otherwise the first executable file of that name on PATH.
function resolveCommand(command, envPath, cwd) {
  if (!command) return null;
  if (command.includes("/")) {
    const full = isAbsolute(command) ? command : resolve(cwd, command);
    return isExecutableFile(full) ? full : null;
  }
  for (const dir of String(envPath || "").split(delimiter)) {
    if (!dir) continue;
    const full = join(isAbsolute(dir) ? dir : resolve(cwd, dir), command);
    if (isExecutableFile(full)) return full;
  }
  return null;
}

function readFirstLine(path) {
  let fd = null;
  try {
    if (!statSync(path).isFile()) return null;
    fd = openSync(path, "r");
    const buf = Buffer.alloc(MAX_FIRST_LINE);
    const n = readSync(fd, buf, 0, MAX_FIRST_LINE, 0);
    const text = buf.subarray(0, n).toString("latin1");
    if (!text.startsWith("#!")) return null;
    const end = text.indexOf("\n");
    if (end === -1) return null;
    return text.slice(2, end).replace(/\r$/, "");
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
  }
}

// The interpreter command named by a shebang line, after `env` and its
// options (`-S`, other flags, NAME=value). `env -i` clears the environment,
// so the hook could not load: no interpreter is reported for it.
function interpreterFromShebang(line) {
  const tokens = String(line || "").trim().split(/[ \t]+/).filter(Boolean);
  if (tokens.length === 0) return null;
  if (basename(tokens[0]) !== "env") return tokens[0];
  for (let i = 1; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === "-i" || token === "--ignore-environment" || token === "-") return null;
    if (token.startsWith("-")) {
      if (token === "-S" || token === "--split-string") continue;
      if (token.startsWith("-S")) return token.slice(2) || null;
      if (token === "-u" || token === "--unset" || token === "-C" || token === "--chdir") { i += 1; continue; }
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue;
    return token;
  }
  return null;
}

function runtimeOfName(name) {
  const base = basename(String(name || "")).toLowerCase();
  if (base === "node" || base === "nodejs") return "node";
  if (base === "python" || base === "python3" || /^python3\.\d+$/.test(base)) return "python";
  return null;
}

// Returns "node", "python", or null for a program given to `vantio run`.
function scriptRuntime(program, options = {}) {
  if ((options.platform || process.platform) === "win32") return null;
  const envPath = options.envPath === undefined ? process.env.PATH : options.envPath;
  const cwd = options.cwd || process.cwd();
  const script = resolveCommand(program, envPath, cwd);
  if (!script) return null;
  const interpreter = interpreterFromShebang(readFirstLine(script));
  const runtime = runtimeOfName(interpreter);
  if (!runtime) return null;
  // A missing interpreter: the launch fails the same way it did before.
  if (!resolveCommand(interpreter, envPath, cwd)) return null;
  return runtime;
}

module.exports = { interpreterFromShebang, readFirstLine, resolveCommand, runtimeOfName, scriptRuntime, MAX_FIRST_LINE };
