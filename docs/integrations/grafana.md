# Grafana dashboard for Optics across machines

> **Roadmap.** Reference content, not a released Optics feature. Vantio has not run this dashboard against a real Grafana or Loki. A repository test checks that every field name in its queries is one that `vantio export` sends today.

[`grafana/optics-across-machines.json`](grafana/optics-across-machines.json) reads Optics OTLP log records in Grafana Loki 3. The gateway Collector ([`otel-collector/gateway.yaml`](otel-collector/gateway.yaml)) sends them to Loki's OTLP endpoint.

## Field names in Loki

Loki's OTLP ingest replaces dots with underscores. `service.name` becomes the stream label `service_name`. The other attributes become structured metadata.

| Optics OTLP attribute | Loki name |
|---|---|
| `service.name` | `service_name` |
| `host.name` | `host_name` |
| `server.address` | `server_address` |
| `vantio.program` | `vantio_program` |
| `vantio.verified` | `vantio_verified` |
| `vantio.verification` | `vantio_verification` |
| `vantio.authority` | `vantio_authority` |
| `vantio.mediation` | `vantio_mediation` |
| `vantio.no_host` | `vantio_no_host` |

Calls are log records whose body is `Observed`. New destinations have the body `New destination`.

## Panels

| Panel | What it shows |
|---|---|
| Calls per host | Observed calls per machine over time |
| Destinations | Calls per destination host |
| Destinations per host and program | Which program on which machine called which host |
| New destinations | Destinations flagged new. A flag is an observation, not an action. |
| Share of calls marked verified=false | Expect 100% today |
| Verification reason | `unsigned` or `unverifiable` |
| Allowlist match | `under_authority` or `outside_authority` |
| How each call was seen | `vantio.mediation` |
| Calls with no known host | `vantio.no_host` |
| What this row cannot show | Origin and run completeness are not in the export |

## Import

1. In Grafana, go to Dashboards, New, Import, and upload the JSON.
2. Pick your Loki data source for `DS_LOKI`.
3. The `host` box takes a regular expression on `host.name`. `.*` shows every machine.
