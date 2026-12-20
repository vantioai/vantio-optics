# Optics recipe: Claude Code

> **Roadmap.** This recipe has a smoke test, `packages/vantio-cli/test/recipe-claude-code.test.js`, that has not run in CI yet. The test runs a stand-in Node script installed the way npm installs a package bin, against a local stub server. Claude Code itself was not installed or run for this page.

## Command

```bash
vantio run claude
```

This needs the `vantio run` change in vantio-optics #106. That change is not in a published release yet. With it, `vantio run` reads the first line of `claude`, sees that it is a Node script, and loads the interceptor exactly as `vantio run node <script>` would.

Fallback, for a CLI without that change, or if you want to be explicit:

```bash
vantio run node "$(command -v claude)"
```

Without that change, `vantio run claude` runs but does not load the interceptor, because the CLI then only loads it for a program named `node`, `npx`, `tsx`, or `ts-node`.

Arguments go to Claude Code, for example `vantio run claude -p "summarize README.md"`.

Check that `claude` is a Node script. This should print a line that ends in `node`:

```bash
head -1 "$(readlink -f "$(command -v claude)")"
```

If it prints something else, your `claude` is not a Node script (for example, a build from a native installer). Not verified: whether such a build reads `NODE_OPTIONS`. `vantio run claude` then gets only the Linux `/proc` sampling described in [codex.md](codex.md).

## What Optics records

- One row per call to a host in the catalog. Claude Code's default API host, `api.anthropic.com`, is in the catalog. So are the regional Amazon Bedrock and Google Vertex AI host patterns.
- For each row: host, method, path without the query string, HTTP status, duration, request size when the body is a string or buffer, and response size when the response declares it.
- MCP servers that Claude Code starts over stdio: one line per JSON-RPC message in `~/.vantio/mcp-observations.jsonl`, with the transport, direction, server id (the program name), and method name, such as `tools/call`. Tool arguments and results are not kept.
- On Linux, connections from the process tree to addresses that are not loopback, as `proc_socket` rows (IP address and port only).

The smoke test checks: two POSTs from the stand-in give two rows with host, method, path, status 200, request size, response size, and duration; one stdio MCP `tools/call` gives one observation; the prompt text, a value in the query string, and the MCP argument appear in no file under `~/.vantio`.

## What Optics does not record

- Prompts, completions, request and response bodies, request headers, and API keys. Never. The response `content-type` is kept.
- Calls to hosts outside the catalog and outside `VANTIO_EXTRA_LLM_HOSTS`, apart from `proc_socket` rows on Linux.
- Anything sent by a process that does not inherit `NODE_OPTIONS`, for example a child started with a cleared environment.
- Which file Claude Code read or which shell command it ran. Optics records network calls and MCP messages, not tool actions.

Not tested in this recipe: MCP servers over HTTP, and calls from Node MCP servers that Claude Code starts with `npx`. Both use paths that `vantio run node` loads, but no recipe test covers them.

## Pointing Claude Code at a different base URL

Claude Code reads `ANTHROPIC_BASE_URL`. If you set it to a gateway or proxy, add that host so its calls are recorded:

```bash
ANTHROPIC_BASE_URL=https://llm-gateway.internal.example \
VANTIO_EXTRA_LLM_HOSTS=llm-gateway.internal.example \
vantio run node "$(command -v claude)"
```

## If the run shows 0 calls

Check that the base URL host is in the catalog or in `VANTIO_EXTRA_LLM_HOSTS`. If your `vantio` does not have the change in vantio-optics #106, use the fallback `vantio run node "$(command -v claude)"`. Without that change, `vantio run claude` gives 0 rows for calls to a loopback address. The smoke test covers both cases.
