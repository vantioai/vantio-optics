/**
 * Bounded MCP framing and a JSON walker that keeps the first duplicate key.
 * String values stay on the ephemeral tree only. Callers must not put that
 * tree on a record or a session.
 */

import { MAX_ARRAY, MAX_DEPTH, MAX_FRAME, MAX_KEYS } from "./bounds.js";

const DECODER = new TextDecoder("utf-8", { fatal: true });

export function decodeUtf8(buffer) {
  try {
    return { ok: true, text: DECODER.decode(buffer) };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

function skipWs(ctx) {
  const s = ctx.s;
  while (ctx.i < ctx.n) {
    const c = s.charCodeAt(ctx.i);
    if (c === 32 || c === 9 || c === 10 || c === 13) ctx.i += 1;
    else break;
  }
}

function fail() {
  return null;
}

// A lenient JSON reader (Go's encoding/json, for one) matches a field name in
// any letter case. The long s (U+017F) is the one non-ASCII letter that folds
// into a letter of these names. Keys are fold-checked here, stored or not, so
// the key cap (a memory bound) cannot hide one.
const FOLD_NAMES = new Set(["jsonrpc", "method", "id", "params", "result", "error", "name", "arguments"]);

export function foldKey(key) {
  return key.toLowerCase().replace(/\u017f/g, "s");
}

function noteFold(folds, key, value) {
  if (key.length > 9) return folds;
  const name = foldKey(key);
  if (!FOLD_NAMES.has(name)) return folds;
  const map = folds || new Map();
  const hit = map.get(name);
  if (hit) hit.count += 1;
  else map.set(name, { count: 1, value });
  return map;
}

function parseValue(ctx) {
  if (ctx.depth > MAX_DEPTH) {
    ctx.truncated = true;
    return skipValue(ctx) ? { t: "truncated" } : fail();
  }
  const s = ctx.s;
  if (ctx.i >= ctx.n) return fail();
  const c = s[ctx.i];
  if (c === "{") return parseObject(ctx);
  if (c === "[") return parseArray(ctx);
  if (c === '"') return parseString(ctx);
  if (c === "t") return consumeLit(ctx, "true", { t: "bool", v: true });
  if (c === "f") return consumeLit(ctx, "false", { t: "bool", v: false });
  if (c === "n") return consumeLit(ctx, "null", { t: "null" });
  if (c === "-" || (c >= "0" && c <= "9")) return parseNumber(ctx);
  return fail();
}

function consumeLit(ctx, lit, node) {
  if (ctx.s.startsWith(lit, ctx.i)) {
    ctx.i += lit.length;
    return node;
  }
  return fail();
}

function parseNumber(ctx) {
  const start = ctx.i;
  const s = ctx.s;
  if (s[ctx.i] === "-") ctx.i += 1;
  if (ctx.i >= ctx.n || s[ctx.i] < "0" || s[ctx.i] > "9") return fail();
  if (s[ctx.i] === "0") ctx.i += 1;
  else {
    while (ctx.i < ctx.n && s[ctx.i] >= "0" && s[ctx.i] <= "9") ctx.i += 1;
  }
  if (s[ctx.i] === ".") {
    ctx.i += 1;
    const frac = ctx.i;
    while (ctx.i < ctx.n && s[ctx.i] >= "0" && s[ctx.i] <= "9") ctx.i += 1;
    if (ctx.i === frac) return fail();
  }
  if (s[ctx.i] === "e" || s[ctx.i] === "E") {
    ctx.i += 1;
    if (s[ctx.i] === "+" || s[ctx.i] === "-") ctx.i += 1;
    const exp = ctx.i;
    while (ctx.i < ctx.n && s[ctx.i] >= "0" && s[ctx.i] <= "9") ctx.i += 1;
    if (ctx.i === exp) return fail();
  }
  const lex = s.slice(start, ctx.i);
  if (lex.length > 64) ctx.truncated = true;
  return { t: "number", lex: lex.slice(0, 64) };
}

function parseString(ctx) {
  const s = ctx.s;
  if (s[ctx.i] !== '"') return fail();
  ctx.i += 1;
  let out = "";
  while (ctx.i < ctx.n) {
    const c = s[ctx.i];
    if (c === '"') {
      ctx.i += 1;
      return { t: "string", v: out, bytes: Buffer.byteLength(out) };
    }
    if (c === "\\") {
      const esc = escapeOne(ctx);
      if (esc == null) return fail();
      out += esc;
      continue;
    }
    const code = s.charCodeAt(ctx.i);
    if (code < 0x20) return fail();
    out += c;
    ctx.i += 1;
  }
  return fail();
}

function escapeOne(ctx) {
  const s = ctx.s;
  ctx.i += 1;
  if (ctx.i >= ctx.n) return null;
  const c = s[ctx.i];
  ctx.i += 1;
  if (c === '"' || c === "\\" || c === "/") return c;
  if (c === "b") return "\b";
  if (c === "f") return "\f";
  if (c === "n") return "\n";
  if (c === "r") return "\r";
  if (c === "t") return "\t";
  if (c === "u") {
    if (ctx.i + 4 > ctx.n) return null;
    const hex = s.slice(ctx.i, ctx.i + 4);
    if (!/^[0-9a-fA-F]{4}$/.test(hex)) return null;
    ctx.i += 4;
    const unit = parseInt(hex, 16);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      if (
        s[ctx.i] === "\\" &&
        s[ctx.i + 1] === "u" &&
        /^[0-9a-fA-F]{4}$/.test(s.slice(ctx.i + 2, ctx.i + 6))
      ) {
        const low = parseInt(s.slice(ctx.i + 2, ctx.i + 6), 16);
        if (low >= 0xdc00 && low <= 0xdfff) {
          ctx.i += 6;
          return String.fromCharCode(unit, low);
        }
      }
      return null;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return null;
    return String.fromCharCode(unit);
  }
  return null;
}

function parseObject(ctx) {
  const s = ctx.s;
  ctx.i += 1;
  ctx.depth += 1;
  const map = Object.create(null);
  const order = [];
  let dup = false;
  skipWs(ctx);
  if (s[ctx.i] === "}") {
    ctx.i += 1;
    ctx.depth -= 1;
    return { t: "object", map, order, dup };
  }
  let stored = 0;
  let folds = null;
  while (ctx.i < ctx.n) {
    if (s[ctx.i] !== '"') {
      ctx.depth -= 1;
      return fail();
    }
    const keyNode = parseString(ctx);
    if (!keyNode) {
      ctx.depth -= 1;
      return fail();
    }
    skipWs(ctx);
    if (s[ctx.i] !== ":") {
      ctx.depth -= 1;
      return fail();
    }
    ctx.i += 1;
    skipWs(ctx);
    const value = parseValue(ctx);
    if (!value) {
      ctx.depth -= 1;
      return fail();
    }
    folds = noteFold(folds, keyNode.v, value);
    if (Object.prototype.hasOwnProperty.call(map, keyNode.v)) {
      dup = true;
      ctx.dups = true;
    } else if (stored < MAX_KEYS) {
      map[keyNode.v] = value;
      order.push(keyNode.v);
      stored += 1;
    } else {
      ctx.truncated = true;
    }
    skipWs(ctx);
    if (s[ctx.i] === ",") {
      ctx.i += 1;
      skipWs(ctx);
      continue;
    }
    if (s[ctx.i] === "}") {
      ctx.i += 1;
      ctx.depth -= 1;
      return { t: "object", map, order, dup, folds };
    }
    ctx.depth -= 1;
    return fail();
  }
  ctx.depth -= 1;
  return fail();
}

function parseArray(ctx) {
  const s = ctx.s;
  ctx.i += 1;
  ctx.depth += 1;
  const items = [];
  let total = 0;
  let truncated = false;
  skipWs(ctx);
  if (s[ctx.i] === "]") {
    ctx.i += 1;
    ctx.depth -= 1;
    return { t: "array", items, total: 0, truncated: false };
  }
  while (ctx.i < ctx.n) {
    const value = parseValue(ctx);
    if (!value) {
      ctx.depth -= 1;
      return fail();
    }
    total += 1;
    if (items.length < MAX_ARRAY) items.push(value);
    else {
      truncated = true;
      ctx.truncated = true;
    }
    skipWs(ctx);
    if (s[ctx.i] === ",") {
      ctx.i += 1;
      skipWs(ctx);
      continue;
    }
    if (s[ctx.i] === "]") {
      ctx.i += 1;
      ctx.depth -= 1;
      return { t: "array", items, total, truncated };
    }
    ctx.depth -= 1;
    return fail();
  }
  ctx.depth -= 1;
  return fail();
}

/** Skip a value when depth is already past the cap. Still bounds by the frame. */
function skipValue(ctx) {
  const s = ctx.s;
  if (ctx.i >= ctx.n) return false;
  const c = s[ctx.i];
  if (c === '"') return parseString(ctx) != null;
  if (c === "{") return skipContainer(ctx, "{", "}");
  if (c === "[") return skipContainer(ctx, "[", "]");
  if (c === "t") return consumeLit(ctx, "true", { t: "bool", v: true }) != null;
  if (c === "f") return consumeLit(ctx, "false", { t: "bool", v: false }) != null;
  if (c === "n") return consumeLit(ctx, "null", { t: "null" }) != null;
  if (c === "-" || (c >= "0" && c <= "9")) return parseNumber(ctx) != null;
  return false;
}

function skipContainer(ctx, open, close) {
  const s = ctx.s;
  let depth = 0;
  let inString = false;
  let escape = false;
  for (; ctx.i < ctx.n; ctx.i += 1) {
    const c = s[ctx.i];
    if (inString) {
      if (escape) {
        escape = false;
        continue;
      }
      if (c === "\\") {
        escape = true;
        continue;
      }
      if (c === '"') inString = false;
      continue;
    }
    if (c === '"') {
      inString = true;
      continue;
    }
    if (c === open) depth += 1;
    else if (c === close) {
      depth -= 1;
      if (depth === 0) {
        ctx.i += 1;
        return true;
      }
    }
  }
  return false;
}

export function parseJson(text) {
  if (typeof text !== "string") return { ok: false, reason: "malformed_json" };
  let s = text;
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
  const ctx = { s, i: 0, n: s.length, depth: 0, truncated: false, dups: false };
  skipWs(ctx);
  if (ctx.i >= ctx.n) return { ok: false, reason: "malformed_json" };
  const value = parseValue(ctx);
  if (!value) return { ok: false, reason: "malformed_json" };
  skipWs(ctx);
  if (ctx.i !== ctx.n) return { ok: false, reason: "malformed_json" };
  return { ok: true, value, truncated: ctx.truncated, dups: ctx.dups };
}

function frame(kind, raw, extra) {
  return { kind, raw, ...extra };
}

export function createFramer(transport) {
  let buf = Buffer.alloc(0);
  // The first `scanned` bytes of `buf` are known to hold no line end (stdio).
  let scanned = 0;
  const kind = transport || "stdio";

  function pull(end) {
    if (kind === "sse") return pullSse(end);
    if (kind === "http") return pullHttp(end);
    if (kind === "json-body") return pullJsonBody(end);
    return pullStdio(end);
  }

  // Frames come one at a time, so a caller judges and forwards each before the
  // next is built. Memory stays at one piece of at most MAX_FRAME bytes.
  // Input waits in `pending` and is taken from the front. A call made from
  // inside a caller's frame handler first takes what the outer call had left,
  // then its own bytes, so the byte order holds and nothing is read twice.
  const pending = [];
  let pendingOff = 0;
  function* iterate(chunk) {
    const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (next.length) pending.push(next);
    while (pending.length) {
      const room = MAX_FRAME - buf.length;
      if (room <= 0) {
        buf = Buffer.alloc(0);
        scanned = 0;
        yield frame("oversize", Buffer.alloc(0));
        continue;
      }
      const head = pending[0];
      const take = Math.min(room, head.length - pendingOff);
      const piece = head.subarray(pendingOff, pendingOff + take);
      pendingOff += take;
      if (pendingOff >= head.length) {
        pending.shift();
        pendingOff = 0;
      }
      buf = buf.length === 0 ? Buffer.from(piece) : Buffer.concat([buf, piece]);
      yield* pull(false);
      if (buf.length >= MAX_FRAME) {
        buf = Buffer.alloc(0);
        scanned = 0;
        yield frame("oversize", Buffer.alloc(0));
      }
    }
  }

  function push(chunk) {
    const out = [];
    for (const fr of iterate(chunk)) out.push(fr);
    return out;
  }

  function finish() {
    const out = [];
    // Input a stopped caller left behind is framed first.
    for (const fr of iterate(Buffer.alloc(0))) out.push(fr);
    for (const fr of pull(true)) out.push(fr);
    if (buf.length > MAX_FRAME) {
      buf = Buffer.alloc(0);
      scanned = 0;
      out.push(frame("oversize", Buffer.alloc(0)));
    }
    return out;
  }

  // buf and scanned are brought up to date before a frame goes out, so a
  // caller that stops early, throws, or pushes more input from inside its own
  // handler can neither re-read nor skip a byte.
  function* pullStdio(end) {
    while (buf.length) {
      if (startsWithContentLength(buf)) {
        scanned = 0;
        const taken = takeContentLength(end);
        if (taken === "need") return;
        if (taken) yield taken;
        continue;
      }
      // A line ends at LF, at CRLF, or at a lone CR. A reader that splits on
      // CR sees a frame after a CR as a line of its own. The raw bytes of each
      // line keep their CR and LF as they came.
      const eol = findLineEnd(buf, scanned);
      if (eol < 0) {
        if (end) {
          const rest = buf;
          buf = Buffer.alloc(0);
          scanned = 0;
          yield lineFrame(rest);
          return;
        }
        scanned = buf.length;
        return;
      }
      let cut = eol + 1;
      if (buf[eol] === 0x0d) {
        if (cut < buf.length) {
          if (buf[cut] === 0x0a) cut += 1;
        } else if (!end) {
          // A CR is the last byte. A LF may follow in the next chunk, and a
          // CRLF line must be judged whole. Hold a line that is checked; a
          // line that is ignored anyway goes on at once.
          if (lineFrame(buf.subarray(0, cut)).kind !== "ignore") {
            scanned = eol;
            return;
          }
        }
      }
      const line = lineFrame(buf.subarray(0, cut));
      buf = buf.subarray(cut);
      scanned = 0;
      yield line;
    }
  }

  function lineFrame(raw) {
    // A bare line end is an empty line. Most of a CR-dense stream is this.
    if (raw.length <= 2 && (raw[0] === 0x0d || raw[0] === 0x0a) && (raw.length === 1 || raw[1] === 0x0a)) {
      return frame("ignore", raw, { reason: "empty" });
    }
    let text;
    const decoded = decodeUtf8(raw);
    if (!decoded.ok) return frame("invalid_utf8", raw);
    text = decoded.text.replace(/\r?\n$|\r$/, "");
    if (text.length === 0) return frame("ignore", raw, { reason: "empty" });
    const trimmed = text.replace(LEADING_STRIP, "");
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) {
      return frame("ignore", raw, { reason: "ignored_non_json" });
    }
    return frame("json", raw, { text: trimmed });
  }

  // A Content-Length block is one frame only when a reader of either framing
  // sees the same thing in it. The header block: `Name: value` lines that each
  // end in CRLF, then an empty CRLF line; the names are Content-Length (once,
  // digits only) and Content-Type. The body: exactly the declared bytes, with
  // no CR or LF in them, so a reader that splits lines finds no line of its
  // own inside. Anything else is a malformed frame, which enforce withholds:
  // the header lines read so far, or the first line when that one is at fault,
  // or the header and body when the body is at fault. What follows is framed
  // again from the next byte, so no byte passes without being part of a frame.
  function takeContentLength(end) {
    let pos = 0;
    let count = 0;
    let len = 0;
    let sep = -1;
    let lines = 0;
    while (sep < 0) {
      let eol = pos;
      while (eol < buf.length && eol - pos <= MAX_HEADER_LINE && buf[eol] !== 0x0d && buf[eol] !== 0x0a) eol += 1;
      // A line end may still come, unless the line is already too long. At
      // the end of input it never will.
      const open = eol >= buf.length || (buf[eol] === 0x0d && eol + 1 >= buf.length);
      if (open && !end) return "need";
      const crlf = !open && buf[eol] === 0x0d && buf[eol + 1] === 0x0a;
      const line = buf.subarray(pos, eol).toString("latin1");
      if (crlf && line.length === 0) {
        sep = eol + 2;
        break;
      }
      lines += 1;
      const header = crlf && lines <= MAX_HEADER_LINES ? HEADER_LINE.exec(line) : null;
      const isLength = header != null && header[1].toLowerCase() === "content-length";
      if (!header || (isLength && !/^[0-9]+$/.test(header[2]))) {
        let cut = pos;
        if (pos === 0) cut = open ? eol : crlf ? eol + 2 : eol + 1;
        return malformedHead(cut);
      }
      if (isLength) {
        count += 1;
        len = Number(header[2]);
      }
      pos = eol + 2;
    }
    if (count !== 1) return malformedHead(sep);
    if (!Number.isSafeInteger(len) || len > MAX_FRAME) {
      buf = Buffer.alloc(0);
      return frame("oversize", Buffer.alloc(0));
    }
    if (buf.length < sep + len) {
      if (!end) return "need";
      return malformedHead(buf.length);
    }
    const raw = buf.subarray(0, sep + len);
    const body = buf.subarray(sep, sep + len);
    buf = buf.subarray(sep + len);
    if (body.includes(0x0a) || body.includes(0x0d)) {
      return frame("malformed_frame", raw, { reason: "content_length_rejected" });
    }
    const decoded = decodeUtf8(body);
    if (!decoded.ok) return frame("invalid_utf8", raw);
    return frame("json", raw, { text: decoded.text });
  }

  function malformedHead(cut) {
    const raw = buf.subarray(0, cut);
    buf = buf.subarray(cut);
    return frame("malformed_frame", raw, { reason: "content_length_rejected" });
  }

  function pullSse(end) {
    const out = [];
    while (true) {
      const sep = findBlank(buf);
      if (!sep) {
        if (end && buf.length) {
          out.push(sseEvent(buf, buf.length));
          buf = Buffer.alloc(0);
        }
        break;
      }
      out.push(sseEvent(buf, sep.at));
      buf = buf.subarray(sep.next);
    }
    return out.filter(Boolean);
  }

  function pullHttp(end) {
    const out = [];
    if (buf.length === 0) return out;
    const sep = findHeaderEnd(buf);
    if (sep < 0) {
      if (end) {
        out.push(frame("malformed_frame", buf, { reason: "malformed_frame" }));
        buf = Buffer.alloc(0);
      }
      return out;
    }
    const headBuf = buf.subarray(0, sep);
    const head = headBuf.toString("latin1");
    if (/transfer-encoding\s*:\s*chunked/i.test(head)) {
      buf = Buffer.alloc(0);
      out.push(frame("malformed_frame", headBuf, { reason: "chunked_unsupported" }));
      return out;
    }
    const lens = [...head.matchAll(/content-length\s*:\s*([0-9]+)/gi)];
    if (lens.length > 1) {
      buf = Buffer.alloc(0);
      out.push(frame("malformed_frame", headBuf, { reason: "content_length_rejected" }));
      return out;
    }
    let len = lens.length === 1 ? Number(lens[0][1]) : null;
    if (len != null && (!Number.isSafeInteger(len) || len > MAX_FRAME)) {
      buf = Buffer.alloc(0);
      out.push(frame("oversize", Buffer.alloc(0)));
      return out;
    }
    if (len == null) {
      if (!end) return out;
      len = buf.length - sep;
    }
    if (buf.length < sep + len) {
      if (end) {
        out.push(frame("malformed_frame", buf, { reason: "malformed_frame" }));
        buf = Buffer.alloc(0);
      }
      return out;
    }
    const raw = buf.subarray(0, sep + len);
    const body = buf.subarray(sep, sep + len);
    buf = buf.subarray(sep + len);
    const type = headerValue(head, "content-type");
    if (type.includes("text/event-stream")) {
      const sse = createFramer("sse");
      for (const fr of sse.push(body)) out.push(fr);
      for (const fr of sse.finish()) out.push(fr);
      return out;
    }
    const decoded = decodeUtf8(body);
    if (!decoded.ok) {
      out.push(frame("invalid_utf8", raw));
      return out;
    }
    out.push(frame("json", raw, { text: decoded.text }));
    return out;
  }

  function pullJsonBody(end) {
    if (!end && buf.length === 0) return [];
    if (!end) return [];
    const raw = buf;
    buf = Buffer.alloc(0);
    const decoded = decodeUtf8(raw);
    if (!decoded.ok) return [frame("invalid_utf8", raw)];
    return [frame("json", raw, { text: decoded.text })];
  }

  return {
    push,
    finish,
    iterate,
    buffered() {
      return buf.length;
    },
  };
}

// Bytes looked at by findLineEnd. Tests read it to check that scanning is
// linear in the input; nothing else does.
export const scanStats = { bytes: 0 };

// One forward scan from `from`. Returns the index of the first LF or CR, or -1.
function findLineEnd(buffer, from) {
  for (let i = from; i < buffer.length; i += 1) {
    const b = buffer[i];
    if (b === 0x0a || b === 0x0d) {
      scanStats.bytes += i - from + 1;
      return i;
    }
  }
  scanStats.bytes += buffer.length - from;
  return -1;
}

// What a reader may strip from the start of a line before it parses it:
// JavaScript trim() (the White_Space code points, the line terminators and
// U+FEFF, all in \s) and Python str.strip(), which also takes U+001C to
// U+001F and U+0085.
const LEADING_STRIP = /^[\s\u001c-\u001f\u0085]+/;

// A header block is short. These caps bound what is read again when a block
// arrives in pieces.
const MAX_HEADER_LINE = 256;
const MAX_HEADER_LINES = 4;

// One header line of a Content-Length block, without its CRLF.
const HEADER_LINE = /^(content-length|content-type):[ \t]*([A-Za-z0-9 \t;=\/+.\-"_]*)$/i;

function startsWithContentLength(buffer) {
  const n = Math.min(buffer.length, 20);
  const head = buffer.subarray(0, n).toString("latin1").toLowerCase();
  return head.startsWith("content-length:");
}

function findHeaderEnd(buffer) {
  const crlf = buffer.indexOf("\r\n\r\n");
  if (crlf >= 0) return crlf + 4;
  return -1;
}

function findBlank(buffer) {
  const a = buffer.indexOf("\n\n");
  const b = buffer.indexOf("\r\n\r\n");
  if (a < 0 && b < 0) return null;
  if (a >= 0 && (b < 0 || a < b)) return { at: a, next: a + 2 };
  return { at: b, next: b + 4 };
}

function sseEvent(raw, end) {
  const decoded = decodeUtf8(raw.subarray(0, end));
  if (!decoded.ok) return frame("invalid_utf8", raw.subarray(0, end));
  const lines = decoded.text.split(/\r?\n/);
  const data = [];
  let commentOnly = true;
  for (const line of lines) {
    if (line.length === 0) continue;
    if (line.startsWith(":")) continue;
    commentOnly = false;
    if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
  }
  if (commentOnly || data.length === 0) {
    return frame("ignore", raw.subarray(0, end), { reason: "empty" });
  }
  return frame("json", raw.subarray(0, end), { text: data.join("\n") });
}

function headerValue(head, name) {
  const re = new RegExp(`^${name}\\s*:\\s*(.*)$`, "im");
  const m = head.match(re);
  return m ? m[1].trim().toLowerCase() : "";
}
