# Fact check — Optics intro carousel

Docs read at git `6387d1bd0adba67e627c447e30ecd97bb0272a71` (`main` when this branch was cut). No doc file was edited. Line numbers are from that tree.

This pass read the files. It did not install Optics, run an agent, or post to Instagram.

## Claims that made the draft

| Claim in the draft | Where | Source | What that line supports |
| --- | --- | --- | --- |
| The question is where the agent called | Slide 1. Caption: "Caller ID… host, the path, and the status. Not the conversation." | `README.md:7` | Records destination, process, size, and timing for supported calls. |
| | | `docs/products/optics/PRIVACY-AND-SECURITY.md:3` | Design goal is to show where an agent called, when, and how large the exchange was, without storing the conversation. |
| Supported calls only. A missing row is not a block. | Slide 2. Caption: "For each supported AI call" | `README.md:7` | "for supported calls" |
| | | `docs/products/optics/USER-MANUAL.md:5` | "supported AI traffic" |
| | | `docs/products/optics/SUPPORTED-PATHS.md:3` | A path is supported when a wrapped process records it. No row means not observed. |
| Host, path, HTTP status, bytes, duration | Slide 2 ("host, path, status, bytes, and timing"). Caption field list. | `docs/products/optics/PRIVACY-AND-SECURITY.md:7` | A Node 0.3.24–0.3.27 call file can contain hostname, provider guess, method, URL path, request size, response size, HTTP status, and duration. |
| | | `docs/products/optics/RECORD-REFERENCE.md:75` | Call fields include `hostname`, `provider`, `method`, `path`, `request_bytes`, `bytes`, `status`, `duration_ms`. |
| | | `docs/products/optics/QUICKSTART.md:3` | The record is metadata: host, size, timing, and process. |
| | | `README.md:7` | destination, process, size, and timing |
| | | `docs/products/optics/USER-MANUAL.md:83` | Application outcome comes from the HTTP status. The slide says "status" and the caption says "HTTP status". |
| Those fields are kept in that run's file | Caption: "the run file can include" | `docs/products/optics/USER-MANUAL.md:27` | At process exit the wrapper writes one JSON file. |
| | | `docs/products/optics/RECORD-REFERENCE.md:3` | One JSON object per trace id. |
| | | `docs/products/optics/KNOWN-LIMITATIONS.md:10` | One JSON file per trace id. |
| Provider | Caption only | `docs/products/optics/PRIVACY-AND-SECURITY.md:7` | "provider guess" |
| | | `docs/products/optics/RECORD-REFERENCE.md:75` | `provider` (guess at write time) |
| Method | Caption only | `docs/products/optics/PRIVACY-AND-SECURITY.md:7` and `RECORD-REFERENCE.md:75` | `method` is a stored call field on the Node file described there. |
| Prompts and completions are not stored | Slide 3. Caption. | `README.md:7` | "Prompts and completions are not stored." |
| | | `packages/vantio-cli/README.md:7` | "Prompts and completions are never stored." |
| | | `docs/products/optics/PRIVACY-AND-SECURITY.md:21` and `:22` | Prompt text, and model completions and response bodies, are absent from the free record. |
| | | `docs/products/optics/USER-MANUAL.md:5` and `:93` | Absent from the record. The free path does not keep prompts, completions, or request bodies. |
| | | `docs/optics-otel-mapping.md:7` | "Prompts and completions are never stored." |
| Blind by design | Caption | `docs/optics-mcp.md:20` | "Not a content store — blind by design" |
| Free | Slide 5. Caption. | `README.md:9` | "Free Optics needs no account and no API key." |
| | | `docs/products/optics/USER-MANUAL.md:5` | "Optics is free" |
| | | `docs/products/optics/INSTALLATION.md:3` | "Free Optics needs no account and no API key." |
| MIT licensed | Slide 5. Caption. | `README.md:73` | "MIT." |
| | | `LICENSE:1` | "MIT License" |
| | | `docs/products/optics/INSTALLATION.md:14` and `:36` | CLI and Python SDK license MIT |
| | | `packages/vantio-cli/package.json:5` | `"license": "MIT"` |
| | | `packages/vantio-agent-sdk/package.json:5` | `"license": "MIT"` |
| | | `packages/vantio-optics-mcp/package.json:6` | `"license": "MIT"` |
| | | `packages/vantio-agent-sdk-py/pyproject.toml:13` | `license = "MIT"` |
| No account and no API key | Slide 5. Caption. | `README.md:9`, `docs/products/optics/QUICKSTART.md:3`, `docs/products/optics/INSTALLATION.md:3`, `docs/products/optics/USER-MANUAL.md:36` | Each says a fresh or free Optics install needs no account and no API key. |
| It only observes. It does not block, redact, or enforce. | Slide 4 is the short form. Caption has both sentences. | `docs/products/optics/USER-MANUAL.md:7` | "Optics observes." |
| | | `docs/observe-only.md:1` | "Observe only — no enforce" |
| | | `docs/observe-only.md:25` | Does not block, redact, or enforce policy alone |
| | | `README.md:7` | "Optics does not block, redact, or enforce." |
| | | `docs/products/optics/PRIVACY-AND-SECURITY.md:38` | "Optics itself does not redact and does not block." |
| `npm install -g @vantio/cli` | Slide 6. Caption. | `docs/products/optics/QUICKSTART.md:11` | That command, marked illustrative. |
| `vantio run node your-agent.js` | Caption only | `docs/products/optics/QUICKSTART.md:35`, `README.md:35`, `docs/products/optics/USER-MANUAL.md:32` | The documented command is `vantio run node agent.js`. `your-agent.js` is the same shape: the script name you pass to `node`. It is not a special filename in the docs. |
| `pip install vantio-agent-sdk` | Caption | `docs/products/optics/INSTALLATION.md:46`, `docs/products/optics/PYTHON-GUIDE.md:9`, `docs/products/optics/README.md:16` | The unpinned command is named. The draft does not say which version it resolves to. Those pages do not agree with each other on 3.1.1 versus 3.1.2. |
| `@vantio/agent-sdk` is a trace helper | Caption | `README.md:47` | "The Node package `@vantio/agent-sdk` provides a trace helper. It does not write `~/.vantio/runs`." |
| | | `docs/products/optics/INSTALLATION.md:51` and `:61` | Package name, and the same limit: it does not write the run log. Recording for Node is `vantio run`. |
| Read-only MCP for Cursor and Claude Desktop | Caption | `docs/optics-mcp.md:9` | "A read-only MCP server" |
| | | `docs/optics-mcp.md:35` | Section "Cursor / Claude Desktop" |
| | | `README.md:49` | "`@vantio/optics-mcp` reads local run logs. It has no enforcement tools." |
| `vantio prove` writes HTML or Markdown | Caption | `docs/products/optics/USER-MANUAL.md:56` | HTML, Markdown, or unstable JSON from one run file. |
| | | `docs/products/optics/QUICKSTART.md:72` | HTML by default. `--format=md` writes Markdown. |
| | | `docs/products/optics/RECORD-REFERENCE.md:44` | HTML default, Markdown with `--format=md`. |
| On the current CLI, telemetry stays off unless you turn it on | Caption | `docs/products/optics/TELEMETRY.md:9` | CLI 0.3.27 sends only when `VANTIO_TELEMETRY=1`. |
| | | `docs/products/optics/TELEMETRY.md:19` | "Default is off." |
| | | `docs/products/optics/INSTALLATION.md:87` | "CLI telemetry stays off until `VANTIO_TELEMETRY=1`." |
| | | `docs/products/optics/USER-MANUAL.md:97` | CLI 0.3.24 through 0.3.27 does not send the ping unless `VANTIO_TELEMETRY=1`. The same line says not to collapse that with the older Python 3.0.14 gate. The caption stays on the current CLI. |
| Local-first, used only as the hashtag `#LocalFirst` | Hashtag | `docs/products/optics/USER-MANUAL.md:5` and `docs/products/optics/README.md:5` | "local-first observability" |
| Bio destination, not printed in the caption | `carousel.md` poster note | `packages/vantio-cli/README.md:3` | Badge target `https://www.npmjs.com/package/@vantio/cli` |
| See the calls | Slide 7 | `README.md:7` and `docs/products/optics/QUICKSTART.md:59` | Supported calls are recorded. Section title: "Read what was recorded." Slide 3 already says prompts and completions are not stored. |

"Caller ID" in the caption is a figure of speech for host, path, and status. It is not a separate product feature and it is not in the docs as a feature name.

## Dropped

| Approved line that did not go on the draft | Why |
| --- | --- |
| Motto: "Take the power back." | Searched this tree. Those words are not in `README.md`, `docs/`, or `LICENSE`. |
| "Open source" as a phrase | No match for "open source" or "open-source" in this tree. The license text is MIT, so the draft says "MIT licensed." |
| `vantio export --otlp` sends to OpenTelemetry | Behavior is documented: `docs/optics-otel-mapping.md:3` and `docs/products/optics/KNOWN-LIMITATIONS.md:13` say `vantio export --otlp` sends OTLP/HTTP JSON and does not start a collector. `docs/products/optics/README.md:129` and `docs/products/optics/USER-MANUAL.md:114` say the command is in published npm CLI 0.3.27. `docs/products/optics/NODE-GUIDE.md:79` says these commands are not in the published package `@vantio/cli@0.3.27`. The install slide tells people to install that CLI. The export sentence was left off until those pages agree. |
| `npx -y @vantio/optics-mcp` with no version | `docs/optics-mcp.md:33` and `:42` pin `@vantio/optics-mcp@0.1.2`. The caption does not print an `npx` command. |

Not used, and not in the draft: hallucinations, token counts, cost, kernel-level capture, "sees everything," customer logos, testimonials, partner names, certifications, usage numbers.

## Fences the draft does not claim

- The provider field is a guess at write time (`RECORD-REFERENCE.md:75`). The caption says the run file can include it.
- Response size on Node is `Content-Length` when that header exists (`PRIVACY-AND-SECURITY.md:13`). The caption says "can include" bytes.
- The stored path keeps a secret that the application put in the URL path (`USER-MANUAL.md:93`). The draft does not say paths are secret-free.
- `vantio prove` has no signature and no content hash (`USER-MANUAL.md:101`). The caption says it writes HTML or Markdown.
- The Node SDK does not write `~/.vantio/runs` (`README.md:47`). The caption calls it a trace helper.
- An older pinned Python release does not use the same telemetry gate (`USER-MANUAL.md:97`). The caption does not say every Python install is opt-in.
- Root `README.md:13` and `:33` tell you to pin `@vantio/cli@0.3.27`. The slide uses the unpinned command from the quickstart and does not name a version.

## Owner questions

- Should a public post use "Take the power back" while those words are absent from this repo?
- Which page is right about `vantio export` on published CLI 0.3.27: `NODE-GUIDE.md:79`, or `KNOWN-LIMITATIONS.md:13` with `USER-MANUAL.md:114` and `docs/products/optics/README.md:129`?
- Should the public install line stay the unpinned quickstart command, or the pinned command in the root README?
- The manual does not agree on what an unpinned `pip install vantio-agent-sdk` resolves to. This draft names the command and no version. Is that the line to ship?

## Checks from this run

Docs tree: `6387d1bd0adba67e627c447e30ecd97bb0272a71`.

| Check | Result |
| --- | --- |
| Each `slide-0N.png` is RGB 1080×1350 | Exit 0. Seven files. |
| Caption is 116 words before the hashtags, 121 including them. It ends with `Link in bio.` and five hashtags. | Exit 0. |
| Caption and alt text do not contain a URL, the dropped motto, `vantio export`, or the words this brief forbids (hallucinations, kernel, pricing, and the product names this post must not use). | Exit 0. |
| Secret scan from `AGENTS.md` (`git grep` of key-shaped patterns, plus tracked `.pem` / `.env` / `.key` names). | Exit 0. `secret-scan: no pattern matched`. |

`pnpm test` was not run. This change does not touch package code.

These checks read files in this checkout. They do not show how the slides look inside the Instagram app, and they do not show a live `vantio run`.
