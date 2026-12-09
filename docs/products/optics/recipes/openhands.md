# Optics recipe: OpenHands

> **Roadmap.** This recipe has a smoke test, `packages/vantio-cli/test/recipe-openhands.test.js`, that has not run in CI yet. The test runs a stand-in Python console script against a local stub server. It does not use Docker. OpenHands itself was not installed or run for this page. This page is a Roadmap note, not a claim that Optics supports this agent.

OpenHands is a Python program. It is often run in Docker. Where it runs decides what Optics can see.

## Command: OpenHands installed with pip on the host

Not verified: the name of the OpenHands command and its entry point in your version. If it is installed as a console script called `openhands`, install `vantio-agent-sdk` into the interpreter named on that script's first line:

```bash
OH_PY="$(head -1 "$(command -v openhands)" | sed 's/^#!//')"
"$OH_PY" -m pip install 'vantio-agent-sdk==3.1.2'
vantio run openhands
```

`vantio run openhands` needs the `vantio run` change in vantio-optics #106. That change is not in a published release yet. With it, `vantio run` reads the script's first line and attaches the Python hook. Fallback, for a CLI without that change:

```bash
vantio run "$OH_PY" "$(command -v openhands)"
```

Without that change, `vantio run openhands` runs but loads nothing into OpenHands.

## Command: OpenHands in Docker

`vantio run docker run …` does not cover OpenHands. The process that `vantio run` starts is the `docker` client. The container's processes are started by the Docker daemon, not by that client, so they are not children of the run. They do not inherit `PYTHONPATH`, and `/proc` sampling does not follow them.

To record calls made inside a container, `vantio` and `vantio-agent-sdk` would have to be installed in the image and the OpenHands process started with `vantio run` inside it. No recipe or test covers that yet.

## What Optics records

For a wrapped OpenHands process on the host:

- One row per call to a host in the catalog, through the Python clients listed in [aider.md](aider.md). The smoke test uses `urllib` only.
- For each row: host, method, path without the query string, HTTP status, and duration.
- On Linux, connections from the process tree to addresses that are not loopback, as `proc_socket` rows (IP address and port only).

The smoke test checks: the wrapped process's POST gives one row with host, method, path, and status 200; the prompt text appears in no file under `~/.vantio`.

## What Optics does not record

- Prompts, completions, request and response bodies, request headers, and API keys. Never.
- Any process in a Docker container, or in a sandbox container that OpenHands starts.
- Any child process started with a cleared environment. The smoke test starts such a child: the stub server receives two requests, and the record has one row.
- Calls to hosts outside the catalog and outside `VANTIO_EXTRA_LLM_HOSTS`, apart from `proc_socket` rows on Linux.

## Pointing OpenHands at a different base URL

OpenHands has an LLM base URL setting. Not verified: its exact name in your version. Add the host you point it at:

```bash
VANTIO_EXTRA_LLM_HOSTS=llm-gateway.internal.example vantio run "$OH_PY" "$(command -v openhands)"
```

## If the run shows 0 calls

If OpenHands runs in Docker, that is expected; see above. Otherwise, look for `Python wrap needs vantio-agent-sdk on this interpreter` in the output, use the fallback `vantio run "$OH_PY" "$(command -v openhands)"` if your `vantio` does not have the change in vantio-optics #106, and check that the host is in the catalog or in `VANTIO_EXTRA_LLM_HOSTS`.
