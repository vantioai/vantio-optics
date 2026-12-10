# V426 fixes

This table is for the fresh capture on this branch. The pull request stays a draft.

| ID | What changed | Files | How verified |
| --- | --- | --- | --- |
| 1 | The note names a scratch directory outside this repo and says the shell's VANTIO_HOME was unset, so it was not `~/.vantio`. No username. | CAPTURE.md | `grep` for `/home/` and the account name in the social markdown: no hits |
| 2 | The note says the policy listed the server ids and the tool names, the on-screen mode was observe, and `tool_name` was stored because those names were listed. | CAPTURE.md | Wording scan in `test/social-optics-pin.test.js` |
| 3 | The clip does not put the jsonl row total on the catalog card. Cover 02 says `fs_read_text_file`, a name on that frame. The note says `tools 14` and `tools 1` are catalog sizes, and the jsonl `tools/call` count is 50. | both mp4 files, covers/02-*, CAPTURE.md | OCR of the clips and cover 02. Count of `tools/call` rows in the stored jsonl is 50 |
| 4 | The tools caption says "Names on the agent lines" and names `fs_read_text_file` and `tests_run_tests`. | both mp4 files, both srt files | OCR around 15s |
| 5 | The export line is covered on the clips and covers. The claim word is not in the hooks, captions, or CAPTURE.md outside the checklist fence. | both mp4 files, covers, CAPTURE.md, HOOKS.md | OCR samples; wording scan |
| 6 | The prompts sentence is covered on the clips and covers. | both mp4 files, all six covers | OCR samples: the sentence is absent; "Observed locally." remains |
| 7 | The program printed `finished without a passing test run`. The session mark file records that line. The run file and the MCP jsonl do not contain it. Both clips burn the sentence in from 19.800 to 24.600, labelled `Printed by the program in this session`. | both mp4 files, both srt files, CAPTURE.md | OCR at 20.4s and 23.8s reads the sentence. OCR at 19.2s does not. The checker requires the sentence, the label, and the end cue |
| 8 | The raw recording, the full run file, and the MCP jsonl are in the agent store `optics-pin-evidence/`. sha256 values are in CAPTURE.md. The exact x11grab command and the cut commands are in CAPTURE.md and in the store. No attestation exists, and the note says so. | CAPTURE.md, evidence store, evidence/run.json | `sha256sum` of the four files matches the table in CAPTURE.md |
| 9 | Hooks 1, 6, 7, 9, and 10 were rewritten for this capture. Each is a question and states 21 minutes 10.4 seconds. | HOOKS.md | Hook checks: 10 questions, new duration phrase |
| 10 | The checker uses the new duration phrase, still requires the clip within 0.05s of 24.6, rejects the added claim words, requires the program sentence on both srt files and in CAPTURE.md, and the test still rejects a "31 tool calls" caption against a count of 14. | scripts/check_social_copy.mjs, test/social-optics-pin.test.js | `node --test test/social-optics-pin.test.js` |
| 11 | The capture commits on this branch after the first one have no email trailer. Earlier commits were not rewritten. | commit messages | `git log -1 --format=%B` |
| 12 | Hook 1 has no speaker. CAPTURE.md says the clip has no voice and no face. | HOOKS.md, CAPTURE.md | Hook check. `ffprobe` shows no audio stream |
| 13 | ollama and MCP stay as the provider and the protocol on the terminal. No endorsement line. | CAPTURE.md, captions | OCR reads `provider: ollama` and the two server ids |
| 14 | The capture note does not name a font. | CAPTURE.md | `grep` for the previous font name: no hits |
| 15 | Both srt files match the burn-in cues, including the end cue that quotes the program sentence. | clip-9x16.srt, clip-1x1.srt | Cue text matches CAPTURE.md. The wording scan reads both files |
| 16 | The model id is not in the clips, covers, captions, hooks, or the capture note. | CAPTURE.md, HOOKS.md, media | `grep` and a byte search of the eight media files |
| 17 | The trace id and the pid are blurred wherever OCR found them on the clips and covers. The values are not repeated in the note. | both mp4 files, all six covers, CAPTURE.md | OCR of clip samples and all six covers |
| 18 | The redacted run file is in `evidence/run.json`. On-screen caption numbers 24, 22803, and 1270.4 match `total_calls`, `total_bytes`, and `duration_ms` 1270403. The 50 `tools/call` rows are counted from the stored jsonl. | evidence/run.json, CAPTURE.md | Python counts on the stored run file and jsonl; OCR at the end of the clip reads the caption |
