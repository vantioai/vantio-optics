# Troubleshooting

Support answers should name the installed versions first.

```bash
# Example status: illustrative
vantio --version
python -c 'import vantio; print(vantio.__version__)'
```

Expect CLI `0.3.27`. Expect Python `3.1.2` on an unpinned PyPI install. Python `3.2.0` means this git tree, not the published package.

## No run file

| What you ran | What happened |
| --- | --- |
| `node agent.js` without `vantio run` | The interceptor was not attached. |
| `vantio run python` without `vantio-agent-sdk` on that interpreter | Warning on stderr. The agent continues. No calls are recorded. |
| Python wrap with zero in-scope calls | Python writes nothing. An empty result is expected. |
| Node wrap with zero in-scope calls | Node still writes a file with `calls: []` when the exit hook runs. |
| `VANTIO_HOME` set | Writers and the CLI readers (`vantio search`, `prove`, `tail`, `diff`, `discover`, `status`) use `$VANTIO_HOME/runs`. The MCP reader uses `VANTIO_HOME` too. Set the same `VANTIO_HOME` for the run and for the command that reads it. |
| Process killed with `SIGKILL`, or the machine lost power | The exit hook did not run. There is no partial-recovery record. A missing file looks the same as a process that was never attached, except that a Node hook which did run writes even for zero calls. |
| Host outside the catalog | The call is ignored. Add the host only if you intend to observe it: `VANTIO_EXTRA_LLM_HOSTS`. |

`vantio tail --follow` stays quiet until exit, because the file is replaced once at the end, not appended per call.

## A call you expected is missing

Confirm the client is in [SUPPORTED-PATHS.md](SUPPORTED-PATHS.md). Then confirm the hostname. Then confirm the process was the wrapped one (`trace_id` printed on stderr at `vantio run` start: `run trace_id=…`).

Browser traffic, a second language runtime, and a subprocess that drops the wrapper will not appear. Say `NOT_OBSERVED`. Do not say the call was blocked.

## A bad file is skipped

When a `.json` file in the runs folder cannot be read or is not valid JSON, for example a record cut short by a crash, or is a run record that does not match its schema or is from a newer schema, the readers skip it, read the other runs, and exit 2. `vantio prove --list`, `prove`, `tail`, `search`, `discover`, `coverage`, `destinations`, and `export` print one stderr line per skipped file:

```
vantio search: skipped /home/me/.vantio/runs/0xabc.json: could not read the file (Unexpected end of JSON input)
```

Exit 2 means the command finished but left one or more files out. Exit 0 means nothing was skipped. With `--json`, stdout stays the JSON document, `skipped_records` counts the file, and the line goes to stderr only. `prove --json` and `tail --json` for the most recent run count the files skipped while picking it. A cut-short line in `mcp-observations.jsonl` is skipped and counted the same way. The MCP server skips the file, writes the same line, and counts it in `skipped_records`.

The command exits 1 instead when the bad file is a run you named: `prove --run`, `tail --run`, `search --run`, or either run of `diff`. `vantio status` keeps scanning and sets run optics status to `OPTICS_ERROR`.

Move the bad file aside, or fix the JSON, to stop the line. Optics does not rebuild an empty store for you.

`loadRunLog` also exits 1 when `vantio_run_log` is not `"1"`. Readers do not check `schema_version`.

## Disk full and write errors

Run-log write errors, including a full disk, are caught and discarded. The agent still exits. No health record is stored. If a file you expected is missing after a full disk, the write was dropped.

`vantio prove` write failure exits 1 and prints the first line of the error. It does not label a half-written proof.

## Wrong run selected

The file name is the trace id with characters outside `A-Za-z0-9_-` replaced by `_`, cut at 80 characters, plus `.json`. The same trace id overwrites that file. There is no cross-process lock. Two writers with the same id replace one file.

`find` by prefix uses `filename.includes(prefix)`. A short prefix can match more than one id. Pass a longer prefix.

## Provider shows `other` on Python

Published 3.0.14 stores `provider` `"other"`. Use `hostname`. Node may show `openai` for the same host because it guesses from substrings. Both can be correct for their writers.

## `ok` and `network_error` on an HTTP error

CLI display ignores `ok` and uses the status code. Application outcome for 400–599 is `APPLICATION_ERROR`.

Published Python 3.0.14 urllib `urlopen` raises `HTTPError` for an HTTP error status. A local check of that wheel stored HTTP 500 as `ok` false and `error` `network_error`. The return path for `requests`, `httpx`, and `aiohttp` in that same source sets `ok` true when the call returns a response object, including a 4xx or 5xx. Unpublished 3.1.0 source stores `ok` false for 400–599 and does not use `network_error` for an HTTP status. You only have that 3.1.0 storage when you are running the unpublished tree.

## Duration looks wrong

Durations use the wall clock (`Date.now` on Node, `time.time` on Python). A step backward of the clock can store a negative Node duration. Python clamps at zero. Timestamps are UTC. Node uses a `Z` suffix. Python 3.0.14 uses an offset form from `datetime.isoformat()`. There is no sequence number when two timestamps tie. Order of timestamps is not a causality proof.

`vantio demo` duration is fixed at 0 ms.

## Telemetry surprised you

CLI: the ping is off until `VANTIO_TELEMETRY=1`.

Published Python 3.1.x `shield()`: the ping is off until `VANTIO_TELEMETRY=1`. `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1` keeps it off. Only the older 3.0.14 pin sends unless one of those two is set.

`vantio run python` without entering `shield()` does not send the Python ping.

A ping that is sent carries the `hosts` field: customer LLM endpoint hostnames. On the CLI ping it is the hostname of the first recorded call. On the Python `shield()` ping it is empty. Details: [TELEMETRY.md](TELEMETRY.md).

## `vantio discover` is not every process

It reads run logs on this machine for the time window (`24h` default, or `7d`, `30d`). curl typed in a terminal, a browser, and any unwrapped process are outside the list.

## Login and keys

`vantio login` is not a help command in 0.3.24. Free Optics does not ask for a key. If an old `~/.vantio/config.json` is still on disk, `vantio logout` deletes that file and does not delete `runs/`. The command is omitted from `vantio --help`.
