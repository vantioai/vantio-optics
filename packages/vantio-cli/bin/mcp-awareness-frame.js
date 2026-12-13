/**
 * One-shot evaluation of a single MCP frame, for the record only.
 * Python `vantio run` hands a copy here after the line was already forwarded.
 * This process does not own the child pipe and has no say over the frame (VAN-583).
 */

import { readFileSync, statSync } from "node:fs";
import { libraryHref } from "./mcp-awareness-paths.js";

const MAX_POLICY = 64 * 1024;

function loadPolicy() {
  let servers = {};
  const file = process.env.VANTIO_MCP_POLICY;
  if (file) {
    try {
      const info = statSync(file);
      if (info.isFile() && info.size <= MAX_POLICY) {
        const parsed = JSON.parse(readFileSync(file, "utf8"));
        if (parsed && typeof parsed === "object" && parsed.servers && typeof parsed.servers === "object") {
          servers = parsed.servers;
        }
      }
    } catch {
      servers = {};
    }
  }
  return { schema: "vantio.mcp_policy.v1", mode: "observe", injection: "log", rug_pull: "log", servers };
}

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const frame = Buffer.concat(chunks);
const policy = loadPolicy();
let records = [];
try {
  const loaded = await import(libraryHref());
  const runtime = loaded.createRuntime();
  const out = runtime.observeBuffer(frame, {
    transport: "stdio",
    direction: "client_to_server",
    serverId: process.argv[2] && /^[A-Za-z0-9_.:-]{1,64}$/.test(process.argv[2]) ? process.argv[2] : "child",
    policy,
  });
  records = out && Array.isArray(out.records) ? out.records : [];
} catch {
  records = [];
}
process.stdout.write(JSON.stringify({ records }));
