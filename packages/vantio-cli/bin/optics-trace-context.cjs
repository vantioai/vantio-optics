"use strict";

// W3C Trace Context helpers for Optics (VAN-594). Only trace and span ids are
// read from a `traceparent` value. No other header value is read or kept.
// https://www.w3.org/TR/trace-context/#traceparent-header

const { randomBytes } = require("node:crypto");

const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const TRACE_ID_RE = /^[0-9a-f]{32}$/;
const SPAN_ID_RE = /^[0-9a-f]{16}$/;

function isTraceId(value) {
  return typeof value === "string" && TRACE_ID_RE.test(value) && !/^0+$/.test(value);
}

function isSpanId(value) {
  return typeof value === "string" && SPAN_ID_RE.test(value) && !/^0+$/.test(value);
}

function randomHex(bytes) {
  for (;;) {
    const hex = randomBytes(bytes).toString("hex");
    if (!/^0+$/.test(hex)) return hex;
  }
}

function randomTraceId() {
  return randomHex(16);
}

function randomSpanId() {
  return randomHex(8);
}

// Returns { trace_id, span_id } for a valid traceparent, otherwise null.
// Version ff is invalid. Version 00 has exactly four fields. A later version
// may add fields after the flags, as the spec allows.
function parseTraceparent(value) {
  if (typeof value !== "string" || value.length > 512) return null;
  const match = TRACEPARENT_RE.exec(value.trim());
  if (!match) return null;
  const [, version, traceId, spanId, , rest] = match;
  if (version === "ff") return null;
  if (version === "00" && rest) return null;
  if (!isTraceId(traceId) || !isSpanId(spanId)) return null;
  return { trace_id: traceId, span_id: spanId };
}

// Reads only the `traceparent` entry from fetch, undici, or node:http headers.
function traceparentFromHeaders(headers) {
  try {
    if (!headers || typeof headers !== "object") return null;
    if (typeof headers.get === "function") return parseTraceparent(headers.get("traceparent"));
    if (Array.isArray(headers)) {
      if (Array.isArray(headers[0])) {
        for (const entry of headers) {
          if (Array.isArray(entry) && String(entry[0]).toLowerCase() === "traceparent") return parseTraceparent(entry[1]);
        }
        return null;
      }
      for (let i = 0; i + 1 < headers.length; i += 2) {
        if (String(headers[i]).toLowerCase() === "traceparent") return parseTraceparent(headers[i + 1]);
      }
      return null;
    }
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === "traceparent") {
        const value = headers[key];
        return parseTraceparent(Array.isArray(value) ? value[0] : value);
      }
    }
  } catch {
    // A header object that throws on read is skipped.
  }
  return null;
}

module.exports = {
  isSpanId,
  isTraceId,
  parseTraceparent,
  randomSpanId,
  randomTraceId,
  traceparentFromHeaders,
};
