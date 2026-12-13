# @vantio/agent-sdk

**Vantio** is the infrastructure control layer for autonomous AI. This package is **Vantio Optics** Observe for Node: a trace ID around your agent. It does not wrap `fetch` by itself — Node wrap lives in [`@vantio/cli`](https://www.npmjs.com/package/@vantio/cli) (`vantio run`).

Optics observes only: it does not block, redact, or change a call. Phantom Engine is in development (Roadmap).

```bash
npm install @vantio/agent-sdk@0.2.4
```

## Quick start

```ts
import { shield } from "@vantio/agent-sdk";

await shield(async () => {
  await runMyLLMAgent();
});
```

Wrap your agent in `shield()`. Vantio generates a trace ID and propagates it through async hops — without reading your prompts. Node LLM wrap (fetch, undici, http/https, …) is `vantio run` from `@vantio/cli`, not this package.

---

## API

### `shield(callback, options?)` — trace context

```ts
import { shield } from "@vantio/agent-sdk";

const result = await shield(async () => {
  return await runMyAgent();
});

// With options:
await shield(async () => { ... }, {
  traceId: "custom-uuid",   // optional — generated if omitted
});
```

`withVantio()` is an alias for `shield()` — use either.

---

### `reportAnomaly(event, opts?)` — send metadata to Phantom Engine ingest

Scope: this API is part of Vantio Phantom Engine / Enterprise and requires a separately provisioned control-plane key. It is not part of free Vantio Optics, which runs local-first with no account and no API key.

```ts
import { shield, reportAnomaly } from "@vantio/agent-sdk";

await shield(async () => {
  await runMyAgent();

  await reportAnomaly({
    target_host:   "api.openai.com",
    bytes_severed: 14382,
    action_taken:  "OBSERVED",
    pid:           process.pid,
  });
});
```

Requires `VANTIO_CLOUD_INGEST=true` and `VANTIO_API_KEY` to be set. Non-fatal — telemetry failures never crash your agent.

---

## `fetchPolicy()` and `redactPII()`: placeholders, no policy and no redaction

These two functions are exported so existing imports keep working. In this package they do nothing to your traffic:

- `fetchPolicy(apiKey, opts?)` makes no network call and does not send `apiKey`. It prints one warning and returns a fresh copy of `DEFAULT_POLICY`, with `enforce` and `redact_pii` set to `false`.
- `redactPII(text, piiTypes?)` does not change the text. It prints one warning and returns `{ text, redactions: [] }`, with `text` unchanged.

```ts
import { fetchPolicy, redactPII } from "@vantio/agent-sdk";

const policy = await fetchPolicy("unused");
// policy.enforce === false, policy.redact_pii === false (no network call)

const { text, redactions } = redactPII("mail a@b.com");
// text === "mail a@b.com", redactions.length === 0
```

The `VantioPolicy` type and the `VantioActionTaken` union are exported for typing only. Optics does not read a policy and does not act on one.

`VantioActionTaken` lists the `action_taken` values of the ingest contract. Optics records `OBSERVED` only. The other values (`ALLOWED`, `REDACTED`, `BLOCKED_HOST`, `BLOCKED_SIZE`, `BLOCKED_SPEND`, `ENFORCEMENT_GAP`, `DRY_RUN_BLOCKED_HOST`, `DRY_RUN_BLOCKED_SIZE`, `DRY_RUN_BLOCKED_SPEND`) stay in the type so code written against it still compiles. Optics does not produce them.

Roadmap: a control-plane policy service and local redaction are part of Phantom Engine, which is in development. They are not built, and nothing in this package depends on them.

---

### `getCurrentTraceId()` — read the active trace ID

```ts
import { getCurrentTraceId } from "@vantio/agent-sdk";

await shield(async () => {
  const id = getCurrentTraceId(); // always defined inside shield()
  console.log(`Trace: ${id}`);
});

getCurrentTraceId(); // undefined — outside shield() frame
```

---

## Exports

Every name this package exports:

| Name | Kind | What it is |
|---|---|---|
| `shield` | function | Runs a callback with a trace ID. Alias of `withVantio`. |
| `withVantio` | function | Same as `shield`. |
| `WithVantioOptions` | type | Options for `shield`: an optional `traceId`. |
| `VantioContext` | type | The active context: `{ traceId }`. |
| `getCurrentTraceId` | function | The active trace ID, or `undefined` outside `shield()`. |
| `getCurrentContext` | function | The active `VantioContext`, or `undefined` outside `shield()`. |
| `reportAnomaly` | function | Sends event metadata to the ingest URL when cloud ingest is turned on. See above. |
| `VantioEventPayload` | type | The metadata fields `reportAnomaly` accepts. |
| `VantioActionTaken` | type | The `action_taken` values. Optics records `OBSERVED` only. |
| `fetchPolicy` | function | Placeholder. Makes no network call and returns a copy of `DEFAULT_POLICY`. |
| `FetchPolicyOptions` | type | Options `fetchPolicy` accepts and does not use. |
| `VantioPolicy` | type | Policy shape, for typing only. |
| `DEFAULT_POLICY` | constant | The policy `fetchPolicy` returns, with every control off. |
| `normalizePolicy` | function | Turns an unknown value into a well-typed `VantioPolicy`. Optics does not apply the result. |
| `redactPII` | function | Placeholder. Returns the text unchanged. |
| `RedactionResult` | type | What `redactPII` returns: `{ text, redactions }`. |

---

## Environment variables

Scope: this API is part of Vantio Phantom Engine / Enterprise and requires a separately provisioned control-plane key. It is not part of free Vantio Optics, which runs local-first with no account and no API key.

| Variable | Description |
|---|---|
| `VANTIO_INGEST_URL` | Ingest endpoint (default: `https://vantio.ai`) |
| `VANTIO_CLOUD_INGEST` | Set to `true` to enable cloud routing |
| `VANTIO_AUDIT_MODE` | Set to `1` to flag events as audit mode |
| `VANTIO_IDENTITY` | Older name for `VANTIO_API_KEY`. `reportAnomaly()` reads it only when `VANTIO_API_KEY` is unset. |

---

## Zero-line Node wrap

No code changes for Node — use the CLI:

```bash
npx -y @vantio/cli@0.3.27 run node agent.js
```

Python needs [`vantio-agent-sdk`](https://pypi.org/project/vantio-agent-sdk) on that interpreter. Prefixing `vantio run python` does not intercept by itself.

---

## What gets captured

- Which LLM endpoint was called
- Response size in bytes
- Process ID and timestamp
- A trace ID linking all calls in the same agent run

**What never gets captured:** prompts, completions, or any content from your requests.

---

[vantio.ai](https://vantio.ai) · [Optics](https://vantio.ai/optics) · [Pricing](https://vantio.ai/pricing) · MIT License
