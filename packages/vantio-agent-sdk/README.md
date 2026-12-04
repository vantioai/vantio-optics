# @vantio/agent-sdk

**Vantio** is the infrastructure control layer for autonomous AI. This package is **Vantio Optics** Observe for Node: a trace ID around your agent. It does not wrap `fetch` by itself — Node wrap lives in [`@vantio/cli`](https://www.npmjs.com/package/@vantio/cli) (`vantio run`).

Optics does not block on its own. [Phantom Engine](https://github.com/vantioai/vantio-phantom-engine) enforces rules on the wrapped path and provides runtime protection on enrolled Linux — Observe, Enforce, and Control in one purchase.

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
    // VantioActionTaken: "OBSERVED" | "ALLOWED" | "REDACTED" | "BLOCKED_HOST" | "BLOCKED_SIZE" | "BLOCKED_SPEND"
    action_taken:  "BLOCKED_HOST",
    pid:           process.pid,
  });
});
```

Requires `VANTIO_CLOUD_INGEST=true` and `VANTIO_API_KEY` to be set. Non-fatal — telemetry failures never crash your agent.

---

## Policy shape (not applied by Optics)

Optics does not fetch, apply or enforce a policy. It does not block or redact anything. `fetchPolicy` and `redactPII` stay in the SDK so existing code keeps working. Roadmap: the policy shape is reserved for a policy layer that is not part of Optics.

### `fetchPolicy(apiKey, opts?)` — does not fetch

Scope: this API is part of Vantio Phantom Engine / Enterprise and requires a separately provisioned control-plane key. It is not part of free Vantio Optics, which runs local-first with no account and no API key.

```ts
import { fetchPolicy, type VantioPolicy } from "@vantio/agent-sdk";

const policy: VantioPolicy = await fetchPolicy(process.env.VANTIO_API_KEY!);
// { enforce, redact_pii, pii_types, allowed_hosts,
//   blocked_hosts, max_request_bytes, spend_cap_usd }
```

`fetchPolicy` does not make a request and does not send the API key. It writes a warning to the console and returns a copy of `DEFAULT_POLICY`, with every flag off and every list empty. Optics does not apply the result. The options `ingestUrl`, `timeoutMs` and `signal` are accepted and ignored.

### `redactPII(text, piiTypes?)` — does not redact

```ts
import { redactPII } from "@vantio/agent-sdk";

const { text, redactions } = redactPII("ssn 123-45-6789, mail a@b.com");
// text       → "ssn 123-45-6789, mail a@b.com"   (unchanged)
// redactions → []
```

`redactPII` does not remove PII. It returns the text unchanged with an empty `redactions` list and writes a warning to the console. It stays in the SDK so existing code keeps working. Optics stores no prompts or completions, so it has nothing to scrub. Do not rely on this function to remove PII before a call.

The `VantioActionTaken` union (`"OBSERVED" | "ALLOWED" | "REDACTED" | "BLOCKED_HOST" | "BLOCKED_SIZE" | "BLOCKED_SPEND"`) is also exported. Optics does not produce the `REDACTED` or `BLOCKED_*` values. Roadmap: they are reserved for a policy layer that is not part of Optics.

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

## Environment variables

Scope: this API is part of Vantio Phantom Engine / Enterprise and requires a separately provisioned control-plane key. It is not part of free Vantio Optics, which runs local-first with no account and no API key.

| Variable | Description |
|---|---|
| `VANTIO_INGEST_URL` | Ingest endpoint (default: `https://vantio.ai`) |
| `VANTIO_CLOUD_INGEST` | Set to `true` to enable cloud routing |
| `VANTIO_AUDIT_MODE` | Set to `1` to flag events as audit mode |

---

## Zero-line Node wrap

No code changes for Node — use the CLI:

```bash
npx @vantio/cli run node agent.js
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
