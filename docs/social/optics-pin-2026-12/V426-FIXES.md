# V426 fixes

This table is for the fresh capture on this branch. The pull request stays a draft.

| ID | What changed | Files | How verified |
| --- | --- | --- | --- |
| 1 | The note names a scratch directory outside this repo and says the shell's VANTIO_HOME was unset, so it was not `~/.vantio`. No username. | CAPTURE.md | `grep` for `/home/` and the account name in the social markdown: no hits |
| 2 | The note says the jsonl stores `server_id` and `tool_name`, and every call action in `evidence/run.json` is `OBSERVED`. It does not say a mode line is on the clips. | CAPTURE.md | Wording scan in `test/social-optics-pin.test.js` |
| 3 | The clip does not put 50 on the agent-line card. Cover 02 says `tests_run_tests`, the tool line on that still. Catalog sizes 14 and 1 are lines in the session mark file. The jsonl `tools/call` count is 50. | both mp4 files, covers/02-*, CAPTURE.md, evidence/mcp-observations.jsonl | OCR of cover 02. The checker recounts the jsonl |
| 4 | The tools caption says "Names on the agent lines" and names `fs_read_text_file` and `tests_run_tests`. | both mp4 files, both srt files | OCR around 15s |
| 5 | The export line is covered on the clips and covers. The claim word is not in the hooks, captions, or CAPTURE.md outside the checklist fence. | both mp4 files, covers, CAPTURE.md, HOOKS.md | OCR samples; wording scan |
| 6 | The prompts sentence is covered on the clips and covers. | both mp4 files, all six covers | OCR samples: the sentence is absent; "Observed locally." remains |
| 7 | The end cue names the session mark file and quotes `finished without a passing test run`. That file is `evidence/session-marks.txt`. The terminal on the end card does not show the sentence. | both mp4 files, both srt files, evidence/session-marks.txt | OCR at 20.2s and 24.4s. The checker reads the mark file |
| 8 | The redacted jsonl, the mark file, the filter scripts, and the burn command are in `evidence/`, with sha256 values in CAPTURE.md. The raw recording is not in git. No attestation exists. | CAPTURE.md, evidence/ | The checker requires each sha256 |
| 9 | Hooks 1, 6, 7, 9, and 10 were rewritten for this capture. Each is a question and states 21 minutes 10.4 seconds. | HOOKS.md | Hook checks: 10 questions, new duration phrase |
| 10 | The checker uses the new duration phrase, still requires the clip within 0.05s of 24.6, rejects the added claim words, requires the program sentence on both srt files and in CAPTURE.md, and the test still rejects a "31 tool calls" caption against a count of 14. | scripts/check_social_copy.mjs, test/social-optics-pin.test.js | `node --test test/social-optics-pin.test.js` |
| 11 | The capture commits on this branch after the first one have no email trailer. Earlier commits were not rewritten. | commit messages | `git log -1 --format=%B` |
| 12 | Hook 1 has no speaker. CAPTURE.md says the clip has no voice and no face. | HOOKS.md, CAPTURE.md | Hook check. `ffprobe` shows no audio stream |
| 13 | ollama and MCP stay as the provider and the protocol on the terminal. No endorsement line. | CAPTURE.md, captions | OCR reads `provider: ollama` and the two server ids |
| 14 | The capture note does not name a font. | CAPTURE.md | `grep` for the previous font name: no hits |
| 15 | Both srt files match the burn-in cues, including the end cue that quotes the program sentence. | clip-9x16.srt, clip-1x1.srt | Cue text matches CAPTURE.md. The wording scan reads both files |
| 16 | The model id is not in the clips, covers, captions, hooks, or the capture note. | CAPTURE.md, HOOKS.md, media | `grep` and a byte search of the eight media files |
| 17 | The trace id and the pid are blurred wherever OCR found them on the clips and covers. The values are not repeated in the note. | both mp4 files, all six covers, CAPTURE.md | OCR of clip samples and all six covers |
| 18 | `evidence/run.json` has no `system_hostname`. The end caption says the numbers are from the run file. 24, 22803, and 1270403 match the file. The 50 `tools/call` rows are counted from `evidence/mcp-observations.jsonl`. | evidence/run.json, evidence/mcp-observations.jsonl, both mp4 files | The checker reads both files. OCR at 20.2s reads the run-file label |
