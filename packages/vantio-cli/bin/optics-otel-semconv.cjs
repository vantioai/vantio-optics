"use strict";

// OpenTelemetry attribute mapping for `vantio export` OTLP spans (VAN-594).
// Metadata only: host, port, method, masked path, status, provider, and an
// operation or model read from the URL path. No body or header value is read.
//
// HTTP, server, and url attributes follow semantic conventions 1.45.0. The
// GenAI and MCP conventions live in open-telemetry/semantic-conventions-genai.
// Both are Development status upstream and may still change.

const SEMCONV_VERSION = "1.45.0";
const SCHEMA_URL = `https://opentelemetry.io/schemas/${SEMCONV_VERSION}`;

// Optics provider label -> gen_ai.provider.name well-known value. A label not
// listed here is sent as it is. `unknown`, `other`, and `local` are not sent.
const PROVIDER_NAMES = Object.freeze({
  openai: "openai",
  anthropic: "anthropic",
  google: "gcp.gemini",
  vertex: "gcp.vertex_ai",
  bedrock: "aws.bedrock",
  azure_openai: "azure.ai.openai",
  cohere: "cohere",
  mistral: "mistral",
  groq: "groq",
  perplexity: "perplexity",
  deepseek: "deepseek",
  xai: "x_ai",
  ollama: "ollama",
});
const NOT_A_PROVIDER = new Set(["unknown", "other", "local"]);

const HTTP_METHODS = new Set(["GET", "HEAD", "POST", "PUT", "DELETE", "CONNECT", "OPTIONS", "TRACE", "PATCH"]);

function providerName(provider) {
  if (typeof provider !== "string" || !provider || NOT_A_PROVIDER.has(provider)) return null;
  return PROVIDER_NAMES[provider] || provider;
}

function operationName(path) {
  const p = String(path || "").toLowerCase();
  if (!p) return null;
  if (/:(stream)?generatecontent$/.test(p)) return "generate_content";
  if (/:(batch)?embedcontents?$/.test(p) || /\/embeddings?$/.test(p) || /\/api\/embed$/.test(p)) return "embeddings";
  if (/\/chat\/completions$/.test(p) || /\/v\d+\/messages$/.test(p) || /\/converse(-stream)?$/.test(p)
    || /\/api\/chat$/.test(p) || /\/v\d+\/chat$/.test(p)) return "chat";
  if (/\/completions$/.test(p) || /\/v\d+\/complete$/.test(p) || /\/api\/generate$/.test(p)) return "text_completion";
  return null;
}

function idLike(segment) {
  if (!segment) return false;
  if (segment.length > 64) return true;
  if (/^\d+$/.test(segment)) return true;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(segment)) return true;
  if (/^[0-9a-f]{16,}$/i.test(segment)) return true;
  if (/^arn(:|%3a)/i.test(segment) || segment.includes("@") || /%40/i.test(segment)) return true;
  // A run of 16 or more letters and digits that has both, as in generated ids.
  for (const run of segment.match(/[A-Za-z0-9]{16,}/g) || []) {
    if (/\d/.test(run) && /[A-Za-z]/.test(run)) return true;
  }
  return false;
}

// Replaces id-like path segments, and the segment after `projects`, with {id}.
function maskUrlPath(path) {
  if (typeof path !== "string" || !path) return null;
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i += 1) {
    const segment = parts[i];
    if (!segment) continue;
    const head = segment.split(":")[0];
    const afterProjects = i > 0 && parts[i - 1].toLowerCase() === "projects";
    if (afterProjects || idLike(head)) parts[i] = segment.includes(":") ? `{id}:${segment.split(":").slice(1).join(":")}` : "{id}";
  }
  return parts.join("/");
}

// A model name that the URL path itself carries (Gemini, Vertex AI, Bedrock).
function requestModel(path) {
  if (typeof path !== "string" || !path) return null;
  let match = /\/models\/([^/:]+):[A-Za-z]+$/.exec(path);
  if (!match) match = /\/model\/([^/]+)\/(converse|converse-stream|invoke|invoke-with-response-stream)$/.exec(path);
  if (!match) return null;
  let model;
  try {
    model = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  if (!/^[A-Za-z0-9._:-]{1,128}$/.test(model) || /^arn:/i.test(model) || idLike(model.split(":")[0])) return null;
  return model;
}

function defaultPort(scheme) {
  const s = String(scheme || "").toLowerCase();
  if (s === "https" || s === "wss") return 443;
  if (s === "http" || s === "ws") return 80;
  return null;
}

function httpMethodPairs(method) {
  if (typeof method !== "string" || !method) return [];
  const upper = method.toUpperCase();
  if (HTTP_METHODS.has(upper)) return [["http.request.method", upper]];
  return [["http.request.method", "_OTHER"], ["http.request.method_original", method]];
}

function scopeAttributes() {
  return [
    ["vantio.semconv.version", SEMCONV_VERSION],
    ["vantio.semconv.gen_ai.status", "development"],
    ["vantio.semconv.mcp.status", "development"],
  ];
}

module.exports = {
  SCHEMA_URL,
  SEMCONV_VERSION,
  defaultPort,
  httpMethodPairs,
  maskUrlPath,
  operationName,
  providerName,
  requestModel,
  scopeAttributes,
};
