# Known limitations

This page lists what Optics does not do, and the gaps that are easy to over-read. Versions checked on 2026-11-19: published CLI 0.3.27 and published Python 3.1.2, the same as this source tree. Coverage, new-destination, and export commands are described below. Published npm CLI 0.3.24 does not include them.

## Absent on purpose in the current products

| Item | State |
| --- | --- |
| Enforcement, blocking, redaction, spend caps | Phantom Engine. Free Optics records `OBSERVED` and does not apply those controls. |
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
- Next release: when a run file cannot be read or is not valid JSON, `search`, `discover`, and `prove --list` skip it, print one warning line per skipped file on stderr, and exit with a non-zero status. The good files are still read. `status` flags the file and MCP skips it, as before. In the current release, one such file makes those three commands stop with exit 1.
- Node and Python envelopes differ under the same `schema_version`. Nothing migrates them.

## Demo runs (next release)

Next release. Not in the published CLI yet.

- `vantio demo` marks its run file as a demo run.
- `vantio discover` and `vantio search` leave demo runs out by default. `discover` says how many it left out.
- `--include-demo` on either command shows them, marked `(demo)`.
- A demo file written by an older CLI is also left out. It is known by the program name `vantio-demo` and the demo host `optics-demo.invalid`.
- `vantio search --run=<trace id>` still finds a demo run by its trace id.
- `tail`, `diff`, `prove`, `status`, and the MCP reader do not change. They read a demo file like any other run.

## Calls from curl, wget, httpie, and aria2c

Optics reads the command line, `curl -K` config files, and `wget -i` URL lists to find where a spawned download tool connects. These cases are not handled. The call still goes out, and Optics may record nothing for it or record it with no host:

- aria2c URLs with no scheme, such as `aria2c api.openai.com/v1`.
- curl URLs with no scheme that have a trailing dot on the host, or a user name and password before the host (`user:pw@host`).
- `{a,b}` globbing in the host part of a curl URL.
- More than one URL on one curl command line, for example `curl api.openai.com/v1 https://example.com`.
- `--next`, `--expand-url`, and short options written together with `-K`, such as `-sK cfg`.
- `url: host` and `--url host` lines inside a `curl -K` config file.
- A relative `-K` or `-i` path. Optics resolves it against the parent's working directory, not the child's `cwd` option.
- In Python, `subprocess.run(..., input=...)` with `curl -K -`. The input is not visible to Optics, so the call is recorded with no host.

When Optics cannot read the whole config file or URL list, or skips it, it records one call with no host. It does not guess a host.

IPv6 hosts are written differently by the two runtimes: `[::1]` in Node and `::1` in Python.

## Python run record shared across processes

These limits apply only when `VANTIO_RUN_ID` is set, so that several Python processes add their calls to one run record. No shipped command sets `VANTIO_RUN_ID`.

- The Node writer takes no lock and does not merge. In a run that mixes Node and Python, a child of the other runtime does not add its calls.
- A child's calls are dropped with no note when the first process has not written the record yet, or when `VANTIO_RUN_ID` is unset in the child. A Python first process writes nothing until it has a call.
- The first process replaces a record it cannot read (too large, not valid JSON, or a different id). Two trace ids that become the same after clean-up and the 80-character cut share one file.
- The first process is identified by an environment variable. A child started with a hand-built environment that keeps the trace id but not that variable becomes a second owner. So can a process that reuses the owner's process id.
- A `shield()` opened in a worker thread shows in the running record but not in the final one.
- A forked child has no update thread. Later calls to a destination it already reached are written only at its next new destination or at a normal exit.

## Telemetry gap between published packages

CLI 0.3.24 through 0.3.27 and published Python 3.1.1 and 3.1.2 are opt-in (`VANTIO_TELEMETRY=1`). Python 3.0.14 `shield()` sends unless disabled with `VANTIO_TELEMETRY_DISABLED=1` or `DO_NOT_TRACK=1`. Describe the package the person installed. See [TELEMETRY.md](TELEMETRY.md).

The telemetry field `hosts` means customer LLM endpoint hostnames. On the CLI ping it is the first recorded call's hostname. On the Python `shield()` ping it is empty.

## Coverage of tests

Repository tests exercise CLI commands, the Node interceptor on supported clients, telemetry allowlists, and the Python observe hooks. They are unit and integration tests in this repo. They are not a customer deployment and not a certificate. This manual does not claim an external proof tier.

Not covered by those tests as a product guarantee: SQLite, retention, cross-process locking, symlink confinement of `runs/`, disk-full evidence, `SIGKILL` flush, monotonic duration, or identical Node and Python envelopes.

## Unpublished source is not the product

Reading `packages/vantio-agent-sdk-py` in this tree shows version 3.1.2. The PyPI project JSON on 2026-10-21 reported latest version 3.1.1. This manual did not upload a package. Behavior that exists only in 3.1.2 is source. It is not what `pip install vantio-agent-sdk` returns.
