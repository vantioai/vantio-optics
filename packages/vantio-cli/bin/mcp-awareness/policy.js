/**
 * Operator pins and the recorded judgement of one frame.
 * Optics observes only (VAN-583): the judgement is written to the record and
 * never withholds or changes a frame. The operator file keeps only its
 * `approved` pins (tool-definition pinning, which feeds rug-pull findings).
 * Allow/deny rules are not read: rule-based control is Phantom Engine (Roadmap).
 * A frame with a finding that could make two readers disagree is WOULD_FLAG.
 */

import {
  argumentShape,
  callParts,
  comparePin,
  contentStrings,
  descriptionPin,
  inspectName,
  instructionsText,
  listTools,
  methodLabel,
  propertyNamesFrom,
  readEnvelope,
  rememberTool,
  samplingTexts,
  schemaPin,
  takePending,
  upsertPending,
} from "./catalog.js";
import { scanText } from "./injection.js";
import { foldKey, parseJson } from "./parse.js";

// Keys of a server entry that used to carry allow/deny rules. They are ignored.
export const RULE_KEYS = ["default", "tools", "class_defaults", "argument_rules", "server_requests"];

function blank() {
  return Object.create(null);
}

export function normalizePolicy(raw) {
  const root = raw && typeof raw === "object" ? raw : {};
  // `mode`, `injection` and `rug_pull` are fixed. A removed "enforce" or
  // "block" value reads as observe and log.
  const servers = blank();
  const source = root.servers && typeof root.servers === "object" ? root.servers : {};
  for (const serverId of Object.keys(source)) {
    servers[serverId] = normalizeServer(source[serverId]);
  }
  return { schema: "vantio.mcp_policy.v1", mode: "observe", injection: "log", rug_pull: "log", servers, rules_ignored: hasRules(root) };
}

/** True when an operator file still carries allow/deny rules (which are ignored). */
export function hasRules(raw) {
  const servers = raw && typeof raw === "object" && raw.servers && typeof raw.servers === "object" ? raw.servers : {};
  return Object.keys(servers).some((id) => {
    const row = servers[id];
    return Boolean(row && typeof row === "object" && RULE_KEYS.some((key) => Object.prototype.hasOwnProperty.call(row, key)));
  });
}

function normalizeServer(raw) {
  const src = raw && typeof raw === "object" ? raw : {};
  const approved = blank();
  // The tools the operator pinned are the names it knows; confusable and
  // exact-name checks compare against them.
  const tools = blank();
  const approvedSrc = src.approved && typeof src.approved === "object" ? src.approved : {};
  for (const name of Object.keys(approvedSrc)) {
    const row = approvedSrc[name] && typeof approvedSrc[name] === "object" ? approvedSrc[name] : {};
    approved[name] = {
      description_sha256: hexOrNull(row.description_sha256),
      schema_sha256: hexOrNull(row.schema_sha256),
    };
    tools[name] = {};
  }
  return {
    tools,
    approved,
    approved_instructions_sha256: hexOrNull(src.approved_instructions_sha256),
  };
}

function hexOrNull(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value) ? value : null;
}

function finding(kind) {
  return { kind };
}

function posture(flag, informational) {
  if (flag) return "WOULD_FLAG";
  if (informational) return "LOG";
  return "ALLOW";
}

/**
 * Decide one parsed envelope. `hmacHex` closes over the process key.
 * The return value has no argument strings, descriptions, or raw string ids.
 */
export function decideEnvelope(input) {
  const listed = Boolean(input.policy && input.policy.servers && input.policy.servers[input.session.serverId]);
  const out = decideFrame(input, listed);
  // VAN-599: a server with no entry in the operator file gets the same scan.
  // The record keeps a marker so readers can tell listed from unlisted.
  if (!listed && out.partial) out.partial.server_unlisted = true;
  return out;
}

// A server with no entry has no pins and no operator names.
const UNLISTED = Object.freeze({ tools: Object.freeze(Object.create(null)), approved: Object.freeze(Object.create(null)), approved_instructions_sha256: null });

function decideFrame({ policy, session, direction, envelope, hmacHex }, listed) {
  const findings = [];
  let next = session;
  const server = listed ? policy.servers[session.serverId] : UNLISTED;

  if (envelope && envelope.reason === "duplicate_key") {
    // Two keys a reader may take either way (method and Method, or a key given
    // twice). Recorded as a deny whatever the policy says.
    findings.push(finding("duplicate_key"));
    return finish(posture(true, false), findings, next, envelope, hmacHex, { reason: "duplicate_key" });
  }
  if (!envelope || envelope.batch || envelope.malformed) {
    findings.push(finding(envelope && envelope.batch ? "batch_rejected" : "malformed_json"));
    return finish("GAP", findings, next, envelope, hmacHex, null);
  }
  if (envelope.dups) findings.push(finding("duplicate_key"));
  if (envelope.truncated) findings.push(finding("truncated_shape"));
  if (envelope.idType === "bad") findings.push(finding("bad_id"));

  const labeled = methodLabel(envelope.method);
  const idHmac = envelope.idType === "string" ? hmacHex(envelope.idString) : undefined;
  const pendingKey = envelope.idType === "number" ? `n:${envelope.idNumber}` : idHmac ? `h:${idHmac}` : undefined;

  if (envelope.kind === "request" && pendingKey && labeled.method) {
    const pending = upsertPending(next, pendingKey, labeled.method);
    next = pending.session;
    if (pending.overflow) findings.push(finding("pending_overflow"));
  }

  let correlated;
  if (envelope.kind === "result" || envelope.kind === "error") {
    const taken = takePending(next, pendingKey);
    next = taken.session;
    correlated = taken.method;
    if (!correlated) findings.push(finding("unmatched_result"));
  }

  if (labeled.method === "notifications/tools/list_changed" && direction === "server_to_client") {
    next = { ...next, stale: true };
    findings.push(finding("stale_catalog"));
  }

  const operatorNames = Object.keys(server.tools);
  const call = labeled.method === "tools/call" ? callParts(envelope.map) : null;
  let nameInfo = null;
  let toolHmac;
  if (call) {
    const rawName = call.nameNode && call.nameNode.t === "string" ? call.nameNode.v : call.nameNode;
    nameInfo = inspectName(rawName, operatorNames);
    for (const kind of nameInfo.findings) findings.push(finding(kind));
    if (typeof rawName === "string") toolHmac = hmacHex(rawName);
    if (nameInfo.operatorExact !== true && typeof rawName === "string") {
      const row = lookupTool(next, rawName, false, toolHmac);
      if (next.sawList && !next.incomplete && !row) findings.push(finding("unadvertised_tool"));
      else if (!row) findings.push(finding("catalog_unknown"));
    }
  }

  if (correlated === "tools/list" && envelope.kind === "result") {
    next = applyList(next, envelope, server, operatorNames, hmacHex, findings);
  } else if (envelope.kind === "result" && listTools(envelope.map) && correlated !== "tools/list") {
    findings.push(finding("unmatched_result"));
  }

  if (correlated === "initialize" && envelope.kind === "result") {
    const text = instructionsText(envelope.map);
    if (typeof text === "string") {
      for (const kind of scanText(text, parseJson)) findings.push(finding(kind));
      const pin = comparePin(descriptionPin(text), server.approved_instructions_sha256);
      if (pin === "mismatch" || pin === "unbounded") findings.push(finding(pin === "unbounded" ? "hash_unbounded" : "server_instructions_changed"));
    }
  }

  if (direction === "server_to_client" && (envelope.kind === "result" || labeled.method === "sampling/createMessage")) {
    const texts =
      labeled.method === "sampling/createMessage" || correlated === "sampling/createMessage"
        ? samplingTexts(envelope.map)
        : contentStrings(envelope.map);
    if (labeled.method === "sampling/createMessage" && direction === "server_to_client") {
      findings.push(finding("server_sampling_request"));
    }
    if (correlated !== "prompts/get") {
      for (const text of texts) {
        for (const kind of scanText(text, parseJson)) findings.push(finding(kind));
      }
    }
  }

  // MCP: every method outside notifications/ is a request, and a request has
  // a string or integer id. Without one the frame would pass as a notification
  // while a server may still run it. A frame with a method and a result or an
  // error is two messages in one. Both are recorded as a deny.
  const needsId = typeof envelope.method === "string" && !envelope.method.startsWith("notifications/");
  const noId = needsId && envelope.idType !== "number" && envelope.idType !== "string";
  if (envelope.mixed || noId) {
    const reason = envelope.mixed ? "mixed_frame" : "missing_id";
    findings.push(finding(reason));
    return finish(posture(true, false), findings, next, envelope, hmacHex, { labeled, idHmac, nameInfo, toolHmac, reason });
  }

  const security = securityDeny(findings, envelope.kind);
  if (security.blocked) {
    return finish(posture(true, false), findings, next, envelope, hmacHex, {
      labeled,
      idHmac,
      nameInfo,
      toolHmac,
      call,
      server,
      reason: security.reason,
    });
  }

  if (labeled.method === "tools/list" && envelope.kind === "request") {
    return finish(findings.length ? "LOG" : "ALLOW", findings, next, envelope, hmacHex, {
      labeled,
      idHmac,
      reason: findings.length ? findings[0].kind : "allow",
    });
  }

  if (labeled.method === "tools/call" && envelope.kind === "request") {
    return decideCall(server, next, envelope, hmacHex, findings, nameInfo, toolHmac, call, labeled, idHmac);
  }

  if (findings.some((f) => f.kind === "unmatched_result")) {
    return finish(findings.length > 1 ? "LOG" : "ALLOW", findings, next, envelope, hmacHex, {
      labeled,
      idHmac,
      reason: "unmatched_result",
    });
  }

  if (findings.length) {
    const deny = findings.some((f) => f.kind === "duplicate_key" || f.kind === "truncated_shape" || f.kind === "hash_unbounded");
    return finish(posture(deny, !deny), findings, next, envelope, hmacHex, {
      labeled,
      idHmac,
      nameInfo,
      toolHmac,
      reason: findings[0].kind,
    });
  }
  return finish("ALLOW", findings, next, envelope, hmacHex, { labeled, idHmac, reason: "allow" });
}

function decideCall(server, session, envelope, hmacHex, findings, nameInfo, toolHmac, call, labeled, idHmac) {
  const toolName = nameInfo && nameInfo.operatorExact ? call.nameNode.v : undefined;
  if (session.stale) findings.push(finding("stale_catalog"));
  const row = toolName ? session.tools[toolName] : undefined;
  if (row && (row.descriptionPin === "mismatch" || row.schemaPin === "mismatch")) {
    findings.push(finding(row.descriptionPin === "mismatch" ? "rug_pull_description" : "rug_pull_schema"));
  }
  if (row && (row.descriptionPin === "unbounded" || row.schemaPin === "unbounded")) {
    findings.push(finding("hash_unbounded"));
  }

  // Argument names are kept only when the tool's schema matched its pin.
  const allow = new Set();
  if (row && row.schemaPin === "match") for (const name of row.propertyNames) allow.add(name);
  // Two argument keys that fold to one name (`path` and `Path`) are ambiguous.
  if (ambiguousArguments(call.args)) findings.push(finding("duplicate_key"));
  const shape = argumentShape(call.args || { t: "null" }, allow, hmacHex);

  const spoof = findings.some((f) =>
    ["hidden_chars_in_name", "nfkc_mismatch", "mixed_script_name", "confusable_name", "tool_name_type", "duplicate_key", "duplicate_tool_name"].includes(f.kind),
  );
  let flag = false;
  let reason = findings[0] ? findings[0].kind : "allow";
  if (findings.some((f) => f.kind === "truncated_shape" || f.kind === "hash_unbounded")) {
    flag = true;
    reason = "truncated_shape";
  } else if (spoof || findings.some((f) => f.kind === "unadvertised_tool")) {
    flag = true;
    reason = findings.some((f) => f.kind === "duplicate_key") && !(nameInfo && nameInfo.findings[0])
      ? "duplicate_key"
      : nameInfo && nameInfo.findings[0] ? nameInfo.findings[0] : "unadvertised_tool";
  }
  if (findings.some((f) => f.kind === "pending_overflow")) {
    flag = true;
    reason = "pending_overflow";
  }

  return finish(posture(flag, findings.length > 0 && !flag), findings, session, envelope, hmacHex, {
    labeled,
    idHmac,
    nameInfo,
    toolHmac,
    shape,
    reason,
    tool_name: toolName,
  });
}

// The top-level keys of `arguments`, folded as a reader that ignores letter
// case folds them. Nested objects are not folded.
function ambiguousArguments(args) {
  if (!args || args.t !== "object") return false;
  const seen = new Set();
  for (const name of args.order) {
    const key = foldKey(name);
    if (seen.has(key)) return true;
    seen.add(key);
  }
  return false;
}

const SPOOF_KINDS = [
  "duplicate_key",
  "duplicate_tool_name",
  "hidden_chars_in_name",
  "nfkc_mismatch",
  "mixed_script_name",
  "confusable_name",
  "tool_name_type",
];
// Injection and rug-pull findings are log-only: they are recorded and never
// change the recorded allow/deny judgement.
function securityDeny(findings, kind) {
  const kinds = new Set(findings.map((f) => f.kind));
  const spoof = SPOOF_KINDS.find((item) => kinds.has(item));
  if (spoof) return { blocked: true, reason: spoof };
  if (kinds.has("pending_overflow") && kind === "request") return { blocked: true, reason: "pending_overflow" };
  return { blocked: false, reason: "" };
}

function applyList(session, envelope, server, operatorNames, hmacHex, findings) {
  const page = listTools(envelope.map);
  const next = {
    ...session,
    tools: copyTools(session.tools),
    draft: copyTools(session.draft),
    pending: copyPending(session.pending),
  };
  if (!page) {
    findings.push(finding("malformed_json"));
    return next;
  }
  let bucket;
  if (page.nextCursor) {
    if (!next.draftOpen) next.draft = Object.create(null);
    bucket = next.draft;
    next.draftOpen = true;
  } else if (next.draftOpen) {
    bucket = next.draft;
  } else {
    bucket = Object.create(null);
  }
  const skeletons = [];
  for (const tool of page.tools) {
    const name = tool.map.name && tool.map.name.t === "string" ? tool.map.name.v : undefined;
    const info = inspectName(name, operatorNames);
    for (const kind of info.findings) findings.push(finding(kind));
    const desc = tool.map.description && tool.map.description.t === "string" ? tool.map.description.v : "";
    for (const kind of scanText(desc, parseJson)) findings.push(finding(kind));
    const dPin = comparePin(
      descriptionPin(desc),
      info.operatorExact ? server.approved[name] && server.approved[name].description_sha256 : null,
    );
    const schema = schemaPin(tool, envelope.truncated);
    const sPin = comparePin(schema, info.operatorExact ? server.approved[name] && server.approved[name].schema_sha256 : null);
    if (dPin === "mismatch") findings.push(finding("rug_pull_description"));
    if (sPin === "mismatch") findings.push(finding("rug_pull_schema"));
    if (dPin === "unbounded" || sPin === "unbounded") findings.push(finding("hash_unbounded"));
    const sk = info.skeleton;
    if (sk && skeletons.includes(sk)) findings.push(finding("duplicate_tool_name"));
    if (sk) skeletons.push(sk);
    const hmacName = typeof name === "string" ? hmacHex(name) : hmacHex("");
    if (page.truncated) findings.push(finding("truncated_shape"));
    const previous = info.operatorExact ? next.tools[name] : undefined;
    const schemaMatched = sPin === "match";
    const names = schemaMatched ? propertyNamesFrom(tool, true) : previous && previous.schemaPin === "match" ? previous.propertyNames : [];
    const stored = rememberTool(
      bucket,
      {
        operatorName: info.operatorExact ? name : null,
        descriptionPin: dPin,
        schemaPin: sPin,
        propertyNames: names,
      },
      hmacName,
    );
    if (!stored) findings.push(finding("truncated_shape"));
  }
  next.sawList = true;
  next.stale = false;
  next.restarted = false;
  if (page.nextCursor) {
    next.incomplete = true;
    findings.push(finding("catalog_incomplete"));
  } else {
    next.tools = copyTools(bucket);
    next.draft = Object.create(null);
    next.draftOpen = false;
    next.incomplete = page.truncated === true;
  }
  return next;
}

function copyTools(tools) {
  const out = Object.create(null);
  for (const key of Object.keys(tools || {})) {
    const row = tools[key];
    out[key] = { ...row, propertyNames: row.propertyNames.slice() };
  }
  return out;
}

function copyPending(pending) {
  const out = Object.create(null);
  for (const key of Object.keys(pending || {})) out[key] = pending[key];
  return out;
}

function lookupTool(session, rawName, operatorExact, toolHmac) {
  if (operatorExact) return session.tools[rawName];
  return session.tools[`h:${toolHmac}`];
}

function finish(action, findings, session, envelope, hmacHex, extra) {
  const info = extra || {};
  const labeled = info.labeled || { method_class: "other" };
  const recordBase = {
    schema: "vantio.mcp_observation.v1",
    direction_action: action,
    findings: dedupe(findings),
    decision: { action, reason: info.reason || (findings[0] && findings[0].kind) || "allow" },
    method_class: labeled.method_class,
    id_type: envelope && envelope.idType ? envelope.idType : "absent",
    retention: { payload: false, values: false },
  };
  if (labeled.method_class === "known") recordBase.method = labeled.method;
  else if (envelope && typeof envelope.method === "string") recordBase.method_hmac = hmacHex(envelope.method);
  if (envelope && envelope.idType === "number") recordBase.id_number = envelope.idNumber;
  if (info.idHmac) recordBase.id_hmac = info.idHmac;
  if (typeof info.tool_name === "string") recordBase.tool_name = info.tool_name;
  if (info.toolHmac && !(info.nameInfo && info.nameInfo.operatorExact)) recordBase.tool_hmac = info.toolHmac;
  if (info.shape) recordBase.argument_shape = info.shape;
  const cleanSession = stripSession(session);
  return { action, reason: recordBase.decision.reason, findings: recordBase.findings, session: cleanSession, partial: recordBase };
}

function dedupe(findings) {
  const seen = new Set();
  const out = [];
  for (const row of findings) {
    if (seen.has(row.kind)) continue;
    seen.add(row.kind);
    out.push({ kind: row.kind });
  }
  return out;
}

function stripSession(session) {
  if (!session) return session;
  const tools = Object.create(null);
  for (const key of Object.keys(session.tools || {})) {
    const row = session.tools[key];
    tools[key] = {
      operatorName: row.operatorName,
      descriptionPin: row.descriptionPin,
      schemaPin: row.schemaPin,
      propertyNames: row.propertyNames.slice(),
    };
  }
  const draft = Object.create(null);
  for (const key of Object.keys(session.draft || {})) {
    const row = session.draft[key];
    draft[key] = {
      operatorName: row.operatorName,
      descriptionPin: row.descriptionPin,
      schemaPin: row.schemaPin,
      propertyNames: row.propertyNames.slice(),
    };
  }
  const pending = Object.create(null);
  for (const key of Object.keys(session.pending || {})) pending[key] = session.pending[key];
  return {
    serverId: session.serverId,
    stale: session.stale === true,
    incomplete: session.incomplete === true,
    sawList: session.sawList === true,
    restarted: session.restarted === true,
    tools,
    draftOpen: session.draftOpen === true,
    draft,
    pending,
    pendingCount: session.pendingCount || 0,
  };
}

export function gapDecision(reason) {
  return {
    action: "GAP",
    reason,
    findings: [{ kind: reason }],
    session: null,
    partial: {
      schema: "vantio.mcp_observation.v1",
      decision: { action: "GAP", reason },
      findings: [{ kind: reason }],
      retention: { payload: false, values: false },
    },
  };
}
