# Capture

True duration: **4 minutes 23.2 seconds**. The on-screen run summary says `263.2s`.

The clip has no voice and no face. Hook 1 in HOOKS.md has no speaker, because the clip has neither.

## How it was captured

Optics was this repo's CLI, version 0.3.27. The on-screen command was `vantio run --summary node coding-agent.mjs`.

The session was a local coding program in a scratch directory outside this repo. It called the local ollama provider at `127.0.0.1`, `POST /api/chat`. The model id is not in this note, because it is not on the frames.

Two stdio MCP servers were on screen. Their ids are `mcp-server-filesystem` and `test-runner-mcp.mjs`. The words ollama and MCP are the provider name and the protocol name printed on the terminal.

A policy file listed those server ids and the tool names. The on-screen mode was `observe`. `tool_name` was stored because those names were listed.

The desktop recording was `ffmpeg -y -f x11grab -video_size 1920x1200 -framerate 10 -draw_mouse 0 -i :1.0 -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p RAW`. RAW is not on this machine, so its sha256 is not available. This commit is not a reproducible capture. No attestation exists.

The shell's VANTIO_HOME, which was not `~/.vantio`, held the run writer. `vantio discover` and `vantio search` read `~/.vantio` only. The counts below come from the frames, not from those two commands.

The scratch task was a notes program plus tests. The session printed `finished without a passing test run`. That line stays on the clip.

## Counts the frames show

LLM endpoint: **1**

| Host | Provider | Method and path | HTTP status | Calls | Bytes |
| --- | --- | --- | --- | --- | --- |
| 127.0.0.1 | ollama | POST /api/chat | 200 | 8 | 6035 |

The run summary prints one address on `Hosts: 127.0.0.1`. The caption digit "1 host" is that one address.

MCP server ids on screen: **2** (`mcp-server-filesystem`, `test-runner-mcp.mjs`).

The opening frames print `tools 14` and `tools 1`. Those are catalog sizes, not a call count. The tools card shows agent lines with `fs_` and `tests_` prefixes, including `fs_write_file`, `fs_edit_file`, `tests_run_tests`, `fs_read_file`, `fs_list_directory`, `fs_list_directory_with_sizes`, `fs_directory_tree`, `fs_search_files`, and `fs_get_file_info`. This folder does not include a log of unprefixed rows, so it does not state a tool-call total.

Frames also show these single-call values: duration `86382ms` with `974` bytes, duration `79942ms`, and duration `15071ms` with `704` bytes. They are not a complete per-call list.

## Clips and covers

`clip-9x16.mp4` is 1080x1920, H.264, 24.6 seconds. `clip-1x1.mp4` is 1080x1080, H.264, 24.6 seconds. Both are cuts of the desktop recording, with burned-in captions. `clip-9x16.srt` and `clip-1x1.srt` use the same four cues. No music. No voice.

Caption lines, in order:

- 4 min 23.2 sec. One LLM endpoint.
- 127.0.0.1 POST /api/chat ollama
- Two MCP servers on this session
- mcp-server-filesystem and test-runner-mcp.mjs
- Names on the agent lines
- fs_write_file, tests_run_tests
- 8 LLM calls. 6,035 bytes. 263.2s
- 1 host. 2 MCP servers.

Cover overlays:

| Files | Overlay |
| --- | --- |
| covers/01-endpoint-9x16.png, covers/01-endpoint-1x1.png | 1 LLM endpoint |
| covers/02-tools-9x16.png, covers/02-tools-1x1.png | fs_write_file |
| covers/03-summary-9x16.png, covers/03-summary-1x1.png | 263.2 seconds |

## Redactions

The trace id and the pid are blurred on both clips and on the covers. Those values are not repeated here.

The prompts sentence, the agent line above the run summary, and the line about exporting a local artifact were covered on both clips and on the summary covers. `finished without a passing test run` stays.

Sampled frames after that pass did not show an API key, a token, an email, or a private hostname.

## Wording self-check

Captions, cover lines, hooks, and the srt cues were checked against the terms in the fence below. Those terms do not appear in the hooks, the caption lines, the cover lines, the srt cues, or the rest of this file outside the fence.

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
allow
allows
allowed
allowing
stop
stops
stopped
stopping
prevent
prevents
prevented
preventing
control
controls
controlled
controlling
proof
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

- The session is 4 minutes 23.2 seconds.
- The only LLM endpoint on screen is local ollama at `127.0.0.1`.
- The scratch tests did not pass. That line stays.
- RAW, the run file, and the MCP jsonl are not on this machine. Their sha256 values are not in this commit. This commit is not a reproducible capture. No attestation exists.
- No face and no voice were recorded.

## Questions for owners

- Is 4 minutes 23.2 seconds the session that should be pinned?
- Who posts, to which network, and who signs off the caption text?
