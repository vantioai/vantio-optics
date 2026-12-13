# Optics across machines on the pipes you already run

> **Roadmap.** This is reference content, not a released Optics feature. Vantio has not run it against a real OpenTelemetry Collector, Grafana, Loki, Splunk, or Elasticsearch. The tests in this repository check only that every field name these files use is one that `vantio export` sends today, and that the Collector configs are well formed.

Optics records calls on one machine at a time. To see several machines in one place, send each machine's `vantio export` output into the log and metrics tools you already run. Nothing here adds a Vantio service, listener, or account.

Optics observes only. These files read what Optics exported. They change no traffic and take no action.

## What is here

| Path | What it is |
|---|---|
| [`otel-collector/agent.yaml`](otel-collector/agent.yaml) | One Collector per machine. Receives Optics OTLP on loopback and forwards it to your gateway. |
| [`otel-collector/gateway.yaml`](otel-collector/gateway.yaml) | One gateway Collector. Sends logs to Grafana Loki, Splunk HEC, and Elasticsearch; spans and the byte gauge to any OTLP backend. |
| [`grafana.md`](grafana.md), [`grafana/optics-across-machines.json`](grafana/optics-across-machines.json) | Grafana dashboard on Loki. |
| [`splunk.md`](splunk.md), [`splunk/savedsearches.conf`](splunk/savedsearches.conf) | Splunk field mapping and saved searches. |
| [`elastic.md`](elastic.md), [`elastic/queries.esql`](elastic/queries.esql), [`elastic/ingest-pipeline.json`](elastic/ingest-pipeline.json) | Elastic field mapping, ES\|QL searches, and an ingest pipeline for JSON lines. |

## How data flows

```text
machine A: vantio export --otlp=http://127.0.0.1:4318 --follow -> agent Collector -+
machine B: vantio export --otlp=http://127.0.0.1:4318 --follow -> agent Collector -+-> gateway Collector -> Loki / Splunk / Elasticsearch / OTLP backend
```

`vantio export` sends plaintext only to loopback, so each machine runs its own agent Collector on `127.0.0.1`. The agent forwards to the gateway over TLS.

## What Optics exports today

These are the only fields the content uses. They come from `vantio export` on this branch. `schema_status` is `unstable-pre-1.0`: names may change before 1.0.

**OTLP** (`--otlp`, `--otlp-grpc`). Resource attributes: `service.name` (`vantio.optics`), `host.name`, `host.id`, `os.type`. Each observed call is a span and a log record with body `Observed`. A new destination is a log record with body `New destination`. Span and log attributes:

| Attribute | Meaning |
|---|---|
| `server.address` | Destination host. Absent when the host was not known. |
| `vantio.program` | Program that made the call |
| `vantio.trace_id` | Optics run id (not a W3C trace id) |
| `http.request.method`, `url.path`, `http.response.status_code` | Request metadata. Query strings are dropped. |
| `vantio.bytes` | Bytes, not tokens |
| `gen_ai.provider.name` | Provider label |
| `vantio.mediation` | How the call was seen, for example `node_fetch` or `proc_socket` |
| `vantio.authority` | `under_authority` (on your allowlist) or `outside_authority` |
| `vantio.flag` | `new_destination` on the first call to a new destination |
| `vantio.no_host` | `true` on a call with no known host |
| `vantio.verified` | Always `false` |
| `vantio.verification` | `unsigned`, or `unverifiable` when the event carries a signature this CLI cannot check |

The metric `vantio.optics.bytes` is a gauge with `server.address` and `vantio.program`.

**JSON lines, syslog, webhook** (`--jsonl`, `--syslog`, `--webhook`). One object per event, schema `vantio.optics.export.v2`: `kind`, `time`, `program`, `host` (destination), `tool`, `method`, `path`, `bytes`, `http_status`, `optics_status`, `authority`, `trace_id`, `otel_trace_id`, `flag`, `flag_label`, `mediation`, `pid`, `system_hostname` (machine), `no_host`, `verified`, `verification`. Syslog wraps the same object in an RFC 5424 line with app name `vantio`. The webhook posts `{schema, schema_status, events}`.

Prompts, completions, and bodies are never exported.

## Every event is unverified

Every exported event has `vantio.verified=false` (`verified: false` in JSON). The CLI has no key to check a signature. Treat each event as an unverified observation from that machine, not as proof of what happened there.

## What the export does not carry

- **Origin.** `vantio export` sends real runs only. Demo runs and runs of unknown origin are left out unless `--include-demo` or `--include-unknown` is given, and the event does not say which origin it came from.
- **Run completeness.** A run's Optics status, for example `PARTIAL`, is in `vantio --json` output. It is not an OTLP attribute.

The dashboards show what the export does carry instead: the capture path (`vantio.mediation`) and calls with no known host (`vantio.no_host`).
