# Observe only

**Vantio Optics** records LLM egress metadata and keeps that record on the machine.

This doc is the fence: what Optics records, and what this repository does not ship. Phantom Engine is in development.

---

## What Optics does

| Capability | Optics |
|------------|:------:|
| Intercept outbound LLM/agent HTTP calls (Node `vantio run`, Python `@shield`) | ✓ |
| Capture endpoint, response size, PID, trace ID, timestamp | ✓ |
| Terminal visibility + local run logs (`~/.vantio/runs/`) | ✓ |
| Proof export (`vantio prove`) | ✓ |
| Local inspect (`vantio discover --local`) | ✓ |
| Named unsupported-path inventory on this machine | ✓ |
| Privacy non-retention prove (prompt marker must not land in `~/.vantio/runs`) | ✓ |
| Node + Python SDK paths | ✓ |

**Privacy posture:**

- Does **not** capture prompts or completions by default
- Records the call and leaves the call as the program sent it
- Free-tier events are labelled **`OBSERVED`**
- CLI display separates **Optics status** from **Application outcome**. A provider HTTP code is the application outcome. See [Optics to OpenTelemetry](./optics-otel-mapping.md).

---

## Phantom Engine

Phantom Engine is in development. This repository does not document its setup.

Paths this repository does not record:

| Out of scope for this repository | Note |
|----------------------------------|------|
| TLS observe on enrolled Linux systems | Phantom Engine is in development. |
| A process seen on the machine with no app record | Phantom Engine is in development. |
| Fork inheritance on enrolled Linux systems | Phantom Engine is in development. |
| CIDR / enrolled-cgroup egress policy | Phantom Engine is in development. |
| Append-oriented audit ledger | Not in this repository. |

---

## Honest gap

Optics intercepts via Node `fetch`, `undici.fetch`, `undici.request`, `undici.stream` / `pipeline` / `dispatch` / `connect` / `upgrade`, and `http`/`https` (`vantio run`) or Python `shield()` (urllib; requests/httpx/aiohttp when installed). Those paths **can be skipped**:

- Native sockets / curl
- Subprocesses not wrapped with `vantio run` / `@shield`
- Runtimes without instrumentation
- Browser paths

**This is not a bug.** Paths outside the wrap are absent from the record.

Use `vantio discover --local` to inspect what Optics actually saw.

---

## Quick reference

```bash
# Optics — local record, no key required
vantio run node agent.js
vantio prove
vantio discover --local
```

Phantom Engine is in development.

---

## See also

- [Optics manual](./products/optics/README.md)
- [Quickstart](./products/optics/QUICKSTART.md)
- [Supported paths](./products/optics/SUPPORTED-PATHS.md)
