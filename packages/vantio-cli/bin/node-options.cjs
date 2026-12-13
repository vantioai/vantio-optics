"use strict";

// Builds the NODE_OPTIONS fragment that `vantio run` adds for a Node child.
//
// Node splits NODE_OPTIONS on spaces. Inside double quotes a backslash
// escapes the next character, so a quoted Windows path such as
// "C:\Users\Jane Doe\interceptor.cjs" loses its backslashes. A value that
// needs quotes therefore has every backslash and double quote escaped.

const path = require("node:path");

/** Quote one NODE_OPTIONS value so Node's parser gives back the same string. */
function quoteNodeOptionsArg(value) {
  const s = String(value);
  if (s !== "" && !/[\s"\\]/.test(s)) return s;
  return `"${s.replace(/[\\"]/g, "\\$&")}"`;
}

/**
 * True when this Node version accepts --import (added in 18.18.0 and 19.0.0).
 * An unparseable version is treated as not supported.
 */
function nodeSupportsImport(version) {
  const m = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(version || ""));
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  if (major > 18) return true;
  return major === 18 && minor >= 18;
}

/**
 * The --import value for a module path. ESM resolution reads a Windows drive
 * letter ("C:") as a URL scheme, so on Windows the path becomes a file: URL.
 * Elsewhere the absolute path is used as is.
 */
function importSpecifier(filePath, platform) {
  if (platform !== "win32") return filePath;
  const fwd = String(filePath)
    .replace(/%/g, "%25")
    .replace(/#/g, "%23")
    .replace(/\?/g, "%3F")
    .replace(/\\/g, "/");
  // UNC paths (\\server\share\...) keep the host; drive paths get file:///.
  return new URL(fwd.startsWith("//") ? `file:${fwd}` : `file:///${fwd}`).href;
}

/**
 * The options `vantio run` adds for a Node child.
 * The interceptor is always loaded with --require. MCP awareness is loaded
 * with --import only when it is wanted and the Node version supports --import.
 */
function buildNodeOptions({ binDir, awarenessWanted, nodeVersion, platform = process.platform }) {
  const p = platform === "win32" ? path.win32 : path.posix;
  const interceptorPath = p.join(binDir, "interceptor.cjs");
  let options = `--require ${quoteNodeOptionsArg(interceptorPath)}`;
  const importSupported = nodeSupportsImport(nodeVersion);
  const awareness = Boolean(awarenessWanted) && importSupported;
  if (awareness) {
    const registerPath = p.join(binDir, "mcp-awareness-register.js");
    options += ` --import ${quoteNodeOptionsArg(importSpecifier(registerPath, platform))}`;
  }
  return { nodeOptions: options, awareness, importSupported };
}

module.exports = { quoteNodeOptionsArg, nodeSupportsImport, importSpecifier, buildNodeOptions };
