# Optics recipe: Codex CLI

> **Roadmap.** This recipe has a smoke test, `packages/vantio-cli/test/recipe-codex.test.js`, that has not run in CI yet. The test runs a stand-in with the same launch shape (a Node bin script that starts a native binary, here `curl`) against a local stub server. Codex CLI itself was not installed or run for this page. This page is a Roadmap note, not a claim that Optics supports this agent.

Codex CLI is a native (Rust) binary. The npm package starts it from a small Node launcher script. Optics has no in-process hook for a native binary. On Linux, `vantio run` samples the program's sockets from `/proc`. On macOS and Windows, Optics records nothing for Codex CLI.

## Command

```bash
vantio run codex
```

Arguments after `codex` go to Codex CLI. Linux only.

`vantio run node "$(command -v codex)"` gives no more detail. The interceptor loads into the Node launcher, but the native binary does not use Node's network stack. With the change in vantio-optics #106 (not in a published release yet), `vantio run codex` does the same thing, because the npm `codex` command is a Node script. The rows for the native binary are the same either way.

## What Optics records

Only on Linux, from `/proc`, every 20 ms, for the program and all its child processes:

- One row per destination per run, with `mediation: "proc_socket"`.
- The destination is an IP address. It is a hostname only when `/etc/hosts` names that address. Optics does not do DNS lookups.
- The port, process id, parent process id, and program name of the process that held the socket.
- The list of processes in the tree (`processes` in the run record), which includes MCP servers and commands Codex CLI started, if they were alive during a sample.

The smoke test checks: two requests from two `curl` processes to the same address give one row, with the stub's address and port and program `curl`, and `method`, `path`, `status`, `request_bytes`, and `duration_ms` all `null`; the run record lists `codex` and `curl` as processes; the request body appears in no file under `~/.vantio`.

## What Optics does not record

- Prompts, completions, bodies, headers, and API keys. Never.
- Method, path, status, sizes, timing, or a count of calls. A `proc_socket` row says the program connected to an address, not how many requests it sent.
- Connections to loopback addresses (`127.0.0.1`, `::1`). A local model server or local proxy is not recorded this way.
- Connections that open and close between two samples.
- MCP messages. MCP awareness loads only into Node and Python programs started as `node …` or `python …`.

## Pointing Codex CLI at a different base URL

Not verified: which Codex CLI setting or environment variable sets the provider base URL. Whatever you set, the `proc_socket` row shows the address it connected to. `VANTIO_EXTRA_LLM_HOSTS` has no effect here, because no in-process hook is loaded.

## If the run shows 0 calls

Check that you are on Linux, that the provider address is not loopback, and that the program kept a connection open for more than a few milliseconds. A provider behind a local proxy on `127.0.0.1` gives 0 rows. The smoke test shows that case.
