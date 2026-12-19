# Capture

True duration: **21 minutes 10.4 seconds**. The run file field `duration_ms` is 1270403. That is 1270.403 seconds, shown as 1270.4 seconds.

The clip has no voice and no face. Hook 1 in HOOKS.md has no speaker, because the clip has neither.

## How it was captured

Optics was this repo's CLI, version 0.3.27. The on-screen command was `vantio run --summary node coding-agent.mjs`.

The session was a local coding program in a scratch directory outside this repo. It called the local ollama provider at `127.0.0.1`, `POST /api/chat`. The model id is not in this note, because it is not on the frames.

Two stdio MCP servers were on screen. Their ids are `mcp-server-filesystem` and `test-runner-mcp.mjs`. The words ollama and MCP are the provider name and the protocol name printed on the terminal.

The vendored jsonl stores `server_id` and `tool_name` on each client-to-server `tools/call` row. Every call `action` in `evidence/run.json` is `OBSERVED`. The clips do not show a mode line.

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

The cut times are positions on the desktop recording. `duration_ms` is the run file clock. The last cut starts at 1273.0 on the recording clock. That position is not a run-file offset. Cover 03 is taken at recording position 1275. That position is not a run-file offset.

```
ffmpeg -y -f concat -safe 0 -i list.txt -c copy CAT.mp4
ffmpeg -y -i CAT.mp4 -filter_complex_script cap.txt -map [out] -an -c:v libx264 -preset veryfast -crf 18 -threads 2 -pix_fmt yuv420p -movflags +faststart OUT.mp4
```

The segment filters are `evidence/cap-916.txt` and `evidence/cap-11.txt`. The caption text they name is in `evidence/captions/`. After those captions, each frame was passed through the redaction pass that blurs the pid and covers the prompts sentence and the export line.

The end card is a second pass. `evidence/failed-test-burn.txt` is the command. `evidence/end-916.txt` and `evidence/end-11.txt` are the filters. Frame 725 is the last terminal frame. From 24.200 seconds, both clips hold that frame. The landscape picture that followed it is not in the clip. Each output keeps 738 frames and 24.600 seconds.

The shell's VANTIO_HOME, which was not `~/.vantio`, was unset, so the writer and the local reader used the same default directory. `vantio discover` was not shown on the recording.

The session mark file records `finished without a passing test run`. The terminal on the end card does not show that line. It shows model calls 23 and 24. The burn-in names the session mark file. The run file and the jsonl do not contain that sentence. The summary covers do not carry this cue. The mark file also has the line `ended after model call 24`. The clip does not show that line. The mark file writes two underscores after the prefix. The terminal prints one. The pin keeps the terminal spelling.

## Evidence hashes

These files are in this folder. The sha256 values are of these bytes.

| File | sha256 |
| --- | --- |
| evidence/run.json | `1ccd77f97b95f996a4f7453b12cfdb1d31e8806db60694142cc7426ba99a8ca7` |
| evidence/mcp-observations.jsonl | `25a3b5c0a5817e576f3af64650b7eecf0afd77b696ef9d9baa96bdc2c9a35efd` |
| evidence/session-marks.txt | `96d56969dc4a5f73973eb28a9bb031d470a9c48df202529202f952dd83a723e0` |
| evidence/cap-916.txt | `1f6c763c84d3f1cb69177693966d8b0c88ed614b170f8b7eb580c2cfa4a5375e` |
| evidence/cap-11.txt | `d09de1191781bb8da61152c53d517376199358bbdf8bfa6c41bc171a5274688d` |
| evidence/end-916.txt | `155ed7deb5cbd4046947aa8008c889651a9f433874534ddbf59a84af4f85859f` |
| evidence/end-11.txt | `6e521a1db34d1350b9f737e2bee6a93af91a55b8783191e2d800307c29d539c5` |
| evidence/failed-test-burn.txt | `d2007e7ecd472fc1b3aa5f85f36e0849494315749eec48f296017a996f29798e` |
| evidence/captions/a1.txt | `0c7f70185930b5c121acab8c361c9441647c885abb158062f71df8e522fd49f0` |
| evidence/captions/a2.txt | `62dd14f26ffd3ccaeba21255a2ad860d29a2f57f15b9df1bc7914a5f53a15672` |
| evidence/captions/b1.txt | `99e08fba1f33df1871f72e23f3a1c86e78502b53e4e380635d39eb7f59069b25` |
| evidence/captions/b2.txt | `ebdf27ceff43a61b3ef3350a312430adc7af9a6ddfd7b835c7f07dca4ae85691` |
| evidence/captions/c1.txt | `fd99194a04e27eb59c3ddd32401b9ef9954ffb18741d73d74aea05f11fc332f5` |
| evidence/captions/c2.txt | `8ddb03dace188f838c1d3595f4314414d037955c4cc53f66e744664c46907772` |
| evidence/captions/mark1.txt | `5b64ded301f915dab61271d631f47ef95afcf6f0ee6a1e8ec093a83e4878902f` |
| evidence/captions/mark2.txt | `b3907df8e1150733289401617f9c0e488897e4ca61725eae43bcf325b01683ed` |
| evidence/captions/sum1.txt | `5c4abeb6724d07b76122cbc410c62c3f30b8fadead7ddcf3edf5cc4d2d026d3d` |
| evidence/captions/sum2.txt | `719e5c04ce3498a674a39e80bce3bbfe9422c08641c372cec84f2c38d50e3c4e` |
| evidence/captions/sum3.txt | `58dee89260167a1bf9331d06e562d2dfc087041661e297328d1ee9cbb1f67160` |

The raw recording is not in this tree. It is not a public asset and it is not to be published. Capturer's report, not a check reopened on the file: sampled frames showed a readable pid line and the prompts sentence, and those frames did not show a trace id line.

`evidence/run.json` has no path, username, trace id, pid, prompt, or completion text. It has no `system_hostname` field. `evidence/mcp-observations.jsonl` keeps `method` and `tool_name`. It drops the decision field and the argument shape. `evidence/session-marks.txt` is the session mark file.

No attestation exists. This note is not an attestation.

## Counts from the files

Run file summary:

| Field | Value |
| --- | --- |
| total_calls | 24 |
| total_bytes | 22803 |
| hosts | 127.0.0.1 |
| providers | ollama |
| duration_ms | 1270403 |

Every call in the run file is `POST /api/chat` to `127.0.0.1`, provider `ollama`, HTTP status 200, `action` `OBSERVED`. The per-call durations and byte counts are in `evidence/run.json`.

The caption `22,803` is `summary.total_bytes`. It is the sum of the call `bytes` fields. It is not the sum of `request_bytes`. The sum of `request_bytes` is 817753. The terminal summary lines rendered below the visible desktop, so the end caption carries those run-file fields and says they are from the run file.

The summary prints one address on `hosts`. The caption digit "1 host" is that one address.

MCP jsonl, client-to-server `tools/call` rows: 50. All of them have `tool_name`.

| Server id | Tool name | Rows |
| --- | --- | --- |
| mcp-server-filesystem | read_text_file | 23 |
| test-runner-mcp.mjs | run_tests | 17 |
| mcp-server-filesystem | edit_file | 7 |
| mcp-server-filesystem | write_file | 2 |
| mcp-server-filesystem | create_directory | 1 |

Other client-to-server rows:

| Server id | Method | Rows |
| --- | --- | --- |
| mcp-server-filesystem | initialize | 1 |
| mcp-server-filesystem | notifications/initialized | 1 |
| mcp-server-filesystem | tools/list | 1 |
| test-runner-mcp.mjs | initialize | 1 |
| test-runner-mcp.mjs | notifications/initialized | 1 |
| test-runner-mcp.mjs | tools/list | 1 |

The opening frames do not print catalog sizes. The session mark file records `mcp mcp-server-filesystem tools 14` and `mcp test-runner-mcp.mjs tools 1`. Each server has one client-to-server `tools/list` row. Those rows do not include a catalog size. The clip does not put 50 on the card that shows the agent-line names.

## Clips and covers

`clip-9x16.mp4` is 1080x1920, H.264, 24.6 seconds. `clip-1x1.mp4` is 1080x1080, H.264, 24.6 seconds. `clip-9x16.srt` and `clip-1x1.srt` use the same five cues. No music. No voice.

Caption lines, in order:

- 21 min 10.4 sec. One LLM endpoint.
- 127.0.0.1 POST /api/chat ollama
- Two MCP servers on this session
- mcp-server-filesystem and test-runner-mcp.mjs
- Names on the agent lines
- fs_read_text_file, tests_run_tests
- From the run file
- 24 LLM calls. 22,803 bytes. 1270.4s
- 1 host. 2 MCP servers.
- Session mark file:
- finished without a passing test run

Cover overlays, taken from the same raw recording:

| Files | Raw time | Overlay |
| --- | --- | --- |
| covers/01-endpoint-9x16.png, covers/01-endpoint-1x1.png | 100s | 1 LLM endpoint |
| covers/02-tools-9x16.png, covers/02-tools-1x1.png | 668s | tests_run_tests |
| covers/03-summary-9x16.png, covers/03-summary-1x1.png | 1275s | 1270.4 seconds |

The cover 02 overlay is the tool line on that still.

## Redactions

The pid is blurred on both clips and on the covers. The value is not repeated here.

The prompts sentence and the export line are covered on the clips.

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
- The scratch tests had not passed. The burn-in quotes the session mark file. The terminal on the end card does not show that sentence.
- The terminal summary lines rendered below the visible desktop.
- The raw recording is not in this tree and is not to be published.
- No attestation exists.
- No face and no voice were recorded.
- Local test results are not a GitHub Actions run.

## Questions for owners

- Is 21 minutes 10.4 seconds the session that should be pinned?
- Who posts, to which network, and who signs off the caption text?
