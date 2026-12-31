# Observe only — no enforce

**Vantio Optics** (Free) is the **Observe** plane. It sees LLM egress metadata; it never says **no** on its own.

This doc is the Free-tier fence: what Optics does, what it explicitly does not do, and where Phantom Engine and Enterprise sit.

---

## What Optics does (Free)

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
- Does **not** block, redact, or enforce policy alone
- Free-tier events are labelled **`OBSERVED`** — not `ALLOWED`, `BLOCKED`, or `REDACTED`
- CLI display separates **Optics status** from **Application outcome**. A provider HTTP code is the application outcome. See [Optics to OpenTelemetry](./optics-otel-mapping.md).

---

## What Optics does not do

Optics does not change or block behavior. The items below are out of scope for Optics. They belong to Phantom Engine, which is Early Access and is not available to customers today.

| Out of scope for Optics | Product |
|-------------------------|-----------------|
| Block by hostname | Phantom Engine (Early Access) |
| PII redaction | Phantom Engine (Early Access) |
| Spend / size caps | Phantom Engine (Early Access) |
| Dry-run, then enforce | Phantom Engine (Early Access) |
| Policy-as-code publish / rollout | Phantom Engine (Early Access) |
| Blocking CI gates | Phantom Engine (Early Access) |

---

## What Optics does not cover

The items below are out of scope for Optics. Phantom Engine is Early Access. Enterprise is not part of this release.

| Out of scope for Optics alone | Product |
|-------------------------------|---------|
| TLS observe on enrolled Linux systems | **Vantio Phantom Engine** |
| Rogue Reconciliation (seen on the Linux system, no app record) | Phantom Engine |
| Fork inheritance on enrolled Linux systems | Phantom Engine |
| CIDR / enrolled-cgroup egress policy | Phantom Engine |
| Append-oriented audit ledger (Enterprise) | Vantio Enterprise |

**Fence:** Phantom Engine is Early Access. It is designed for Linux systems you enroll and would not cover AI that never runs on that system.

Enterprise workflow: **Rogue Reconciliation**, to correlate app and Linux system evidence when they diverge. Enterprise is not part of this release.

---

## Honest gap (by design)

Optics intercepts via Node `fetch`, `undici.fetch`, `undici.request`, `undici.stream` / `pipeline` / `dispatch` / `connect` / `upgrade`, and `http`/`https` (`vantio run`) or Python `shield()` (urllib; requests/httpx/aiohttp when installed). Those paths **can be skipped**:

- Native sockets / curl
- Subprocesses not wrapped with `vantio run` / `@shield`
- Runtimes without instrumentation
- Browser paths

**This is not a bug.** Ungoverned paths stay silent:

```
Vantio Optics (see)  →  Vantio Phantom Engine (rules you set + machines you own)
```

Use `vantio discover --local` to inspect what Optics actually saw. The gap between that and full org coverage is named, not hidden.

---

## Quick reference

```bash
# Optics — observe only, no key required
vantio run node agent.js
vantio prove
vantio discover --local

# Phantom Engine — Linux system install (not in this repo)
# See vantio-phantom-engine
```

---

## See also

- [Optics manual](./products/optics/README.md)
- [Quickstart](./products/optics/QUICKSTART.md)
- [Supported paths](./products/optics/SUPPORTED-PATHS.md)
