# Optics fields and OpenTelemetry GenAI terms

This page maps Vantio Optics display fields to OpenTelemetry GenAI semantic conventions. `vantio export --otlp` sends OTLP/HTTP JSON for traces, a byte gauge, and logs. `vantio export --otlp-grpc` sends those same fields as unary gRPC over HTTP/2. Optics does not start a collector or listener.

JSON from the CLI includes `"schema_status": "unstable-pre-1.0"`. Names and values below may change without notice.

Prompts and completions are never stored. Do not map Optics records onto `gen_ai.input.messages`, `gen_ai.output.messages`, or any other content attribute.

## Two statuses

| `--json` field | Human label | Meaning | OpenTelemetry counterpart |
|---|---|---|---|
| `optics_status` | Optics status | Whether Optics completed observation | Status of the instrumentation span, not the model call |
| `application_status` | Application outcome | What the observed application or provider call did | Status of the client span, plus `http.response.status_code` when a response exists |

`application_status` is derived from the stored HTTP status code. A stored `ok` boolean is not used. The field names are the CLI's `--json` names (`vantio.optics.cli.v1`). A Python run file on disk keeps its own `opticsStatus` and `applicationStatus` keys.

## Vocabulary

| Token | Human label | When it is used | OTel sketch |
|---|---|---|---|
| `SUCCESS` | Successful | Observation completed, or the application HTTP status is 200–399 | Span status `OK` |
| `OBSERVED` | Observed | A call was seen. Stored free-tier action labels remain `OBSERVED` | A span exists |
| `NOT_OBSERVED` | Not observed | No call or no run was recorded. Registry latest is this when `vantio status` does not query the registry | No span |
| `UNSUPPORTED` | Unsupported | A supported provider SDK cannot be resolved from the current directory | No client span for that SDK |
| `UNAVAILABLE` | Unavailable | No HTTP status (offline or no response), or a registry check that did not return a version | No `http.response.status_code`. Span status `ERROR` or unset |
| `APPLICATION_ERROR` | Application error | HTTP status 400–599 | Client span status `ERROR`. `http.response.status_code` is the stored code. `error.type` = `application_error` |
| `OPTICS_ERROR` | Optics error | Optics could not read local data, or wrote no run record (a wrapped process ended by a signal is `PARTIAL`) | Instrumentation span status `ERROR`. `error.type` = `optics_error` |
| `PARTIAL` | Partial | A run contains more than one application outcome | One parent span with mixed child results. Do not collapse those children into a single HTTP code |

## Call metadata

| Optics record | OTel attribute | Note |
|---|---|---|
| `provider` | `gen_ai.provider.name`, `vantio.provider` | `gen_ai.provider.name` uses the well-known value (`openai`, `anthropic`, `gcp.gemini`, `gcp.vertex_ai`, `aws.bedrock`, `azure.ai.openai`, `x_ai`, and others). Not sent for `unknown`, `other`, or `local`. `vantio.provider` keeps the Optics label. |
| `method` `POST` and path `/v1/chat/completions` | `gen_ai.operation.name` = `chat`, `http.request.method`, `url.path` | Read from the path only. A method that is not an HTTP method is `_OTHER`, with `http.request.method_original`. |
| path `/v1beta/models/<model>:generateContent`, `/model/<model>/converse` | `gen_ai.request.model` | Only when the URL path names the model. The request body is never read. |
| `path` | `url.path` | Id-like segments, and the segment after `projects`, are sent as `{id}`. |
| `hostname` and `port` in the run file, `host` in `--json` | `server.address`, `server.port` | Port is the recorded port, or the scheme default |
| `status` in the run file, `http_status` in `--json` | `http.response.status_code`, `error.type` | Present only when a numeric HTTP status was stored. `error.type` is the status code when it is 400 or more |
| MCP `method`, `tool_name` | `mcp.method.name`, `gen_ai.tool.name`, `gen_ai.operation.name` = `execute_tool` | Tool name only for `tools/call`. An MCP span has no `server.address`. `mcp.session.id` is not sent: MCP records do not keep one. |
| `bytes` | `vantio.optics.bytes` on export | Byte counts are not token counts. Do not invent `gen_ai.usage.input_tokens`. The export gauge is the batch sum for that destination and program. |
| `trace_id` | `vantio.trace_id` | An Optics trace id is not a W3C `trace_id`. |
| `otel.trace_id`, `otel.span_id`, call `span_id` | OTLP `traceId`, `spanId`, `parentSpanId` | One span per call. Each run is one trace with a root span (kind internal), and its calls are child spans (kind client). A valid `TRACEPARENT`, or a valid `traceparent` header on a Node call, is reused, so the spans join the app's trace. The Node and Python writers write these ids, and `vantio run` writes a `span_id` for a call it saw only from `/proc`. A record without these fields gets ids derived from the Optics trace id, as before. |
| (export) | `vantio.verified`, `vantio.verification` | On every exported span, the root span included, and every log record. `vantio.verified` is always `false`: the CLI does not verify signatures. `vantio.verification` is `unverifiable` for a call that carries a signature and `unsigned` otherwise. The root span is written by the export and is `unsigned`. |
| `duration_ms` | span duration | The in-process demo uses a fixed duration of 0 |

## Convention version

Spans carry scope `vantio.optics` with the CLI version and `schemaUrl` `https://opentelemetry.io/schemas/1.45.0`. Scope attributes `vantio.semconv.version`, `vantio.semconv.gen_ai.status`, and `vantio.semconv.mcp.status` record the version used. The GenAI and MCP conventions are in Development status upstream, in `open-telemetry/semantic-conventions-genai`, and their names may still change.

## What this page does not add

- No collector, listener, proxy, or daemon
- No prompt or completion capture
- No change to the paid control-plane path
