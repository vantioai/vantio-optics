# Optics recipe: Aider

> **Roadmap.** This recipe has a smoke test, `packages/vantio-cli/test/recipe-aider.test.js`, that has not run in CI yet. The test runs a stand-in Python console script, in the shape pip writes, against a local stub server. Aider itself was not installed or run for this page.

## Command

`aider` is a Python console script. Its first line names the Python interpreter of the environment Aider is installed in. Install `vantio-agent-sdk` into that same interpreter, then start Aider through it:

```bash
AIDER_PY="$(head -1 "$(command -v aider)" | sed 's/^#!//')"
"$AIDER_PY" -m pip install 'vantio-agent-sdk==3.1.2'
vantio run "$AIDER_PY" "$(command -v aider)"
```

Arguments after the script path go to Aider.

`vantio run` attaches only when the program name is `python`, `python3`, `py`, or `python3.N`. A venv interpreter path such as `…/bin/python` matches. If the first line is `#!/usr/bin/env python3`, use `python3` instead of `$AIDER_PY`, and check that `python3 -c "import aider"` works.

If Aider lives in an environment without `pip` (for example one made by `uv tool`), install `vantio-agent-sdk` with the tool that manages that environment. Not verified for each installer.

`vantio run aider` also runs, but it loads nothing into Aider.

## What Optics records

- One row per call to a host in the catalog, through `urllib`, `requests`, `httpx`, `aiohttp`, `urllib3`, `http.client`, or `pycurl` when those are installed. The smoke test uses `urllib` only.
- For each row: host, method, path without the query string, HTTP status, and duration.
- On Linux, connections from the process tree to addresses that are not loopback, as `proc_socket` rows (IP address and port only).

The smoke test checks: three POSTs give three rows with host, method, path, status 200, and duration; the prompt text appears in no file under `~/.vantio`.

## What Optics does not record

- Prompts, completions, request and response bodies, request headers, and API keys. Never.
- Request and response sizes for `urllib` calls. The Python rows in the smoke test have no size fields.
- Calls to hosts outside the catalog and outside `VANTIO_EXTRA_LLM_HOSTS`, apart from `proc_socket` rows on Linux.
- Which files Aider edited or which commits it made.

## Pointing Aider at a different base URL

Aider has an OpenAI-compatible base URL setting (`--openai-api-base`, or the `OPENAI_API_BASE` environment variable). Not verified for every model provider Aider supports. Add the host you point it at:

```bash
OPENAI_API_BASE=https://llm-gateway.internal.example/v1 \
VANTIO_EXTRA_LLM_HOSTS=llm-gateway.internal.example \
vantio run "$AIDER_PY" "$(command -v aider)"
```

## If the run shows 0 calls

Look for `Python wrap needs vantio-agent-sdk on this interpreter` in the output. If it is there, install the SDK into `$AIDER_PY`. Also check that you started the interpreter, not `aider`, and that the host is in the catalog or in `VANTIO_EXTRA_LLM_HOSTS`. The smoke test shows the first two cases give 0 rows.
