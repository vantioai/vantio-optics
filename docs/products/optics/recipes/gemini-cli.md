# Optics recipe: Gemini CLI

> **Roadmap.** This recipe has a smoke test, `packages/vantio-cli/test/recipe-gemini-cli.test.js`, that has not run in CI yet. The test runs a stand-in Node script installed the way npm installs a package bin, against a local stub server. Gemini CLI itself was not installed or run for this page. This page is a Roadmap note, not a claim that Optics supports this agent.

## Command

```bash
vantio run gemini
```

This needs the `vantio run` change in vantio-optics #106. That change is not in a published release yet. With it, `vantio run` reads the first line of `gemini`, sees that it is a Node script, and loads the interceptor exactly as `vantio run node <script>` would.

Fallback, for a CLI without that change, or if you want to be explicit:

```bash
vantio run node "$(command -v gemini)"
```

Without that change, `vantio run gemini` runs but does not load the interceptor.

Check that `gemini` is a Node script. This should print a line that ends in `node`:

```bash
head -1 "$(readlink -f "$(command -v gemini)")"
```

## What Optics records

- One row per call to a host in the catalog. `generativelanguage.googleapis.com` (the Gemini API) is in the catalog, and so are the Google Vertex AI host patterns.
- For each row: host, method, path without the query string, HTTP status, duration, request size when the body is a string or buffer, and response size when the response declares it. An API key sent as `?key=` is not kept, because the query string is dropped.
- MCP servers that Gemini CLI starts over stdio: one line per JSON-RPC message in `~/.vantio/mcp-observations.jsonl`, with the transport, direction, server id, and method name. Tool arguments and results are not kept.
- On Linux, connections from the process tree to addresses that are not loopback, as `proc_socket` rows (IP address and port only).

The smoke test checks: three POSTs give three rows with host, method, path, status 200, and duration, and `summary.total_calls` is 3; one stdio MCP `tools/call` gives an observation; the value sent in `?key=`, the prompt text, and the MCP argument appear in no file under `~/.vantio`.

## What Optics does not record

- Prompts, completions, request and response bodies, request headers, and API keys. Never.
- Calls to hosts outside the catalog and outside `VANTIO_EXTRA_LLM_HOSTS`, apart from `proc_socket` rows on Linux.
- Which files Gemini CLI read or which commands it ran.

Not verified: which host Gemini CLI uses when you sign in with a Google account instead of an API key. If that host is not in the catalog, those calls get no in-process row. Find the host in a `proc_socket` row or in your network logs, then add it to `VANTIO_EXTRA_LLM_HOSTS`.

## Pointing Gemini CLI at a different base URL

Not verified: which setting changes Gemini CLI's base URL. If you route it through a gateway or proxy, add that host:

```bash
VANTIO_EXTRA_LLM_HOSTS=llm-gateway.internal.example vantio run node "$(command -v gemini)"
```

## If the run shows 0 calls

If your `vantio` does not have the change in vantio-optics #106, use the fallback `vantio run node "$(command -v gemini)"`. Check that the host it calls is in the catalog or in `VANTIO_EXTRA_LLM_HOSTS`. A Google sign-in may use a host outside the catalog (see above).
