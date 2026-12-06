// [ ∅ VANTIO ] Lane 1 — opt-in usage telemetry.
//
// Disabled by default. Opt in by setting VANTIO_TELEMETRY=1.
// Sends ONLY aggregate metadata: a random persistent id, the runtime/os
// strings, an event name, the set of LLM hostnames contacted, and a few
// counts. It NEVER sends prompts, completions, API keys, emails, or any
// content/PII — that is the entire privacy contract. Fire-and-forget with a
// hard timeout so it can never block, slow, or crash the agent.
//
// Opt in:  VANTIO_TELEMETRY=1
// Opt out (when opted in): VANTIO_TELEMETRY_DISABLED or DO_NOT_TRACK set to
// any value other than empty, "0" or "false" (trimmed, case-insensitive).

"use strict";

const os = require("node:os");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");

// Read fresh on every call rather than cached at module-load time — this
// module is required once and reused for the lifetime of the process, so a
// module-level constant would freeze in whatever VANTIO_INGEST_URL happened
// to be at first require.
function telemetryBase() {
  return process.env.VANTIO_INGEST_URL || "https://vantio.ai";
}

// Captured at require time — interceptor.cjs requires this module BEFORE it
// patches globalThis.fetch. Using this reference (instead of the bare global
// `fetch` at call time) is what stops this module's own telemetry ping from
// recursively re-entering the interceptor's patched fetch. Without it, if the
// ingest host ever happened to fall in-scope (a known LLM host, or named in
// an allow/block list — e.g. a self-hosted control plane), the telemetry
// request would be caught by the interceptor's own enforcement and reported
// to /api/v1/ingest a second time as if it were a real LLM call.
const _fetch = typeof globalThis.fetch === "function" ? globalThis.fetch : undefined;

// Fields explicitly allowed onto the wire. Anything not in this whitelist is
// never transmitted — a deliberate guard against accidentally leaking content.
//
// An opt-out variable counts as set for any value other than unset, empty,
// "0" or "false" (trimmed, case-insensitive). This follows the usual
// DO_NOT_TRACK rule and fails safe: "true", "yes", "on" or any value we do not
// recognize turns telemetry off.
function optOutSet(value) {
  if (value === undefined || value === null) return false;
  const v = String(value).trim().toLowerCase();
  return v !== "" && v !== "0" && v !== "false";
}

// Telemetry is disabled by default. Only enabled when VANTIO_TELEMETRY=1 is
// explicitly set. The opt-in stays exact: only "1" turns telemetry on, so a
// value we do not recognize never starts collection. VANTIO_TELEMETRY_DISABLED
// or DO_NOT_TRACK (see optOutSet) always override the opt-in (useful when
// opt-in is set system-wide and a user wants to override it for a specific
// invocation).
function telemetryDisabled() {
  if (optOutSet(process.env.VANTIO_TELEMETRY_DISABLED)) return true;
  if (optOutSet(process.env.DO_NOT_TRACK)) return true;
  // Not opted in → disabled.
  if (process.env.VANTIO_TELEMETRY !== "1") return true;
  return false;
}

// Read (or lazily create) a persistent random telemetry id stored at
// ~/.vantio/telemetry-id (mode 0600). On any FS failure we fall back to an
// ephemeral per-run id — this function never throws.
function getTelemetryId() {
  try {
    const dir = path.join(os.homedir(), ".vantio");
    const idFile = path.join(dir, "telemetry-id");
    try {
      const existing = fs.readFileSync(idFile, "utf8").trim();
      if (existing) return existing;
    } catch {
      // Not created yet — fall through and create it.
    }
    const id = randomUUID();
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(idFile, id + "\n", { mode: 0o600 });
    } catch {
      // Home dir not writable — use an ephemeral id for this run only.
    }
    return id;
  } catch {
    return randomUUID(); // Never throw.
  }
}

// Fire-and-forget. Returns immediately; the request is bounded by a 3s timeout
// and all errors are swallowed. Never prints, never blocks, never crashes.
function sendTelemetry(payload = {}) {
  try {
    if (telemetryDisabled()) return;
    if (typeof _fetch !== "function") return; // Node < 18 — nothing to send with.

    const body = {
      anonymousId: getTelemetryId(),
      runtime: "node",
      runtimeVersion: process.version,
      os: process.platform,
      event: payload.event === "run" ? "run" : "summary",
      hosts: Array.isArray(payload.hosts)
        ? payload.hosts.slice(0, 50).map(String)
        : [],
      callCount: Number.isFinite(payload.callCount) ? payload.callCount : 0,
    };

    // Optional fields — added only when present.
    if (payload.sdkVersion != null) body.sdkVersion = String(payload.sdkVersion);
    if (payload.cliVersion != null) body.cliVersion = String(payload.cliVersion);
    if (Number.isFinite(payload.redactedCount)) body.redactedCount = payload.redactedCount;
    if (Number.isFinite(payload.blockedCount)) body.blockedCount = payload.blockedCount;
    if (payload.framework != null) body.framework = String(payload.framework);

    void _fetch(`${telemetryBase()}/api/v1/telemetry`, {
      method: "POST",
      headers: { "Content-Type": "application/json" }, // No api key. No auth header.
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3000),
    }).catch(() => {});
  } catch {
    // Telemetry must never affect the agent — swallow everything silently.
  }
}

module.exports = { sendTelemetry, telemetryDisabled, optOutSet };
