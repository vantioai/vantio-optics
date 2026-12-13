# Quickstart

Optics is local. A fresh CLI install needs no account and no API key. The record is metadata: host, size, timing, and process. Prompts and completions are absent from the record.

Versions, checked on 2026-12-18: the published packages are `@vantio/cli@0.3.27` and, for Python, `vantio-agent-sdk==3.1.2`. This git tree builds CLI 0.4.0 (unpublished candidate) and Python 3.2.0. Install the Python SDK version that matches the CLI you run: the published 3.1.2 with the published CLI, or the wheel built from the same tree as your CLI. Details: [INSTALLATION.md](INSTALLATION.md).

## 1. Install the CLI

```bash
# Example status: illustrative
npm install -g @vantio/cli@0.3.27
vantio --version
```

`vantio --version` prints the installed CLI version. For this manual that version is `0.3.27`.

There is no `https://vantio.ai/install.sh` installer. Node.js 18.3 or newer is required by the CLI package.

## 2. See one local demo record

`vantio demo` writes one stub call and does not use the network. The stub host is `optics-demo.invalid`. `tail`, `diff`, and `prove` list that file. In this source tree the file carries `origin` `"demo"`, `prove` says so, and `discover`, `search`, `coverage`, `destinations` and `vantio export` leave it out unless you pass `--include-demo`.

```bash
# Example status: illustrative
vantio demo
vantio status
```

`vantio status` reads this machine. It contacts the network only when you pass `--check-registry`.

## 3. Wrap a Node agent

```bash
# Example status: illustrative
vantio run node agent.js
vantio run --summary node agent.js
```

`vantio run` attaches the interceptor for `node`, `npx`, `tsx`, and `ts-node`. A Node process started without `vantio run` is not attached.

Only known AI hosts are recorded by default. To record calls to a local server, a gateway, or another host, list its host name in `VANTIO_EXTRA_LLM_HOSTS`. Separate several names with commas. The same variable applies to `vantio run python`.

```bash
# Example status: illustrative
VANTIO_EXTRA_LLM_HOSTS=127.0.0.1 vantio run node agent.js
```

When the child exits, the CLI writes `~/.vantio/runs/<trace-id>.json`, including when no in-scope call happened. When `VANTIO_HOME` is set, the writer and every reader (`prove`, `discover`, `search`, `tail`, `diff`, `coverage`, `export`, `status`) use `$VANTIO_HOME/runs` instead. Set it the same way for the run and for the commands that read it. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 4. Wrap a Python agent

Install the published SDK on the same interpreter you run:

```bash
# Example status: illustrative
pip install 'vantio-agent-sdk==3.1.2'   # or the wheel built with your CLI
vantio run python agent.py
```

`vantio run python` without that package prints a warning and does not intercept. Python 3.10 or newer is required by the published package.

`shield()` inside the process is the other entry point. On published 3.1.1, the usage ping stays off unless `VANTIO_TELEMETRY=1`. `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1` keeps it off. When that ping is sent, its `hosts` field is empty, because it is sent before any call is observed. See [TELEMETRY.md](TELEMETRY.md).

Under `vantio run python`, the CLI writes a run log when the program exits, including when no in-scope call was recorded. That record says 0 calls and prints `No supported calls were recorded.` on stderr. `shield()` on its own, outside `vantio run`, writes a log only once a call is recorded, so a silent process can leave no file.

## 5. Read what was recorded

```bash
# Example status: illustrative
vantio discover --local
vantio prove
vantio search openai
vantio tail -n 20
vantio diff 0xabc 0xdef
```

`discover` looks back 24 hours unless you set `--since` to `7d` or `30d`. It lists this machine's run logs. It is not a fleet inventory.

`prove` writes an HTML file in the current directory by default (`vantio-observation-<id>.html`). `--format=md` writes Markdown to stdout unless you set `--out`.

Replace `0xabc` and `0xdef` with trace id prefixes from `vantio prove --list`.

## What you should see

A supported call shows action `OBSERVED` in a free Optics run. Display lines separate **Optics status** from **Application outcome**. Optics status `Successful` means the record exists. Application outcome comes from the HTTP status. See [STATUS-AND-OUTCOMES.md](STATUS-AND-OUTCOMES.md).

A call that never hit a wrapped library, or a host outside the catalog, produces no row. That absence does not mean the call was stopped. See [SUPPORTED-PATHS.md](SUPPORTED-PATHS.md).

In this source tree (not yet in a published release), a Node or Python run under `vantio run` that records 0 calls prints one line on stderr at exit. The line says 0 calls were recorded and names `VANTIO_EXTRA_LLM_HOSTS`. `--json` leaves it out.

## Next

- Node details: [NODE-GUIDE.md](NODE-GUIDE.md)
- Python 3.0.14 versus unpublished 3.1.0: [PYTHON-GUIDE.md](PYTHON-GUIDE.md)
- Privacy: [PRIVACY-AND-SECURITY.md](PRIVACY-AND-SECURITY.md)
