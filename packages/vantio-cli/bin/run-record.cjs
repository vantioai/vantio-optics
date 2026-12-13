"use strict";
// Run record schema check (VAN-593). The schema is schemas/run-record.v3.json.
// No dependency: this checks the JSON Schema keywords that file uses (type,
// const, required, properties, additionalProperties, items, minimum,
// minLength, $ref to #/$defs). `format` and `description` are annotations.
//
// A record is read in one of four ways:
//   legacy  no schema_version, or a whole number below 3: read as before.
//   valid   schema_version 3 and the record matches the schema.
//   invalid schema_version 3 that does not match, or a schema_version that is
//           not a whole number: skipped.
//   newer   schema_version above 3: skipped, this reader does not know it.
// A JSON file without vantio_run_log "1" is not a run record ("other"), as before.

const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const RUN_RECORD_SCHEMA_VERSION = 3;
const RUN_RECORD_SCHEMA = JSON.parse(
  readFileSync(join(__dirname, "..", "schemas", `run-record.v${RUN_RECORD_SCHEMA_VERSION}.json`), "utf8"),
);

function typeOf(value) {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function typeMatches(value, want) {
  const got = typeOf(value);
  return got === want || (want === "number" && got === "integer");
}

function resolveRef(root, ref) {
  const prefix = "#/$defs/";
  if (typeof ref !== "string" || !ref.startsWith(prefix)) throw new Error(`unsupported $ref ${ref}`);
  const target = root.$defs && root.$defs[ref.slice(prefix.length)];
  if (!target) throw new Error(`unknown $ref ${ref}`);
  return target;
}

// Returns the first problem as "<path>: <what>", or null when the value matches.
function check(schema, value, path, root) {
  if (schema === true) return null;
  if (schema === false) return `${path}: not allowed`;
  if (schema.$ref) return check(resolveRef(root, schema.$ref), value, path, root);
  if (Object.prototype.hasOwnProperty.call(schema, "const") && value !== schema.const) {
    return `${path}: must be ${JSON.stringify(schema.const)}`;
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((t) => typeMatches(value, t))) return `${path}: must be ${types.join(" or ")}`;
  }
  if (typeof value === "number" && typeof schema.minimum === "number" && value < schema.minimum) {
    return `${path}: must be at least ${schema.minimum}`;
  }
  if (typeof value === "string" && typeof schema.minLength === "number" && value.length < schema.minLength) {
    return `${path}: must not be empty`;
  }
  if (Array.isArray(value) && schema.items !== undefined) {
    for (let i = 0; i < value.length; i++) {
      const problem = check(schema.items, value[i], `${path}[${i}]`, root);
      if (problem) return problem;
    }
  }
  if (typeOf(value) === "object") {
    for (const key of schema.required || []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) return `${path}.${key}: missing`;
    }
    const props = schema.properties || {};
    for (const [key, child] of Object.entries(value)) {
      const sub = Object.prototype.hasOwnProperty.call(props, key)
        ? props[key]
        : (schema.additionalProperties === undefined ? true : schema.additionalProperties);
      const problem = check(sub, child, `${path}.${key}`, root);
      if (problem) return problem;
    }
  }
  return null;
}

function validateRunRecord(record, schema = RUN_RECORD_SCHEMA) {
  return check(schema, record, "$", schema);
}

function classifyRunRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record) || record.vantio_run_log !== "1") {
    return { kind: "other" };
  }
  if (!Object.prototype.hasOwnProperty.call(record, "schema_version")) return { kind: "legacy", version: 0 };
  const version = record.schema_version;
  if (!Number.isInteger(version) || version < 0) {
    return { kind: "invalid", reason: "schema_version is not a whole number" };
  }
  if (version > RUN_RECORD_SCHEMA_VERSION) {
    return {
      kind: "newer",
      version,
      reason: `schema_version ${version} is newer than this reader (${RUN_RECORD_SCHEMA_VERSION}); update @vantio/cli`,
    };
  }
  if (version < RUN_RECORD_SCHEMA_VERSION) return { kind: "legacy", version };
  const problem = validateRunRecord(record);
  if (problem) return { kind: "invalid", version, reason: `does not match run-record schema v${version}: ${problem}` };
  return { kind: "valid", version };
}

function isReadable(classified) {
  return classified.kind === "legacy" || classified.kind === "valid";
}

// One stderr line for a skipped record. The file name and the reason can
// hold text from the run file, so control characters are replaced (VAN-403).
function termText(value) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, "?");
}

function skippedLine(cmd, path, classified) {
  return `vantio ${cmd}: skipped ${termText(path)}: ${termText(classified.reason)}\n`;
}

module.exports = {
  RUN_RECORD_SCHEMA,
  RUN_RECORD_SCHEMA_VERSION,
  classifyRunRecord,
  isReadable,
  skippedLine,
  validateRunRecord,
};
