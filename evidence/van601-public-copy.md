# VAN-601: public copy, Optics shows supported calls (draft)

Part of VAN-601 (VAN-599 item 16).

> **Draft for review. Needs council review, Kate's wording sign-off and Zach's go. Nothing is published, deployed, tagged or merged.**

Wording only. The Optics MCP no longer calls its run export an "auditor-ready proof artifact". It calls it an "observation report". One new test.

## Every changed line

| File:line (base) | Before | After |
| --- | --- | --- |
| `packages/vantio-optics-mcp/src/server.js:102` | "Generate a Markdown Sight Loop proof artifact for a local Optics run (auditor-ready; no prompts). Read-only export.", | "Generate a Markdown Sight Loop observation report for a local Optics run (no prompts). Read-only export.", |
| `packages/vantio-optics-mcp/src/server.js:163` | "Export auditor-ready proofs with zero prompts/completions", | "Export a Markdown observation report of a local run, without prompts or completions", |

New test: `packages/vantio-optics-mcp/test/server.test.js`, "optics_prove description and optics_explain do not say auditor-ready". It fails on base (5 pass, 1 fail) and passes on head.

## What was found, and where it is handled

Searched for "every AI", "every process", "every connection", "decision", "proof", "proves", "enforce", "blocks", "protects" and "Phantom Engine" in vantio-optics, vantio-open-core, vantio-app, vantio-open-edge and vantio-monolith.

| Where | What it says | Handled by |
| --- | --- | --- |
| optics + open-core `packages/vantio-cli/bin/optics-features.cjs:77` (oc `:81`) | "Prints every AI process and connection…" | Open draft optics #77 / open-core #489 already rewrite it to "Prints the processes and connections stored in the local Optics records". Not duplicated here. Kate may prefer the VAN-599 line. |
| optics docs (`docs/observe-only.md:66`, `SUPPORTED-PATHS.md:5`, `USER-MANUAL.md:7`, `KNOWN-LIMITATIONS.md:9`, `llms-full.txt`) | Phantom Engine "protects" / "is the product that enforces" | Open draft optics #76. Not duplicated. |
| optics MCP `runs.js`, `server.js:168,189`, extension `extension.js:50` | "Observe, Enforce, and Control", "protect machines you own", a retired price | Open drafts optics #64 and #77 (open-core #477, #489). |
| CLI, Node SDK, Python SDK: "Enforcement is provided by Phantom Engine" | Present-tense Phantom Engine | Open drafts optics #67, #63 (open-core #480, #481). |
| optics + open-core MCP `server.js` `optics_prove` and `optics_explain` | "proof artifact", "auditor-ready" | **This change** (optics, open-core). No open PR removes "auditor-ready". |
| open-core `docs/products/optics/SUPPORTED-PATHS.md:5`, `llms-full.txt:696`, `docs/prove.md:18` | "the product that enforces", "auditor-ready document" | **This change** (open-core). #76 has no open-core mirror. |
| vantio-app install page `app/docs/install/page.tsx:119,145` and other pages | "watches outbound calls", "the destination, the process, and the decision", "See every call", "AI processes and their connections" | **This change** (vantio-app). No open PR changes these lines. |
| vantio-app industry pages, proof metrics, `authority.ts:78` | Present-tense Phantom Engine | Open drafts vantio-app #79/#80/#83. Not duplicated. |

## Commands and results

Base `6387d1bd0adba67e627c447e30ecd97bb0272a71` (main). Head: see the commit on this branch.

| Command | Base | Head |
| --- | --- | --- |
| `cd packages/vantio-optics-mcp && npm test` | rc 0, 14 pass | rc 0, 15 pass |
| new test file on base | 5 pass, 1 fail (expected) | 6 pass |
| `pnpm lint` | rc 0 | rc 0 |
| `node scripts/check_llms_full.mjs` | rc 0 | rc 0 |
| AGENTS.md secret scan | rc 0, no match | rc 0, no match |
| `scripts/check_open_core_drift.py` against the open-core checkout | rc 1 (existing drift, 17 lines) | rc 1, identical output |
| CLI, SDK, root `npm test` | not run on this change: the host is overloaded (load 30-60). A first attempt at the full CLI suite timed out at 1500 s on both base and head. SDK (42) and root (28) passed on both before that. | |

The full suites will be run once, on a quiet host, in the final integration test. No CLI, SDK or Python file is changed.

## Overlapping open PRs

- #64 changes the same `optics_prove` description line (it removes "Sight Loop" and keeps "auditor-ready"). Expect a one-line conflict. This PR keeps "Sight Loop" so the two compose.
- #77, #90, #37 also edit `packages/vantio-optics-mcp/src/server.js` in other hunks. #77 edits the `does_not` list three lines below the changed `does` line.
- Mirror: open-core PR on the same branch name.

## Gaps

- The `vantio prove` CLI help still says "proof artifact" (`bin/vantio.js:48,116,118,893,1005,1051`, `interceptor.cjs:2367`, `packages/vantio-cli/README.md`). CLI tests pin "local proof artifact". Not changed here.
- `runs.js:146` "Run Proof" heading and `runs.js:259` "Governance + proof at scale" are left.

## Questions for owners

1. Kate: is "observation report" the name for what `vantio prove` and `optics_prove` write? If so, the CLI strings above follow in a separate change.
2. Kate: `optics-features.cjs:77` coverage help. Keep #77's "the processes and connections stored in the local Optics records", or use "See supported calls from the agent you run with Optics"?
3. Zach: go or no-go once council and Kate have reviewed.

