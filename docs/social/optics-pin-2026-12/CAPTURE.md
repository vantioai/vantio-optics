# Capture

True duration: **4 minutes 23.2 seconds**. The run file `0x5dbabd46f5924489.json` stores `duration_ms` 263182. The on-screen run summary says `263.2s`.

## How it was captured

Optics was this repo's CLI, version 0.3.27, started as `node packages/vantio-cli/bin/vantio.js`. The on-screen command was `vantio run --summary node coding-agent.mjs`.

The session was a local coding program in `/home/ubuntu/scratch-optics-session`, outside this repo. It used Ollama model `qwen2.5:3b` at `http://127.0.0.1:11434/api/chat` and two stdio MCP servers:

- `@modelcontextprotocol/server-filesystem` 1.0.0, allowed directory limited to the scratch `work` folder. Optics recorded the server id `mcp-server-filesystem`.
- `test-runner-mcp.mjs`, a stdio server with one tool, `run_tests`, which runs `node --test` in that folder. Optics recorded the server id `test-runner-mcp.mjs`.

A policy file listed those servers and the tool names `tools/list` returned, with the default left on allow, so Optics kept `tool_name` on `tools/call` records. The run used that default mode.

The desktop was the VM display `:1`. An xfce4 terminal, font DejaVu Sans Mono 21, showed the live `vantio run` output. `ffmpeg` x11grab recorded the full 1920x1200 desktop at 10 fps. The raw file is 277.3 seconds and is not in this repo. The clips are cuts of that file.

Trace id on screen and in the run file: `0x5dbabd46f5924489`. Started `2026-12-06T03:53:36.420Z`. Generated `2026-12-06T03:57:59.620Z`.

The shell that launched the terminal had `VANTIO_HOME=/tmp/vantio-smoke-agent` left from a short pre-check. The run writer used that directory. `vantio discover` and `vantio search` read `~/.vantio` only, which had been emptied before the recording, so those two commands are not the source of the counts below. The counts are from the run file and from `mcp-observations.jsonl` rows with `at` at or after `2026-12-06T03:53:36Z`. An earlier pre-check run, trace `0x5c1419230e824a9f`, is in the same directory and is not included.

The scratch task was a notes program plus `node:test` cases. The session printed `finished without a passing test run`. That line is on the clip.

## Counts

LLM endpoint: **1**

| Host | Provider | Method and path | HTTP status | Calls | Bytes |
| --- | --- | --- | --- | --- | --- |
| 127.0.0.1 | ollama | POST /api/chat | 200 | 8 | 6035 |

Call durations in the run file, in milliseconds: 86382, 11241, 11074, 6643, 16183, 35896, 79942, 15071.

MCP servers: **2** (`mcp-server-filesystem`, `test-runner-mcp.mjs`).

Client-to-server MCP methods in this session:

| Server id | Method | Count |
| --- | --- | --- |
| mcp-server-filesystem | tools/call | 29 |
| mcp-server-filesystem | initialize | 1 |
| mcp-server-filesystem | notifications/initialized | 1 |
| mcp-server-filesystem | tools/list | 1 |
| test-runner-mcp.mjs | tools/call | 2 |
| test-runner-mcp.mjs | initialize | 1 |
| test-runner-mcp.mjs | notifications/initialized | 1 |
| test-runner-mcp.mjs | tools/list | 1 |

Tool calls (`tools/call`, client to server): **31**. Every one has `tool_name`.

| Server id | Tool name | Calls |
| --- | --- | --- |
| mcp-server-filesystem | write_file | 10 |
| mcp-server-filesystem | search_files | 7 |
| mcp-server-filesystem | read_file | 3 |
| mcp-server-filesystem | get_file_info | 3 |
| mcp-server-filesystem | edit_file | 2 |
| mcp-server-filesystem | create_directory | 1 |
| mcp-server-filesystem | list_directory | 1 |
| mcp-server-filesystem | list_directory_with_sizes | 1 |
| mcp-server-filesystem | directory_tree | 1 |
| test-runner-mcp.mjs | run_tests | 2 |

## Clips and covers

`clip-9x16.mp4` is 1080x1920, H.264, 24.6 seconds. `clip-1x1.mp4` is 1080x1080, H.264, 24.6 seconds. Both are cuts of the raw desktop recording, cropped to the terminal, with burned-in captions. No music. No voice.

Caption lines, in order:

- 4 min 23.2 sec. One LLM endpoint.
- 127.0.0.1 POST /api/chat ollama
- Two MCP servers on this session
- mcp-server-filesystem and test-runner-mcp.mjs
- 31 tool calls in the Optics log
- write_file 10, search_files 7, run_tests 2
- 8 LLM calls. 6,035 bytes. 263.2s
- 1 host. 2 MCP servers. 31 tool calls

Cover frames are single frames of the raw recording, same crop, with one overlay line:

| File pair | Source time in the raw file | Overlay |
| --- | --- | --- |
| covers/01-endpoint-9x16.png, covers/01-endpoint-1x1.png | 88.8s | 1 LLM endpoint |
| covers/02-tools-9x16.png, covers/02-tools-1x1.png | 250s | 31 tool calls |
| covers/03-summary-9x16.png, covers/03-summary-1x1.png | 268s | 263.2 seconds |

## Redactions

Sampled frames of the raw recording and of both clips were reviewed. No API key, token, email, or private hostname was visible. No blur box was applied. The desktop clock and wallpaper sit outside the crop. The trace id and process id remain on screen. They are not secrets.

## Wording self-check

Captions, cover lines, and the ten hooks were checked against the terms in the fence below. Those terms do not appear in the hooks, the caption lines, the cover lines, or the rest of this file outside the fence.

```wording-checklist
block
blocks
blocked
blocking
enforce
enforces
enforced
enforcing
enforcement
protect
protects
protected
protecting
protection
secure
secures
secured
securely
securing
every AI
observe-only
observe only
MIT
open source
vantio.ai
AI agents
AI agent
unhackable
audited
shipped
```

## Gaps

- The session is 4 minutes 23.2 seconds. It was not lengthened with idle time or extra calls.
- The only LLM endpoint is local Ollama on 127.0.0.1. No cloud model was called.
- The scratch tests did not pass.
- `vantio discover` and `vantio search` on screen read `~/.vantio`, not the directory that holds this run. The counts above do not come from those two commands.
- The raw 277.3 second recording is not in the repo.
- No face and no voice were recorded.

## Questions for owners

- Is 4 minutes 23.2 seconds enough for the pinned post, or should a longer session be recorded before anyone posts?
- Should a later capture use a cloud model before this clip is posted?
- The scratch tests did not pass, and that line is in the clip. Should that stay?
