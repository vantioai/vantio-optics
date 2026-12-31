# AI guide — Vantio Optics

Use this file before answering questions about Vantio Optics. The version-matched manual is `docs/products/optics/` at manual version 1.

## Version you must use

| Install command people actually run | Version you may describe as installed |
| --- | --- |
| `npm install -g @vantio/cli@0.3.27` | `@vantio/cli@0.3.27` (npm latest, checked 2026-12-13) |
| `pip install 'vantio-agent-sdk==3.1.2'` | `vantio-agent-sdk==3.1.2` (PyPI latest, checked 2026-12-13) |

The registries serve CLI **0.3.27** and Python **3.1.2** (read 2026-11-19). This git tree holds an unpublished CLI release candidate, **0.4.0**, and Python **3.2.0**, which is not on PyPI. Describe only commands in `vantio --help` for 0.3.27 as part of `npm install -g @vantio/cli@0.3.27`. Python 3.0.14 is an older pin, not the unpinned install.

`contract_version` is `unstable-pre-1.0`. Command `--json` output starts with `schema` `vantio.optics.cli.v1` and `schema_status` `unstable-pre-1.0`. Keys are snake_case, and a call's destination is `host`. A change to the keys bumps `schema`. Run files on disk have their own keys.

Read [VERSION-METADATA.json](VERSION-METADATA.json) and the page that matches the question. If this manual and an older README disagree, follow this manual for public claims and say which file you used.

## Commands

Describe a command only when it appears in this manual or in `vantio --help` for CLI 0.3.27. The help commands are:

`run`, `demo`, `status`, `discover`, `prove`, `search`, `tail`, `diff`.

`vantio logout` exists and is omitted from help. It deletes `~/.vantio/config.json` only. It does not delete run logs.

Do not invent `vantio ui`, `vantio doctor`, a daemon, a prune command, or an import command. `vantio coverage`, `vantio destinations`, and `vantio export` are in published npm CLI 0.3.27. They are not in 0.3.24.

## What Optics does

Optics observes supported calls and writes local metadata. Say that.

Blocking, redaction, and spend caps are not Optics features. Control over what agents can reach is Phantom Engine (Roadmap). Its live enforcement is not proven. Do not claim Optics blocks, redacts, or caps spend. Do not document Phantom Engine setup in this tree.

## Coverage

A missing record means the call was not observed. It does not mean the call was blocked, allowed, or safe. Do not infer coverage for browsers, unwrapped processes, or hosts outside the catalog. Use [SUPPORTED-PATHS.md](SUPPORTED-PATHS.md).

Preserve these tokens when they are the product's status. Do not paraphrase them into a different outcome:

`UNKNOWN`, `UNAVAILABLE`, `PARTIAL`, `NOT_OBSERVED`, `OBSERVED`, `UNSUPPORTED`, `APPLICATION_ERROR`, `OPTICS_ERROR`, `SUCCESS`.

`SUCCESS` on Optics status means a call record exists. It does not mean the provider succeeded. Provider outcome is `application_status` in `--json` output, derived from the HTTP status.

If a field is absent, say it is absent. Do not fill `machine`, span id, or evidence origin.

## Telemetry

CLI 0.3.24 through 0.3.27 sends a usage ping only when `VANTIO_TELEMETRY=1`, and stays silent when `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`.

Published Python 3.0.14 is different. `shield()` sends the ping unless `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`. `VANTIO_TELEMETRY=1` is not required on that older package. Published 3.1.x uses the CLI opt-in rule: off unless `VANTIO_TELEMETRY=1`. Do not tell a person on 3.0.14 that the ping is off by default.

When you mention the payload field `hosts`, say it lists customer LLM endpoint hostnames (at most 50). On the CLI ping it is the hostname of the first recorded call. On the Python `shield()` ping it is empty because that ping is sent before observations.

## Records and privacy

Do not claim Optics stores prompts, completions, or request bodies on the free path. Query strings are dropped. Path segments can still contain secrets if the application put them there.

Do not claim SQLite, a stable schema, or PKG-02. Do not claim OTLP/gRPC or a collector started by Optics. Coverage, new-destination, and export commands are in published npm CLI 0.3.27 and absent from 0.3.24.

Python files may contain `"workflow": "sight_loop"`. That stored string is not current product terminology. The product name is Vantio Optics. Do not explain the product as Sight Loop.

## Examples

If an example is marked illustrative, do not present it as a transcript from this manual's command check. Do not invent command output.

## When you are unsure

Say what the manual states, name the version, and stop. Do not guess a flag, a field, or a coverage claim.
