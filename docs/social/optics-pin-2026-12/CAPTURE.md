# Capture

True duration: **21 minutes 10.4 seconds**. The run file field `duration_ms` is 1270403, which is 1270.4 seconds.

The clip has no voice and no face. Hook 1 in HOOKS.md has no speaker, because the clip has neither.

## How it was captured

Optics was this repo's CLI, version 0.3.27. The on-screen command was `vantio run --summary node coding-agent.mjs`.

The session was a local coding program in a scratch directory outside this repo. It called the local ollama provider at `127.0.0.1`, `POST /api/chat`. The model id is not in this note, because it is not on the frames.

Two stdio MCP servers were on screen. Their ids are `mcp-server-filesystem` and `test-runner-mcp.mjs`. The words ollama and MCP are the provider name and the protocol name printed on the terminal.

A policy file listed those server ids and the tool names. The on-screen mode was `observe`. `tool_name` was stored because those names were listed.

The desktop recording command was:

```
ffmpeg -y -f x11grab -video_size 1920x1200 -framerate 10 -draw_mouse 0 -i :1.0 -c:v libx264 -preset veryfast -crf 18 -pix_fmt yuv420p /tmp/optics-raw.mp4
```

Each cut segment used one of these, with `START` and `DUR` from the list below:

```
ffmpeg -y -ss START -t DUR -i /tmp/optics-raw.mp4 -vf crop=1680:1160:8:32,scale=1080:746:flags=lanczos,setsar=1,fps=30,format=yuv420p,pad=1080:1920:0:500:0x101418 -an -c:v libx264 -preset veryfast -crf 18 -threads 2 -pix_fmt yuv420p SEG916.mp4
ffmpeg -y -ss START -t DUR -i /tmp/optics-raw.mp4 -vf crop=1680:1160:8:32,scale=980:676:flags=lanczos,setsar=1,fps=30,format=yuv420p,pad=1080:1080:50:190:0x101418 -an -c:v libx264 -preset veryfast -crf 18 -threads 2 -pix_fmt yuv420p SEG11.mp4
```

`START/DUR` pairs: `98.0/6.2`, `213.4/6.6`, `667.5/7.0`, `1273.0/4.8`.

```
ffmpeg -y -f concat -safe 0 -i list.txt -c copy CAT.mp4
ffmpeg -y -i CAT.mp4 -filter_complex_script cap.txt -map [out] -an -c:v libx264 -preset veryfast -crf 18 -threads 2 -pix_fmt yuv420p -movflags +faststart OUT.mp4
```

The same filter scripts are in the evidence store as `cap-916.txt` and `cap-11.txt`. After the captions, each frame was passed through the redaction pass that blurs the trace id and the pid and covers the prompts sentence and the export line.

The shell's VANTIO_HOME, which was not `~/.vantio`, was unset, so the writer and the local reader used the same default directory. `vantio discover` was not shown on the recording.

The program printed `finished without a passing test run`. Its stdout line was that sentence with an `[agent]` prefix. The session mark file in the evidence store records the same sentence on the line `1796909959515 finished without a passing test run`. The run file and the MCP jsonl do not contain that sentence. Both clips burn in the sentence from 19.800 to 24.600, labelled `Printed by the program in this session`. The tests had not passed. The terminal row itself stayed below the visible desktop. The summary covers were not re-cut, so they do not carry this cue.

## Evidence hashes

Copies of the raw recording, the full run file, and the MCP jsonl are in the agent store at `optics-pin-evidence/` (off this tree). The redacted run file in this folder has no path, username, trace id, pid, prompt, or completion text.

| File | sha256 |
| --- | --- |
| raw recording | `63c24d98048003e83759f000000585eff9b8f7fd48ecb2159ed11e52f198ea19` |
| run file | `a65bd281b640229238492fdd913cb2cf4567b5c32657874e48d56014c690da39` |
| MCP jsonl | `9ab59adf1f31307a01338dda3872be3962fefba06161bd1e4a1108ce429eed2e` |
| evidence/run.json | `22955aa8bceca7b2d7f7e42496dc17f6f4c8f5c8974dd09a89b20b0d87663884` |
| session mark file | `96d56969dc4a5f73973eb28a9bb031d470a9c48df202529202f952dd83a723e0` |

No attestation exists. The store copy is the retained input. This note is not an attestation.

## Counts from the files

Run file summary:

| Field | Value |
| --- | --- |
| total_calls | 24 |
| total_bytes | 22803 |
| hosts | 127.0.0.1 |
| providers | ollama |
| duration_ms | 1270403 |

Every call in the run file is `POST /api/chat` to `127.0.0.1`, provider `ollama`, HTTP status 200. The per-call durations and byte counts are in `evidence/run.json`.

The summary prints one address on `hosts`. The caption digit "1 host" is that one address.

MCP jsonl, client to server, `tools/call` rows: **50**. All of them have `tool_name`.

| Server id | Tool name | Rows |
| --- | --- | --- |
| mcp-server-filesystem | read_text_file | 23 |
| test-runner-mcp.mjs | run_tests | 17 |
| mcp-server-filesystem | edit_file | 7 |
| mcp-server-filesystem | write_file | 2 |
| mcp-server-filesystem | create_directory | 1 |

Other client-to-server rows: one `initialize`, one `notifications/initialized`, and one `tools/list` for each of the two server ids.

The opening frames print `tools 14` and `tools 1`. Those are catalog sizes from the program, not a row count in the run file. The clip does not put 50 on the card that shows those catalog lines.

## Clips and covers

`clip-9x16.mp4` is 1080x1920, H.264, 24.6 seconds. `clip-1x1.mp4` is 1080x1080, H.264, 24.6 seconds. `clip-9x16.srt` and `clip-1x1.srt` use the same five cues. No music. No voice.

The failed-test cue was drawn onto the finished clips. There was no new recording. The exact command is in the evidence store as `failed-test-burn.txt`. Each output keeps 738 frames and 24.600 seconds.

Caption lines, in order:

- 21 min 10.4 sec. One LLM endpoint.
- 127.0.0.1 POST /api/chat ollama
- Two MCP servers on this session
- mcp-server-filesystem and test-runner-mcp.mjs
- Names on the agent lines
- fs_read_text_file, tests_run_tests
- 24 LLM calls. 22,803 bytes. 1270.4s
- 1 host. 2 MCP servers.
- Printed by the program in this session
- finished without a passing test run

Cover overlays, taken from the same raw recording:

| Files | Raw time | Overlay |
| --- | --- | --- |
| covers/01-endpoint-9x16.png, covers/01-endpoint-1x1.png | 100s | 1 LLM endpoint |
| covers/02-tools-9x16.png, covers/02-tools-1x1.png | 668s | fs_read_text_file |
| covers/03-summary-9x16.png, covers/03-summary-1x1.png | 1275s | 1270.4 seconds |

## Redactions

The trace id and the pid are blurred on both clips and on the covers. Those values are not repeated here.

The prompts sentence and the export line are covered. The program's closing line says it ended after the last model call.

## Wording self-check

Captions, cover lines, hooks, and the srt cues were checked against the terms in the fence below. Those terms do not appear outside the fence.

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

- The session is 21 minutes 10.4 seconds.
- The only LLM endpoint is local ollama at `127.0.0.1`.
- The scratch tests had not passed. The burn-in quotes the program sentence. The terminal row itself stayed below the visible desktop.
- The terminal summary lines rendered below the visible desktop, so the clip caption carries `total_calls`, `total_bytes`, and `duration_ms` from the run file.
- No attestation exists.
- No face and no voice were recorded.

## Questions for owners

- Is 21 minutes 10.4 seconds the session that should be pinned?
- Who posts, to which network, and who signs off the caption text?
