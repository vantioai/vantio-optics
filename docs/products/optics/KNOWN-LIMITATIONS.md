# Known limitations

This page lists what Optics does not do, and the gaps that are easy to over-read. Versions checked on 2026-11-19: published CLI 0.3.27 and published Python 3.1.2, the same as this source tree. Coverage, new-destination, and export commands are described below. Published npm CLI 0.3.24 does not include them.

## Absent on purpose in the current products

| Item | State |
| --- | --- |
| Enforcement, blocking, redaction, spend caps | Absent. Optics records `OBSERVED` and does not apply these controls. Phantom Engine work on these controls is Roadmap. |
| SQLite or any other database | Absent. One JSON file per trace id. |
| `vantio ui`, `vantio doctor`, a resident daemon | Absent. |
| New-destination flag | `vantio destinations` in this source tree flags the first connection from a program to a destination that is not on the allowlist. It does not stop the call and it does not page a person. Published since npm CLI 0.3.26. 0.3.24 does not include the command. |
| OTLP export | `vantio export --otlp` sends OTLP/HTTP JSON. `vantio export --otlp-grpc` sends the same fields as unary gRPC over HTTP/2. Optics does not start a collector. Published since npm CLI 0.3.26. 0.3.24 does not include the command. |
| Stable schema | Absent. Contract is `unstable-pre-1.0`. |
| PKG-02 and any shared record vocabulary included as a runtime | Future work. Not in the CLI or the published SDK. |
| Retention, prune, max size | Absent. Files stay until you delete them. |
| Cross-process file lock | Absent. In-process, Python locks its memory list only. |
| Import into `runs/` | Absent. `prove --from` renders a file and leaves it where it is. |
| Evidence origin, content hash, signature | Absent. In the current release, demo files look like other runs. Next release: `vantio demo` marks its file as a demo run. See [Demo runs](#demo-runs-next-release). |
| Per-call span id, session id, `machine` | Writers do not set them. |
| Lifecycle `INTERRUPTED` / `ABANDONED` / `RECOVERED` | Absent. |
| Monotonic clock | Durations use the wall clock. |
| Windows ACL | Not set. Unix modes `0700` / `0600` only, and only when the writer creates the path. |
| Fleet inventory | `discover` and `vantio coverage` read records on this system. They do not connect to other machines. |

Unsupported paths in [SUPPORTED-PATHS.md](SUPPORTED-PATHS.md) are unobserved. They are not protected by Optics.

## Record gaps

- Node writes a file for zero calls. Python writes only when at least one call was stored. "No file" means different things.
- CLI readers ignore `VANTIO_HOME`. Writers and the MCP reader honor it.
- Node provider labels are substring guesses. Published Python labels are `"other"`.
- The same trace id overwrites one file. Prefix search can hit the wrong file.
- A crash during the single write can leave a partial file. Write errors are swallowed.
- `SIGKILL` skips the flush.
- Query strings are dropped. Path segments are stored and can hold secrets.
- Published Python 3.0.14 urllib records an HTTP error status with `error` `network_error`. The return path in that source can store `ok` true on a 4xx or 5xx. Display uses the status code.
- Python files contain `"workflow": "sight_loop"`. That string is not current product terminology.
- The published PyPI summary and the MCP package description still contain that older phrase. This manual does not adopt it.
- `vantio prove` HTML and MCP Markdown do not show the same columns.
- `prove --from` can render JSON that Optics did not write.
- Next release: when a run file cannot be read or is not valid JSON, `prove --list`, `discover`, `coverage`, `destinations`, `export`, `search` without `--run`, and `prove` and `tail` without `--run` skip it. They print one warning line per skipped file on stderr, read the good files, and exit 2. A run you name with `--run`, `--from`, or `diff` still fails with exit 1. `status` flags the file and MCP skips it, as before. In the current release, one such file makes `search`, `discover`, and `prove --list` stop with exit 1.
- Node and Python envelopes differ under the same `schema_version`. Nothing migrates them.

## Demo runs (next release)

Next release. Not in the published CLI yet.

- `vantio demo` marks its run file as a demo run.
- `vantio discover` and `vantio search` leave demo runs out by default. `discover` says how many it left out.
- `--include-demo` on either command shows them. `discover` marks those rows `(demo)`.
- A demo run is known by the program name `vantio-demo` and the demo host `optics-demo.invalid`, so a demo file written by an older CLI is also left out. A `demo` field alone does not leave a run out.
- `vantio search --run=<trace id>` still finds a demo run by its trace id.
- `tail`, `diff`, `prove`, `status`, and the MCP reader do not change. They read a demo file like any other run.

## Calls from curl, wget, httpie, and aria2c

Optics reads the command line, `curl -K` config files, and `wget -i` URL lists to find where a spawned download tool connects. These cases are not handled. The call still goes out. Items marked Next release describe how the next release reads these commands (VAN-459). They are not in the current release.

- aria2c URLs with no scheme are not read.
- Next release: curl options newer than curl 8.5.0, and unknown or ambiguous options, give one call with no host. No URL on that command line is read.
- Next release: the host of a `-x` or `--preproxy` proxy is not recorded.
- Next release: `--proto-default` and `--globoff` apply to the whole curl command, not to each `--next` part.
- `wget -qi` clusters, and shortened long options for wget and httpie, are not read.
- Next release: in Python, `subprocess.run(..., input=...)` with `curl -K -` gives one call with no host.
- Next release: with `curl -K -` or `wget -i -`, when the child's stdin is `/dev/null` by inheritance, the call has no host.

When Optics cannot read the whole config file or URL list, or skips it, it records one call with no host. It does not guess a host.

IPv6 hosts show as `[::1]` from Node and `::1` from Python.

Next release: `vantio coverage --json` no longer lists a call with no host as a connection to `unknown`. It counts those calls separately, as `discover` does.

## Python child processes

- Under `vantio run python`, each Python process records only its own calls. A Python child process started by the program does not add its calls to the parent's run record.
- A Python program started with `os.exec*` does not add its calls either. The parent's exit step does not run on exec, so calls the parent made since its last record update can be missing.
- The run file is named after the trace id, with characters other than letters, digits, `-`, and `_` changed to `_` and the name cut to 80 characters. Two trace ids that are the same after that share one file.

## Telemetry gap between published packages

CLI 0.3.24 through 0.3.27 and published Python 3.1.1 and 3.1.2 are opt-in (`VANTIO_TELEMETRY=1`). Python 3.0.14 `shield()` sends unless disabled with `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`. Describe the package the person installed. See [TELEMETRY.md](TELEMETRY.md).

The telemetry field `hosts` means customer LLM endpoint hostnames. On the CLI ping it is the first recorded call's hostname. On the Python `shield()` ping it is empty.

## Coverage of tests

Repository tests exercise CLI commands, the Node interceptor on supported clients, telemetry allowlists, and the Python observe hooks. They are unit and integration tests in this repo. They are not a customer deployment and not a certificate. This manual does not claim an external proof tier.

Not covered by those tests as a product guarantee: SQLite, retention, cross-process locking, symlink confinement of `runs/`, disk-full evidence, `SIGKILL` flush, monotonic duration, or identical Node and Python envelopes.

## Unpublished source is not the product

Reading `packages/vantio-agent-sdk-py` in this tree shows version 3.1.2. The PyPI project JSON on 2026-10-21 reported latest version 3.1.1. This manual did not upload a package. Behavior that exists only in 3.1.2 is source. It is not what `pip install vantio-agent-sdk` returns.
