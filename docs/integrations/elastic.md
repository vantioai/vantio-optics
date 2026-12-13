# Elastic starter for Optics across machines

> **Roadmap.** Reference content, not a released Optics feature. Vantio has not run these queries or this pipeline against a real Elasticsearch or Kibana. A repository test checks that every Optics field name in them is one that `vantio export` sends today.

There are two routes. Use the one that fits what you already run.

## Route 1: OTLP through the gateway Collector

The gateway Collector ([`otel-collector/gateway.yaml`](otel-collector/gateway.yaml)) sends Optics OTLP log records with the `elasticsearch` exporter. Put the API key in `ELASTIC_API_KEY` on the gateway host, not in the file.

In the exporter's OTel mapping mode (the default in recent contrib releases; check yours), fields land as follows.

| Optics OTLP attribute | Elasticsearch field |
|---|---|
| `service.name`, `host.name` (resource) | `resource.attributes.service.name`, `resource.attributes.host.name` |
| `server.address` | `attributes.server.address` |
| `vantio.program` | `attributes.vantio.program` |
| `vantio.verified` | `attributes.vantio.verified` (`false`) |
| `vantio.verification` | `attributes.vantio.verification` |
| `vantio.mediation` | `attributes.vantio.mediation` |
| `vantio.no_host` | `attributes.vantio.no_host` |
| Log body | `body.text`: `Observed` or `New destination` |

[`elastic/queries.esql`](elastic/queries.esql) has five ES|QL searches: calls per host, destinations per host and program, new destinations, the verified=false share (expect 100% today), and a completeness breakdown. Paste one into Discover in ES|QL mode and save it.

## Route 2: JSON lines through Filebeat or Elastic Agent

`vantio export --jsonl=/var/log/vantio/optics.jsonl --follow` writes one JSON object per event (schema `vantio.optics.export.v2`). Read the file with Filebeat or Elastic Agent and send it through [`elastic/ingest-pipeline.json`](elastic/ingest-pipeline.json):

```text
PUT _ingest/pipeline/vantio-optics-jsonl
<contents of elastic/ingest-pipeline.json>
```

The pipeline parses the line into `vantio_optics.*`, sets `@timestamp` from `time`, and copies two fields to plain names:

| JSON key | Meaning | Copied to |
|---|---|---|
| `system_hostname` | The machine | `vantio_optics.machine` |
| `host` | The destination host | `vantio_optics.destination` |

It tags each event `vantio-optics-unverified` when `verified` is `false`, which is every event today.

## Not covered

- Origin and run completeness are not in the export. See [README.md](README.md#what-the-export-does-not-carry).
- No Kibana dashboard is included.
