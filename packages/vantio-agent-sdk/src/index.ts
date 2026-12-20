import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";

export interface VantioContext {
  readonly traceId: string;
}

/**
 * Options for `withVantio()` / `shield()`.
 * Controls only trace ID generation — cloud ingest options (ingestUrl, identity)
 * belong on `reportAnomaly()` where they are actually used.
 */
export interface WithVantioOptions {
  traceId?: string | undefined;
}

export interface VantioEventPayload {
  bytes_severed?: number;
  pid?: number;
  timestamp_ns?: number;
  target_host?: string;
  action_taken?: VantioActionTaken;
}

/**
 * The `action_taken` value of an anomaly report, as the /api/v1/ingest
 * contract names it. Optics observes only: the CLI interceptor and this SDK
 * record OBSERVED, and they never stop, change or hold back a call.
 *
 * The other values are names the ingest contract keeps for Phantom Engine,
 * which is in development (Roadmap). Optics does not produce them. They stay
 * in this type so code written against it still compiles.
 */
export type VantioActionTaken =
  | "OBSERVED"
  | "ALLOWED"
  | "REDACTED"
  | "BLOCKED_HOST"
  | "BLOCKED_SIZE"
  | "BLOCKED_SPEND"
  | "ENFORCEMENT_GAP"
  | "DRY_RUN_BLOCKED_HOST"
  | "DRY_RUN_BLOCKED_SIZE"
  | "DRY_RUN_BLOCKED_SPEND";

/**
 * The shape of a policy for Phantom Engine, which is in development (Roadmap).
 * Optics does not load or apply a policy: fetchPolicy() returns
 * DEFAULT_POLICY, and no field changes what Optics records or sends. The
 * fields stay so code written against this type still compiles.
 */
export interface VantioPolicy {
  /** Reserved for Phantom Engine (Roadmap). Optics does not read it; fetchPolicy() returns false. */
  enforce: boolean;
  /** Reserved (Roadmap). Optics does not scan or rewrite request bodies; fetchPolicy() returns false. */
  redact_pii: boolean;
  /** Reserved (Roadmap). PII category names, e.g. "ssn", "email", "credit_card", "phone". Optics does not use them. */
  pii_types: string[];
  /** Reserved (Roadmap). LLM host names. Optics does not use this list. */
  allowed_hosts: string[];
  /** Reserved (Roadmap). LLM host names. Optics does not use this list and every call still goes out. */
  blocked_hosts: string[];
  /** Reserved (Roadmap). A request size in bytes; 0 means none. Optics does not use it. */
  max_request_bytes: number;
  /** Reserved (Roadmap). A USD amount; 0 means none. Optics does not use it. */
  spend_cap_usd: number;
  /** Reserved (Roadmap). Optics does not use it. */
  dry_run: boolean;
}

/**
 * The policy fetchPolicy() returns. Every control is off: Optics observes
 * only, and the agent's calls go out unchanged.
 */
export const DEFAULT_POLICY: VantioPolicy = {
  enforce: false,
  // Accepted for compatibility only. Optics never acts on redact_pii: it stores
  // no prompts or completions and does not redact request text.
  redact_pii: false,
  pii_types: ["ssn", "email", "credit_card", "phone"],
  allowed_hosts: [],
  blocked_hosts: [],
  max_request_bytes: 0,
  spend_cap_usd: 0,
  dry_run: false,
};

/** Coerce to boolean, falling back to a default for non-boolean input. */
function asBool(value: unknown, dflt: boolean): boolean {
  return typeof value === "boolean" ? value : dflt;
}

/** Coerce to an array of strings, dropping non-string entries. */
function asStringArray(value: unknown, dflt: string[]): string[] {
  if (!Array.isArray(value)) return [...dflt];
  return value.filter((v): v is string => typeof v === "string");
}

/** Coerce to a finite number ≥ 0, falling back to a default otherwise. */
function asNonNegativeNumber(value: unknown, dflt: number): number {
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : dflt;
}

/**
 * Validate and normalize an untrusted policy object into a well-typed
 * VantioPolicy. Null fields and wrong types are replaced with the defaults,
 * so code that reads the fields (`.includes`, `for..of`, numeric
 * comparisons) does not throw on bad input. Optics does not apply the result.
 */
export function normalizePolicy(raw: unknown): VantioPolicy {
  const p = (raw && typeof raw === "object" ? raw : {}) as Partial<VantioPolicy>;
  return {
    enforce: asBool(p.enforce, DEFAULT_POLICY.enforce),
    redact_pii: asBool(p.redact_pii, DEFAULT_POLICY.redact_pii),
    pii_types: asStringArray(p.pii_types, DEFAULT_POLICY.pii_types),
    allowed_hosts: asStringArray(p.allowed_hosts, DEFAULT_POLICY.allowed_hosts),
    blocked_hosts: asStringArray(p.blocked_hosts, DEFAULT_POLICY.blocked_hosts),
    max_request_bytes: asNonNegativeNumber(p.max_request_bytes, DEFAULT_POLICY.max_request_bytes),
    spend_cap_usd: asNonNegativeNumber(p.spend_cap_usd, DEFAULT_POLICY.spend_cap_usd),
    dry_run: asBool(p.dry_run, DEFAULT_POLICY.dry_run),
  };
}

const _storage = new AsyncLocalStorage<VantioContext>();

/**
 * Wraps an async agent callback in a Vantio execution context.
 * Generates (or accepts) a VANTIO_TRACE_ID and propagates it through
 * the full async call-tree via AsyncLocalStorage.
 *
 * shield() is the canonical alias — use either name.
 */
export async function withVantio<T>(
  callback: () => Promise<T>,
  options: WithVantioOptions = {},
): Promise<T> {
  const traceId = options.traceId ?? randomUUID();
  const ctx: VantioContext = { traceId };
  return _storage.run(ctx, callback);
}

/** Canonical alias for withVantio — use whichever you prefer. */
export const shield = withVantio;

/**
 * Returns the VANTIO_TRACE_ID for the current async execution context,
 * or undefined when called outside a withVantio frame.
 */
export function getCurrentTraceId(): string | undefined {
  return _storage.getStore()?.traceId;
}

/**
 * Returns the full VantioContext for the current async execution context.
 */
export function getCurrentContext(): VantioContext | undefined {
  return _storage.getStore();
}

/**
 * Returns the reason an ingest URL is refused, or null when it may carry the key.
 * The rule matches `vantio export`: http or https only, no credentials in the
 * URL, and plain http only to this machine.
 */
function ingestUrlProblem(raw: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return "ingest URL is not valid";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "ingest URL must be http or https";
  if (parsed.username || parsed.password) return "ingest URL must not contain credentials";
  if (parsed.protocol === "http:") {
    const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    const loopback = host === "localhost" || host === "127.0.0.1" || host === "::1";
    if (!loopback) return "ingest URL refuses plaintext to a remote host";
  }
  return null;
}

/**
 * Sends an anomaly event to the Vantio ingest endpoint.
 * Call this from within a withVantio() frame after detecting a severance.
 *
 * @example
 * ```ts
 * await withVantio(async () => {
 *   // after ssl_write uprobe fires and logs to your ring buffer:
 *   await reportAnomaly({
 *     bytes_severed: 14382,
 *     pid: process.pid,
 *     target_host: "api.openai.com",
 *     action_taken: "SEVERED",
 *   }, {
 *     ingestUrl: process.env.VANTIO_INGEST_URL,  // https://vantio.ai
 *     identity: process.env.VANTIO_IDENTITY,
 *     auditMode: process.env.VANTIO_AUDIT_MODE === "1",
 *   });
 * });
 * ```
 */
export async function reportAnomaly(
  event: VantioEventPayload,
  opts: {
    ingestUrl?: string | undefined;
    identity?: string | undefined;
    auditMode?: boolean | undefined;
  } = {},
): Promise<void> {
  const traceId = getCurrentTraceId();
  if (!traceId) {
    console.warn("[vantio] reportAnomaly() called outside a withVantio() frame — skipping");
    return;
  }

  const ingestUrl =
    opts.ingestUrl ??
    process.env["VANTIO_INGEST_URL"];

  if (!ingestUrl) return; // local-only mode — no cloud ingest configured

  // VANTIO_API_KEY is the canonical env var; VANTIO_IDENTITY kept for back-compat.
  const identity =
    opts.identity ??
    process.env["VANTIO_API_KEY"] ??
    process.env["VANTIO_IDENTITY"] ??
    "unknown";

  // Bypass the env gate when the caller explicitly supplied an ingestUrl —
  // the explicit opt-in is sufficient. Only fall back to the env gate when
  // ingestUrl comes from the environment (Tier 1 local mode guard).
  const callerSuppliedUrl = !!opts.ingestUrl;
  const cloudIngest =
    callerSuppliedUrl ||
    process.env["VANTIO_CLOUD_INGEST"] === "true" ||
    process.env["VANTIO_CLOUD_INGEST"] === "1";

  if (!cloudIngest) return; // Tier 1 local mode — cloud ingest not activated

  // The identity header can hold VANTIO_API_KEY. It never goes over plain
  // http to another machine.
  const problem = ingestUrlProblem(ingestUrl);
  if (problem) {
    console.warn(`[vantio] reportAnomaly() skipped: ${problem}`);
    return;
  }

  try {
    const res = await fetch(`${ingestUrl}/api/v1/ingest`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-vantio-identity": identity,
      },
      body: JSON.stringify({
        traceId,
        auditMode: opts.auditMode ?? false,
        eventPayload: event,
      }),
      // Bound the request so a stalled ingest endpoint never hangs the agent.
      signal: AbortSignal.timeout(5000),
      // The identity header carries the key. fetch would send it on to a
      // redirect target, which can be another host or plain http.
      redirect: "error",
    });
    if (!res.ok) {
      // Non-fatal but visible — silent 4xx/5xx made debugging impossible.
      console.warn(`[vantio] ingest request returned HTTP ${res.status} (non-fatal)`);
    }
  } catch (err) {
    // Non-fatal — never crash the agent over telemetry failures.
    console.warn("[vantio] ingest request failed (non-fatal):", err);
  }
}

export interface FetchPolicyOptions {
  /** Base URL of the Vantio control plane. Defaults to VANTIO_INGEST_URL or https://vantio.ai. */
  ingestUrl?: string | undefined;
  /** Abort the request early. Overrides timeoutMs when provided. */
  signal?: AbortSignal | undefined;
  /** Request timeout in milliseconds (default 5000). */
  timeoutMs?: number | undefined;
}

/**
 * Optics does not fetch a policy and does not send VANTIO_API_KEY.
 *
 * This function warns and returns a permissive copy of DEFAULT_POLICY with
 * enforce and redact_pii false. Phantom Engine is in development (Roadmap).
 * The returned object is a fresh copy and safe to mutate.
 */
export async function fetchPolicy(
  apiKey: string,
  opts: FetchPolicyOptions = {},
): Promise<VantioPolicy> {
  void apiKey;
  void opts;
  console.warn(
    "[vantio] fetchPolicy does not load a policy and does not send VANTIO_API_KEY. Phantom Engine is in development (Roadmap). Optics stays observational.",
  );
  return {
    ...DEFAULT_POLICY,
    pii_types: [...DEFAULT_POLICY.pii_types],
    allowed_hosts: [...DEFAULT_POLICY.allowed_hosts],
    blocked_hosts: [...DEFAULT_POLICY.blocked_hosts],
    enforce: false,
    redact_pii: false,
  };
}

export interface RedactionResult {
  /** The input text, unchanged: Optics does not rewrite request text. */
  text: string;
  /** Always empty in Optics. Rewriting is Phantom Engine, in development (Roadmap). */
  redactions: string[];
}

/**
 * Optics does not rewrite request text.
 *
 * This function warns and returns the original text with an empty redaction
 * list. Phantom Engine is in development (Roadmap).
 */
export function redactPII(
  text: string,
  piiTypes: string[] = ["ssn", "email", "credit_card", "phone"],
): RedactionResult {
  // Intentionally a no-op. Optics stores no prompts or completions, so there
  // is nothing for it to scrub. The function and its piiTypes argument stay so
  // existing callers keep working. It does not remove PII from text.
  void piiTypes;
  console.warn(
    "[vantio] redactPII does not rewrite request text. Phantom Engine is in development (Roadmap).",
  );
  return { text, redactions: [] };
}

