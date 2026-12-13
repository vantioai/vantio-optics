"use strict";

// Optional fields on vantio.mcp_observation.v1 (VAN-642). The same rules live
// in python-wrap/mcp_awareness.py.
//
// trace_id: only the W3C trace-id form, 32 lowercase hex characters, not all
// zero (the VAN-594 rule). An incoming TRACEPARENT's trace-id is used first,
// then VANTIO_TRACE_ID when it has that form. Otherwise the field is left out.
//
// pid_start: the start time of the writing process, field 22 of
// /proc/<pid>/stat (clock ticks since boot), so `pid` plus `pid_start` names
// one process even after the PID is reused. Linux only; left out when the
// file cannot be read or parsed.

const { readFileSync } = require("node:fs");

const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const ZERO_TRACE_ID = "0".repeat(32);
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

function validTraceId(value) {
  return typeof value === "string" && TRACE_ID_RE.test(value) && value !== ZERO_TRACE_ID;
}

// The trace-id of a W3C traceparent header value, or null.
function traceIdFromTraceparent(value) {
  if (typeof value !== "string") return null;
  const m = TRACEPARENT_RE.exec(value.trim());
  if (!m) return null;
  const [, version, traceId, parentId, , rest] = m;
  if (version === "ff") return null;
  if (version === "00" && rest !== undefined) return null;
  if (parentId === "0000000000000000") return null;
  return validTraceId(traceId) ? traceId : null;
}

function traceIdFromEnv(env = process.env) {
  const fromParent = traceIdFromTraceparent(env.TRACEPARENT);
  if (fromParent) return fromParent;
  return validTraceId(env.VANTIO_TRACE_ID) ? env.VANTIO_TRACE_ID : null;
}

// Field 22 of a /proc/<pid>/stat line. The command name (field 2) can hold
// spaces and ")", so fields are counted after the last ")".
function startTicksFromStat(text) {
  if (typeof text !== "string") return null;
  const close = text.lastIndexOf(")");
  if (close === -1) return null;
  const fields = text.slice(close + 1).trim().split(/\s+/);
  const value = fields[19];
  if (!value || !/^[0-9]{1,20}$/.test(value)) return null;
  const ticks = Number(value);
  return Number.isSafeInteger(ticks) && ticks >= 0 ? ticks : null;
}

function pidStart(pid = process.pid, statPath = `/proc/${pid}/stat`, platform = process.platform) {
  if (platform !== "linux") return null;
  try {
    return startTicksFromStat(readFileSync(statPath, "utf8"));
  } catch {
    return null;
  }
}

module.exports = { pidStart, startTicksFromStat, traceIdFromEnv, traceIdFromTraceparent, validTraceId };
