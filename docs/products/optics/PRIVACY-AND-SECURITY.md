# Privacy and security

Optics stores structural metadata about supported outbound calls. The design goal is to show where an agent called, when, and how large the exchange was, without storing the conversation.

## Stored on the free path

For a recorded call, the Node 0.3.24 through 0.3.27 file can contain hostname, provider guess, method, URL path, scheme, request size, response size, HTTP status, `ok`, content-type media type, duration, action `OBSERVED`, timestamp, a redaction count (zero in free mode), and an error class name on network failure. The envelope adds trace id, pid, ppid, Node version, platform, arch, start and end times, duration, CLI version, and summary counts.

CLI 0.3.27 also writes these envelope fields: `program` (the script file name, such as `agent.js`), `system_hostname` (the machine's hostname), `processes` (pid, parent pid and program name for each recorded process), and `socket_observation`. Each call has a `mediation` field. For `node:http`, `node:https` and `node:http2` calls, 0.3.27 records the method, the path without its query string, and the HTTP status. 0.3.24 recorded those calls as method `REQUEST` with no status.

Published Python 3.0.14 stores a smaller call object: hostname, provider `"other"`, action, mediation, timestamp, and the extras that hook recorded (path, status, ok, duration, error name). The envelope has no pid. See [RECORD-REFERENCE.md](RECORD-REFERENCE.md).

Response size on Node is `Content-Length` when the header exists. A missing header leaves the size empty or zero depending on the path. Streaming byte totals in a control-plane branch are outside free Optics.

A local check on 2026-09-27 posted a prompt canary and a query token to a loopback server through `vantio run node` (CLI 0.3.24) and through `vantio run python3` with published `vantio-agent-sdk==3.0.14`. The run files contained the path and the host. They did not contain the prompt, the query token, or the response body.

The same check was repeated on 2026-11-19 with npm CLI 0.3.27. Node used `http.request` and `fetch`, and Python used `vantio-agent-sdk==3.1.2` with `urllib` and `requests`. `runs/*.json`, `live.jsonl` and `seen-destinations.json` contained none of the prompt canary, the query-string canary, or the response-body canary. Paths were stored without the query string.

## Absent from the free record

- Prompt text
- Model completions and response bodies
- A stored copy of request bodies
- Query strings (`?` and everything after). The stored path is the URL pathname
- Header maps
- API keys and `Authorization` values, unless the application placed them inside the URL path that is stored

The content-type field keeps the media type before `;`.

## Path segments

The query string is dropped. The path is not. A secret, token, or identifier placed in the path is stored with the call. Put secrets in headers or in bodies, which the free record does not keep, and treat path design as part of review.

### Path masking

Roadmap. This is source in this repository and is not in a published release. The published packages store the path as described above.

Paths are masked by pattern; masking may miss some secrets. Do not treat a stored path as secret-free. Before a run record or `live.jsonl` is written, each path segment is checked. A segment that matches is replaced as a whole:

| Placeholder | What it replaces |
| --- | --- |
| `{secret}` | A known key prefix (`sk-`, `sk-ant-`, `sk_live_`-style, `ghp_` and other `gh?_`, `github_pat_`, `xox?-`, `AKIA`, `ASIA`, `AIza`, `npm_`, `glpat-`, `hf_`) or a JSON Web Token |
| `{email}` | An email address, plain or percent-encoded |
| `{id}` | 24 or more hex characters, or a run of 24 or more base64 or base64url characters that mixes letters, digits and case the way random text does |

For example, `/v1/keys/sk-…` is stored as `/v1/keys/{secret}` and `/users/jane@example.com` as `/users/{email}`. Normal paths such as `/v1/chat/completions`, `/v1/models/gpt-4o-mini` and `/repos/org/name`, model names, short IDs and UUIDs (`8-4-4-4-12`) stay readable. UUIDs are kept because they are usually resource IDs; a UUID used as a bearer secret is stored. Git commit SHAs (40 hex characters) are masked as `{id}`.

The same rules apply to the host (`user:password@` is removed), to `error` and `error_class`, and to MCP `server_id` and `tool_name`. Node and Python use one rule set and one shared test case list.

The long-ID rule is a heuristic. A short or low-variety random value can still be stored, and a segment such as `logo@2x.png` can be masked as `{email}`. Masking is on by default. `VANTIO_UNMASK=1` turns it off for local debugging, for paths, hosts, errors and MCP names alike, and prints one warning on stderr. Masking changes only the stored record. The request that is sent is not changed.

Records written before masking, or by an older CLI or SDK, are masked again when they are read. That covers `prove`, `search`, `tail`, `diff`, `discover`, `coverage`, the optics MCP server, and every `vantio export` sink (OTLP, syslog, webhook, JSON lines). A stored path that cannot be handled safely (not starting with `/`, longer than 512 characters, or holding a space, control or non-ASCII character) is omitted from that output, not passed through. The file on disk is left as it is until the run record is rewritten.

Exception text on the unpublished 3.1.0 transport classifier is reduced to a fixed phrase. That behavior is not the published 3.0.14 package. Do not assume 3.0.14 dropped every exception string until you inspect the file.

## Redaction

Free mode does not rewrite request bodies. A `redactions` count on a Node free-mode call stays zero. A non-public control plane and API key loaded inside the process is not free Optics, and this manual does not document it. Optics itself does not rewrite the request.

`redact_pii` in the Python and Node SDKs is a library function for a control-plane policy. It is not the free Optics recorder. This manual does not document it.

## Files on disk

| Path | Contents | Mode when the writer creates it |
| --- | --- | --- |
| `~/.vantio/runs/<trace>.json` | Run log | File `0600`. Directory `0700` if that writer created it. |
| `~/.vantio/telemetry-id` | Random telemetry id | `0600` when creation succeeds. |
| `~/.vantio/config.json` | Leftover from older builds, if present | The current CLI does not read it for `run`. `vantio logout` deletes this file only. |
| `./vantio-observation-<id>.html` | `vantio prove` HTML default | The HTML writer does not pass mode `0600`. |

Unix modes are subject to umask and are not reapplied when the directory already exists. Python chmod errors are ignored. Windows ACLs are not set by these writers. A `~/.vantio` directory created earlier by telemetry can be wider than `0700` while a newly created `runs` directory is `0700`.

Writers do not test whether `runs` is a symbolic link before writing. `vantio status` skips symbolic links when it sums directory size.

Reviewers should treat `~/.vantio` as local operational data, readable by the user account that ran the agent.

## Demo files

`vantio demo` writes a normal run file for host `optics-demo.invalid`. In this source tree it carries `origin` `"demo"`, and the Node, Python and `vantio run` writers carry `origin` `"real"`. A file with no `origin` (an older file, or one you wrote by hand) reads as `origin: unknown`. Readers do not count it as real traffic, and `vantio export` leaves demo and unknown files out unless you pass `--include-demo` or `--include-unknown`. `discover`, `search`, `coverage` and `destinations` leave demo files out unless you pass `--include-demo`. `tail`, `diff` and `prove` still list every file. `origin` is a field in a local JSON file: anyone who can write the file can set it.

## Proof export

`vantio prove` re-renders the run file as an Optics observation report in HTML, Markdown, or unstable JSON. Each format states origin (demo, real, or unknown), scope (runtimes and hooks attached, and whether `/proc` sampling was the only source), completeness (complete, partial, or unknown), and that the report is unsigned. It does not add a content hash or signature. `--from` reads a path you choose and renders a JSON object. That path does not have to carry `vantio_run_log`. Rendering a file does not copy it into `runs/` and does not prove Optics produced it.

The HTML table uses host, Optics status, application outcome, HTTP status, bytes, and time. It does not print a `machine` field. Current writers do not set `machine`. Older prose that expects `machine` in the report does not match CLI 0.3.24 HTML.

MCP `optics_prove` Markdown can include action, method, and path, and can print `machine` as a dash when the field is missing. CLI proof and MCP proof are not the same columns.

## Telemetry

The usage ping is a separate channel. Read [TELEMETRY.md](TELEMETRY.md) before you answer "does Optics phone home?"

Short form: CLI 0.3.24 through 0.3.27 and published Python 3.1.x do not send unless `VANTIO_TELEMETRY=1`. Only the older Python 3.0.14 pin's `shield()` sends unless `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`. The field `hosts` on that ping lists customer LLM endpoint hostnames, not prompts.

## Control plane

If the environment already has `VANTIO_API_KEY` and `VANTIO_INGEST_URL` pointing at a host other than the public site, the process can load policy. The public host does not receive that key for configuration. This manual does not document the policy client. Do not describe those branches as free Optics features, and do not describe unobserved traffic as a recorded call.
