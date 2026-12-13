# Splunk starter for Optics across machines

> **Roadmap.** Reference content, not a released Optics feature. Vantio has not run these searches against a real Splunk. A repository test checks that every Optics field name in them is one that `vantio export` sends today.

The gateway Collector ([`otel-collector/gateway.yaml`](otel-collector/gateway.yaml)) sends Optics OTLP log records to Splunk HEC with the `splunk_hec` exporter: index `vantio_optics`, sourcetype `vantio:optics`. Create the index and a HEC token first. Put the token in `SPLUNK_HEC_TOKEN` on the gateway host, not in the file.

## Field mapping

| Optics OTLP attribute | Splunk field |
|---|---|
| `host.name` (resource) | `host` (the `splunk_hec` exporter's default mapping) |
| `server.address` | `server.address` |
| `vantio.program` | `vantio.program` |
| `vantio.verified` | `vantio.verified` (`false`) |
| `vantio.verification` | `vantio.verification` |
| `vantio.mediation` | `vantio.mediation` |
| `vantio.no_host` | `vantio.no_host` |
| Log body | The event text: `Observed` or `New destination` |

In `eval` and `where`, quote dotted names: `'server.address'`.

## Saved searches

[`splunk/savedsearches.conf`](splunk/savedsearches.conf) has five searches. Copy them into an app's `local/savedsearches.conf`, or paste each `search =` line into Search.

| Search | What it shows |
|---|---|
| calls per host | Observed calls per machine |
| destinations | Calls per machine, program, and destination, with first and last seen |
| new destinations | Destinations flagged new. A flag is an observation, not an action. |
| verified=false share | Expect 100% today |
| completeness breakdown | Calls by capture path, verification reason, and known host |

None of the searches has an alert action. Optics reports; it does not act.

## Other routes

`vantio export --syslog=udp://<host>:514` and `--jsonl=<file>` send the same events as JSON objects (schema `vantio.optics.export.v2`). In that form `host` is the destination and `system_hostname` is the machine, which clashes with Splunk's own `host` field. Use the HEC route above unless you rename those fields at ingest.

## Not covered

- Origin and run completeness are not in the export. See [README.md](README.md#what-the-export-does-not-carry).
