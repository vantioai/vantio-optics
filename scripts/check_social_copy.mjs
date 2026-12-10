/**
 * Wording check for docs/social/optics-pin-2026-12.
 * The checklist fence is the term list. Text outside it is what gets scanned.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const SOCIAL_DIR = "docs/social/optics-pin-2026-12";
const DURATION = "21 minutes 10.4 seconds";
const PROGRAM_SENTENCE = "finished without a passing test run";
const PROGRAM_LABEL = "Printed by the program in this session";
const END_CUE = "00:00:19,800 --> 00:00:24,600";

const WORD = /\b(block(?:s|ed|ing)?|enforce(?:s|d|ment)?|enforcing|protect(?:s|ed|ing|ion)?|secure(?:s|d|ly)?|securing|unhackable|audited|shipped|allow(?:s|ed|ing)?|stop(?:s|ped|ping)?|prevent(?:s|ed|ing)?|control(?:s|led|ling)?|proof)\b/gi;
const MIT = /\bmit\b/gi;
const PHRASES = [
  ["every ai", /every\s+ai\b/gi],
  ["observe-only", /observe-only/gi],
  ["observe only", /observe\s+only/gi],
  ["open source", /open\s+source/gi],
  ["vantio.ai", /vantio\.ai/gi],
  ["ai agents", /ai\s+agents\b/gi],
  ["ai agent", /ai\s+agent\b/gi],
];

export function stripChecklist(text) {
  return String(text).replace(/```wording-checklist\n[\s\S]*?```/g, "");
}

export function findWordingHits(text) {
  const body = stripChecklist(text);
  const hits = new Set();
  for (const match of body.matchAll(WORD)) hits.add(match[0].toLowerCase());
  for (const match of body.matchAll(MIT)) hits.add(match[0].toLowerCase());
  for (const [label, pattern] of PHRASES) {
    if (pattern.test(body)) hits.add(label);
  }
  return [...hits];
}

export function hookLines(markdown) {
  return String(markdown)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+\.\s+/.test(line));
}

export function checkHooks(markdown) {
  const errors = [];
  const lines = hookLines(markdown);
  if (lines.length !== 10) errors.push(`expected 10 hooks, found ${lines.length}`);
  lines.forEach((line, index) => {
    const n = index + 1;
    if (!line.includes(DURATION)) errors.push(`hook ${n} does not state ${DURATION}`);
    if (!line.includes("?")) errors.push(`hook ${n} is not a question`);
    if (/\bhour\b/i.test(line)) errors.push(`hook ${n} says hour`);
  });
  return errors;
}

const OLD_DURATION = new RegExp(
  ["263", "\\.", "2"].join("") + "|" + ["4", "m", "23"].join("") + "|" + ["4 minutes ", "23"].join("") + "(?:\\.2)?",
  "i",
);

export function oldDurationHits(text) {
  return OLD_DURATION.test(String(text));
}

export function failedTestCueErrors(text, options = {}) {
  const body = String(text);
  const errors = [];
  if (!body.includes(PROGRAM_SENTENCE)) errors.push("missing the program sentence");
  if (!body.includes(PROGRAM_LABEL)) errors.push("missing the program label");
  if (options.requireEndCue) {
    const cue = body.split(/\n\s*\n/).find((part) => part.includes(PROGRAM_SENTENCE));
    if (!cue || !cue.includes(END_CUE)) errors.push("the program sentence is not in an end cue");
  }
  return errors;
}

export function toolCountClaim(caption, logCount) {
  const match = String(caption).match(/\b(\d+)\s+tool calls\b/i);
  if (!match) return { ok: true, claimed: null, logCount };
  const claimed = Number(match[1]);
  return { ok: claimed === logCount, claimed, logCount };
}

export function pngSize(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 24) return null;
  if (buf[0] !== 0x89 || buf.toString("ascii", 1, 4) !== "PNG") return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function readBoxes(buf, start, end) {
  const boxes = [];
  let off = start;
  while (off + 8 <= end) {
    let size = buf.readUInt32BE(off);
    const type = buf.toString("ascii", off + 4, off + 8);
    let header = 8;
    if (size === 1) {
      if (off + 16 > end) break;
      size = Number(buf.readBigUInt64BE(off + 8));
      header = 16;
    } else if (size === 0) {
      size = end - off;
    }
    if (size < header || off + size > end) break;
    boxes.push({ type, start: off, header, size });
    off += size;
  }
  return boxes;
}

function walk(buf, start, end, want, found) {
  for (const box of readBoxes(buf, start, end)) {
    if (want.has(box.type)) found.push(box);
    if (box.type === "moov" || box.type === "trak" || box.type === "mdia" || box.type === "minf" || box.type === "stbl") {
      walk(buf, box.start + box.header, box.start + box.size, want, found);
    }
  }
}

function fixed1616(buf, off) {
  return buf.readUInt32BE(off) / 65536;
}

export function mp4Info(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
  if (buf.toString("ascii", 4, 8) !== "ftyp") return null;
  const found = [];
  walk(buf, 0, buf.length, new Set(["mvhd", "tkhd", "avc1"]), found);
  const mvhd = found.find((box) => box.type === "mvhd");
  const tracks = found.filter((box) => box.type === "tkhd");
  if (!mvhd || tracks.length === 0) return null;
  const version = buf[mvhd.start + mvhd.header];
  let timescale;
  let duration;
  if (version === 1) {
    timescale = buf.readUInt32BE(mvhd.start + mvhd.header + 20);
    duration = Number(buf.readBigUInt64BE(mvhd.start + mvhd.header + 24));
  } else {
    timescale = buf.readUInt32BE(mvhd.start + mvhd.header + 12);
    duration = buf.readUInt32BE(mvhd.start + mvhd.header + 16);
  }
  let width = 0;
  let height = 0;
  for (const tkhd of tracks) {
    const ver = buf[tkhd.start + tkhd.header];
    const base = tkhd.start + tkhd.header + (ver === 1 ? 88 : 76);
    const w = fixed1616(buf, base);
    const h = fixed1616(buf, base + 4);
    if (w > width) {
      width = w;
      height = h;
    }
  }
  return {
    h264: found.some((box) => box.type === "avc1") || buf.includes(Buffer.from("avc1")),
    width,
    height,
    duration: timescale ? duration / timescale : 0,
  };
}

export function checkSocialTree(root) {
  const dir = join(root, SOCIAL_DIR);
  const errors = [];
  const hooks = readFileSync(join(dir, "HOOKS.md"), "utf8");
  const capture = readFileSync(join(dir, "CAPTURE.md"), "utf8");
  const texts = [
    ["HOOKS.md", hooks],
    ["CAPTURE.md", capture],
    ["clip-9x16.srt", readFileSync(join(dir, "clip-9x16.srt"), "utf8")],
    ["clip-1x1.srt", readFileSync(join(dir, "clip-1x1.srt"), "utf8")],
  ];
  for (const [name, text] of texts) {
    const hits = findWordingHits(text);
    if (hits.length) errors.push(`${name} wording: ${hits.join(", ")}`);
    if (/\bqwen2\.5:3b\b/i.test(text)) errors.push(`${name} names the model id`);
    if (oldDurationHits(text)) errors.push(`${name} still has the old duration`);
    if (toolCountClaim(text, 14).claimed === 31) errors.push(`${name} claims 31 tool calls`);
  }
  for (const name of ["clip-9x16.srt", "clip-1x1.srt"]) {
    const cueErrors = failedTestCueErrors(readFileSync(join(dir, name), "utf8"), { requireEndCue: true });
    for (const error of cueErrors) errors.push(`${name} ${error}`);
  }
  const captureCueErrors = failedTestCueErrors(capture);
  for (const error of captureCueErrors) errors.push(`CAPTURE.md ${error}`);
  if (!capture.includes("session mark file")) errors.push("CAPTURE.md does not cite the session mark file");
  if (!capture.includes("The run file and the MCP jsonl do not contain that sentence.")) {
    errors.push("CAPTURE.md does not say the run file and the jsonl omit the sentence");
  }
  if (/that sentence is not|so it is not in the clip|not inside the visible frames|not inside the frames/i.test(capture)) {
    errors.push("CAPTURE.md still says the program sentence is off screen");
  }
  for (const error of checkHooks(hooks)) errors.push(error);
  if (/^1\.\s+I\b/m.test(hooks)) errors.push("hook 1 has a first-person speaker");
  const clips = [
    ["clip-9x16.mp4", 1080, 1920],
    ["clip-1x1.mp4", 1080, 1080],
  ];
  for (const [name, width, height] of clips) {
    const info = mp4Info(readFileSync(join(dir, name)));
    if (!info) {
      errors.push(`${name} is not a readable mp4`);
      continue;
    }
    if (!info.h264) errors.push(`${name} is not H.264`);
    if (info.width !== width || info.height !== height) {
      errors.push(`${name} is ${info.width}x${info.height}, expected ${width}x${height}`);
    }
    if (Math.abs(info.duration - 24.6) > 0.05) {
      errors.push(`${name} duration ${info.duration} is not within 0.05s of 24.6`);
    }
  }
  const covers = readdirSync(join(dir, "covers")).filter((name) => name.endsWith(".png")).sort();
  if (covers.length !== 6) errors.push(`expected 6 covers, found ${covers.length}`);
  for (const name of covers) {
    const size = pngSize(readFileSync(join(dir, "covers", name)));
    const expected = name.endsWith("-9x16.png")
      ? [1080, 1920]
      : name.endsWith("-1x1.png")
        ? [1080, 1080]
        : null;
    if (!size || !expected) {
      errors.push(`${name} is not a sized png`);
      continue;
    }
    if (size.width !== expected[0] || size.height !== expected[1]) {
      errors.push(`${name} is ${size.width}x${size.height}`);
    }
  }
  return { ok: errors.length === 0, errors };
}
