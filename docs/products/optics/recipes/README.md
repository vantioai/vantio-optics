# Optics recipes for coding agents

> **Roadmap.** Every page in this folder is labelled Roadmap. Each page has a smoke test in `packages/vantio-cli/test/recipe-*.test.js`, and those tests have not run in CI yet. The smoke tests run a small stand-in program with the same runtime and launch shape as the agent against a local stub server. The real agents were not installed or run for these pages.

This folder shows how to start a coding agent under `vantio run` so Optics records what the agent sends: destination, process, size, and timing. Optics observes. It does not block, change, or approve a call. Prompts, completions, and request bodies are never recorded.

## Start here: Claude Code

[claude-code.md](claude-code.md) is the main recipe. The command is the one you would type anyway:

```bash
vantio run claude
```

Its smoke test runs that command, by name from `PATH`, with a stand-in for an npm-installed `claude`. Claude Code itself was not run.

## Other agents: Roadmap notes

The pages below are untested Roadmap notes. They are not a list of supported agents and they do not promise that Optics works with these agents. Each one says what the code should do for that agent's runtime, and has a smoke test with a stand-in program only.

| Agent | Runtime | How Optics attaches | Page |
| --- | --- | --- | --- |
| Gemini CLI | Node (npm install) | `NODE_OPTIONS --require` interceptor | [gemini-cli.md](gemini-cli.md) |
| Codex CLI | Native binary started by a Node launcher | `/proc` socket sampling, Linux only | [codex.md](codex.md) |
| Aider | Python | `sitecustomize` on `PYTHONPATH`, needs `vantio-agent-sdk` | [aider.md](aider.md) |
| OpenHands | Python, often in Docker | `sitecustomize` on `PYTHONPATH`; a container is not covered | [openhands.md](openhands.md) |

## How `vantio run` chooses what to attach

`vantio run` looks at the program you give it.

- `node`, `npx`, `tsx`, or `ts-node`: it adds the Node interceptor to `NODE_OPTIONS` with `--require`, and MCP awareness with `--import`. Node child processes inherit `NODE_OPTIONS`.
- `python`, `python3`, `py`, or `python3.N`: it puts a `sitecustomize.py` on `PYTHONPATH`. That file records calls only when `vantio-agent-sdk` is installed for that interpreter.
- A script found on `PATH` whose first line names `node` or `python`, such as an npm bin or a pip console script: the same as the two cases above. This needs the change in vantio-optics #106, which is not in a published release yet. Without it, such a script falls into the next case.
- Anything else, such as a native binary or a shell script: nothing is loaded into the program. On Linux, `vantio run` samples the sockets of the program and its children from `/proc` every 20 ms.

With that change, `vantio run claude` is the same as `vantio run node "$(command -v claude)"`. Each page gives the explicit form as a fallback.

## Two kinds of row

| Row | Comes from | Has |
| --- | --- | --- |
| In-process | Node interceptor or Python SDK | Host, method, path without the query string, status, duration, request and response size where the client exposes them. One row per call. |
| `mediation: "proc_socket"` | `/proc` sampling, Linux only | IP address (or a name from `/etc/hosts`), port, process id, and program name. One row per destination per run. No method, path, status, size, or duration. |

`/proc` sampling skips loopback addresses (`127.0.0.1`, `::1`). It can miss a connection that opens and closes between two samples.

In-process rows are written only for hosts in the catalog in [SUPPORTED-PATHS.md](../SUPPORTED-PATHS.md), plus hosts you add with `VANTIO_EXTRA_LLM_HOSTS`. If you point an agent at a proxy or gateway, add that host:

```bash
VANTIO_EXTRA_LLM_HOSTS=llm-gateway.internal.example vantio run node "$(command -v claude)"
```

## Reading the record

```bash
vantio tail
vantio search <host>
```

`vantio run` prints the run's trace id when it starts. The record is `~/.vantio/runs/<trace_id>.json`. MCP observations are in `~/.vantio/mcp-observations.jsonl`.

A call that has no row was not observed. That does not mean it was blocked or that it did not happen.
