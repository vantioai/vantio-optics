# Optics intro — Instagram carousel

Status: **draft**. Do not post, schedule, or publish this.

Intended slot: Wednesday 9 December 2026, 9:00 AM ET.

Bio link for whoever posts it, not for the caption: https://www.npmjs.com/package/@vantio/cli

That URL is the npm badge target in `packages/vantio-cli/README.md` line 3. The caption ends with "Link in bio." and does not include the URL.

## Frame

Seven slides, 1080×1350 PNG. Near-black background (`#0B0C0E` into `#060608`). One accent, lime `#DFFF40`. Off-white type `#F6F5F0`. No photos, no illustrations of people, no logos of other companies.

Each slide's headline is one sentence. The same frame repeats around it: a lime index (`01 / 07`), a lime circle outline (a lens mark drawn for this series), a short lime bar, and the words `VANTIO OPTICS`.

Headlines are Cantarell ExtraBold. The install command is JetBrains Mono Bold, broken after `-g` so it stays one command and still reads at carousel size.

## Slides

### 1 — Hook

On-slide text: Where does your agent actually call?

Visual direction: Three lines, left aligned, vertically centered. "Where does your" and "agent actually" are off-white. "call?" is lime. Lots of empty dark space.

Image: `slide-01.png`

### 2 — What a supported call shows

On-slide text: Supported calls: host, path, status, bytes, and timing.

Visual direction: "Supported calls:" is the lime line, so the limit is the first thing you read. The field list is off-white underneath.

Image: `slide-02.png`

### 3 — What is not stored

On-slide text: No prompts. No completions.

Visual direction: Two short lines. The second line is lime.

Image: `slide-03.png`

### 4 — What Optics does

On-slide text: It only observes.

Visual direction: "It only" off-white, "observes." lime. The caption carries the longer line that it does not block, redact, or enforce.

Image: `slide-04.png`

### 5 — How you get it

On-slide text: Free. MIT licensed. No account. No API key.

Visual direction: Four stacked beats at one size. "Free." is lime.

Image: `slide-05.png`

### 6 — Install

On-slide text: `npm install -g @vantio/cli`

Visual direction: The whole command is lime monospace, split after `-g`. No second sentence on this slide. The run command stays in the caption.

Image: `slide-06.png`

### 7 — Call to action

On-slide text: See the calls. Link in bio.

Visual direction: "See the calls." off-white. "Link in bio." lime. "See the calls" means the recorded call metadata from slide 2, not the conversation from slide 3.

Image: `slide-07.png`

## Left off this draft

- The motto "Take the power back." Those words are not in this repo's README, docs, or LICENSE.
- The phrase "open source." The repo says MIT. The slide says "MIT licensed."
- `vantio export --otlp`. The manual disagrees on whether that command is in the published CLI this slide tells people to install. See `fact-check.md`.
- The unversioned `npx -y @vantio/optics-mcp`. The docs pin `@vantio/optics-mcp@0.1.2`. The caption names the read-only MCP server and the two editors, and does not print a command.

Alt text: `alt-text.txt`. Line-by-line sources: `fact-check.md`.
