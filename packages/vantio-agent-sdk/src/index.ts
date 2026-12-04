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
  traceId?: string;
}

export interface VantioEventPayload {
  /**
   * Byte count field kept in the event shape so existing code compiles.
   * Optics does not sever or cut connections and does not set this field.
   * Roadmap: reserved for a policy layer that is not part of Optics.
   */
  bytes_severed?: number;
  pid?: number;
  timestamp_ns?: number;
  target_host?: string;
  action_taken?: VantioActionTaken;
}

/**
 * Values for the `action_taken` field in the /api/v1/ingest event shape.
 *
 * Optics observes calls. It does not block, redact or enforce anything, so
 * the Optics SDK and CLI do not produce the REDACTED, BLOCKED_*, DRY_RUN_* or
 * ENFORCEMENT_GAP values today. Those names are kept in the type so code that
 * already references them keeps compiling.
 *
 * Roadmap: the REDACTED, BLOCKED_*, DRY_RUN_* and ENFORCEMENT_GAP values are
 * reserved for a policy layer that is not part of Optics.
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
 * A policy shape. Optics does not fetch this policy and does not apply it:
 * `fetchPolicy()` returns a copy of `DEFAULT_POLICY`, and the CLI interceptor
 * does not read these fields. The type is kept so existing code compiles.
 *
 * Roadmap: a policy layer outside Optics may read this shape.
 */
export interface VantioPolicy {
  /** Policy flag. Optics does not act on it; it blocks and redacts nothing. */
  enforce: boolean;
  /** Policy flag. Optics does not act on it and does not redact request text. */
  redact_pii: boolean;
  /** PII category names (e.g. "ssn", "email", "credit_card", "phone"). Optics does not act on them. */
  pii_types: string[];
  /** List of LLM hostnames. Optics does not act on it. */
  allowed_hosts: string[];
  /** List of LLM hostnames. Optics does not act on it and blocks no host. */
  blocked_hosts: string[];
  /** Request size in bytes; 0 means none set. Optics does not act on it. */
  max_request_bytes: number;
  /** USD amount for the run; 0 means none set. Optics does not act on it. */
  spend_cap_usd: number;
  /** Policy flag. Optics does not act on it and emits no DRY_RUN_* events. */
  dry_run: boolean;
}

/**
 * The policy object `fetchPolicy()` returns a copy of. Every flag is off and
 * every list is empty. Optics does not load any other policy and does not
 * apply this one.
 */
export const DEFAULT_POLICY: VantioPolicy = {
  enforce: false,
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
 * Validate and normalize an untrusted object into a well-typed VantioPolicy.
 * Null fields and wrong types are replaced with the DEFAULT_POLICY values, so
 * code that reads the result (`.includes`, `for..of`, numeric comparisons)
 * does not throw on bad input. Optics does not apply the result.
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
 * Sends an event about an observed call to the Vantio ingest endpoint.
 * Call this from within a withVantio() frame. Optics observes calls; it does
 * not block or cut them, so report what was observed.
 *
 * @example
 * ```ts
 * await withVantio(async () => {
 *   await reportAnomaly({
 *     pid: process.pid,
 *     target_host: "api.openai.com",
 *     action_taken: "OBSERVED",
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
    ingestUrl?: string;
    identity?: string;
    auditMode?: boolean;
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
  ingestUrl?: string;
  /** Abort the request early. Overrides timeoutMs when provided. */
  signal?: AbortSignal;
  /** Request timeout in milliseconds (default 5000). */
  timeoutMs?: number;
}

/**
 * Optics does not fetch a policy and does not send VANTIO_API_KEY.
 *
 * This function warns and returns a copy of DEFAULT_POLICY with enforce and
 * redact_pii false. Optics does not apply it. The returned object is a fresh
 * copy and safe to mutate.
 */
export async function fetchPolicy(
  apiKey: string,
  opts: FetchPolicyOptions = {},
): Promise<VantioPolicy> {
  void apiKey;
  void opts;
  console.warn(
    "[vantio] fetchPolicy does not load a policy and does not send VANTIO_API_KEY. Optics observes only and does not enforce. Phantom Engine enforcement is Roadmap.",
  );
  return { ...DEFAULT_POLICY, enforce: false, redact_pii: false };
}

export interface RedactionResult {
  /** The input text, unchanged. */
  text: string;
  /** Always empty. */
  redactions: string[];
}

/**
 * Returns the input unchanged. This function does not remove PII.
 *
 * Optics stores no prompts or completions, so there is nothing for it to
 * scrub. It warns, then returns the original text with an empty `redactions`
 * list. `piiTypes` is accepted and ignored so existing code keeps working.
 */
export function redactPII(
  text: string,
  piiTypes: string[] = ["ssn", "email", "credit_card", "phone"],
): RedactionResult {
  void piiTypes;
  console.warn(
    "[vantio] redactPII does not rewrite request text. Optics observes only and does not enforce. Phantom Engine enforcement is Roadmap.",
  );
  return { text, redactions: [] };
}

