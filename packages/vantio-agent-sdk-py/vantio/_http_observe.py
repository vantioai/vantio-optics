"""
Optics records metadata for Python HTTP clients while shield() is active.

Records host, path, status, and size — never prompts or completions.
HTTP 200–399 is stored ok=true. HTTP 400–599 is stored ok=false and is an
application outcome, not network_error. Each record separates opticsStatus
(Optics status) from applicationStatus (machine token). The customer lines are
Optics status, observed outcome, and provider response.
In-scope LLM hosts (plus VANTIO_EXTRA_LLM_HOSTS), including regional Bedrock
and Vertex patterns and local Ollama on port 11434.

Wraps urllib.request.urlopen and OpenerDirector.open always. If requests,
httpx, aiohttp, urllib3, or pycurl are installed, wraps those too. Also wraps
socket.connect / connect_ex / create_connection / ssl.SSLSocket.connect and
http.client request/putrequest to in-scope hosts (observe only; TLS
payloads are not read). Also wraps subprocess / os.system / asyncio curl, wget,
httpie, and aria2c spawns to in-scope hosts (observe only; file-body
and curl -F size from stat; stdin size when stdin is a file; wget -i URL lines;
file contents and stdin pipes are not read; argv is not rewritten). Optics does
not block, delay, or rewrite. Browsers stay outside this wrap.
"""
from __future__ import annotations

import asyncio
import atexit
import http.client
import io
import json
import os
import re
import shlex
import socket
import shutil
import ssl
import stat
import subprocess
import sys
import threading
import time
import urllib.error
import urllib.request
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Any, Iterator, Optional
from urllib.parse import urlparse

from . import _terminal
from ._mask import mask_host, mask_path, mask_text
from ._outcome import (
    SCHEMA_STATUS,
    apply_customer_outcome,
    classify_exception,
    socket_failure,
    summarize_customer_fields,
)

try:
    import requests as _requests
except ImportError:
    _requests = None  # type: ignore[assignment]

try:
    import httpx as _httpx
except ImportError:
    _httpx = None  # type: ignore[assignment]

try:
    import aiohttp as _aiohttp
except ImportError:
    _aiohttp = None  # type: ignore[assignment]

try:
    import urllib3 as _urllib3
except ImportError:
    _urllib3 = None  # type: ignore[assignment]

try:
    import pycurl as _pycurl
except ImportError:
    _pycurl = None  # type: ignore[assignment]

# Keep in lockstep with vantio-cli/bin/llm-hosts.cjs
_LLM_HOSTS = {
    "api.openai.com",
    "api.anthropic.com",
    "generativelanguage.googleapis.com",
    "api.cohere.ai",
    "api.cohere.com",
    "api.mistral.ai",
    "api.groq.com",
    "api.together.xyz",
    "api.perplexity.ai",
    "inference.ai.azure.com",
    "openai.azure.com",
    "api.x.ai",
    "api.deepseek.com",
    "api.fireworks.ai",
    "openrouter.ai",
    "api.cerebras.ai",
    "api.voyageai.com",
    "api.sambanova.ai",
    "api.deepinfra.com",
    "router.huggingface.co",
    "api-inference.huggingface.co",
    "api.replicate.com",
    "ollama.com",
    "integrate.api.nvidia.com",
}

_lock = threading.Lock()
_depth = 0
_orig_urlopen = urllib.request.urlopen
_orig_opener_open: Any = None
_orig_requests_send: Any = None
_orig_httpx_sync_send: Any = None
_orig_httpx_async_send: Any = None
_orig_aiohttp_request: Any = None
_orig_socket_connect: Any = None
_orig_socket_connect_ex: Any = None
_orig_create_connection: Any = None
_orig_getaddrinfo: Any = None
# Addresses DNS gave this process for in-scope hosts, as "ip|port" per host.
# `vantio run` reads sockets from /proc and sees only the IP. With these it can
# tell the socket of a call that is already recorded by name (VAN-407).
_remote_addresses: dict[str, set[str]] = {}
_remote_addresses_lock = threading.Lock()
_REMOTE_ADDRESSES_PER_HOST = 64
_REMOTE_ADDRESS_HOSTS = 256
_orig_ssl_connect: Any = None
_orig_http_request: Any = None
_orig_http_getresponse: Any = None
_orig_http_putrequest: Any = None
_orig_urllib3_request: Any = None
_orig_pycurl_curl: Any = None
_orig_popen: Any = None
_orig_os_system: Any = None
_orig_asyncio_exec: Any = None
_orig_asyncio_shell: Any = None
_calls: list[dict[str, Any]] = []
# VAN-590: _calls, each session's calls and the run record hold at most
# _run_max_calls calls. A call past the limit is not kept: it is counted in an
# overflow tally so the summary totals stay right. VANTIO_RUN_RECORD_MAX_CALLS
# sets the limit, same rule as the CLI.
_RUN_MAX_CALLS_DEFAULT = 100_000
_run_max_calls = _RUN_MAX_CALLS_DEFAULT


def _new_overflow() -> dict[str, Any]:
    return {"calls": 0, "no_host": 0, "hosts": set()}


_overflow: dict[str, Any] = _new_overflow()
# Bumped on every change to a recorded call. The periodic write is skipped when
# it has not moved since the last write.
_generation = 0
_written_generation = -1
_started_ms = 0.0
_trace_id = ""
# One session per trace id passed to install(). Concurrent shield() calls each
# keep their own calls and write their own run log (VAN-387).
_sessions: dict[str, dict[str, Any]] = {}
_active_trace: ContextVar[Optional[str]] = ContextVar("vantio_active_trace", default=None)
# Host lists stay empty. Optics does not load a cloud policy.
_policy: dict[str, Any] = {
    "allowed_hosts": [],
    "blocked_hosts": [],
}
# Cost is unknown (VAN-583): no token counts are recorded, so no cost figure
# is kept. A byte-based guess is not a cost.

# HTTP orig calls mark this so inner socket.connect is not ingested twice.
_http_owns_connect: ContextVar[bool] = ContextVar("vantio_http_owns_connect", default=False)
_http_owns_tls = threading.local()


@contextmanager
def _http_handled() -> Iterator[None]:
    token = _http_owns_connect.set(True)
    _http_owns_tls.depth = getattr(_http_owns_tls, "depth", 0) + 1
    try:
        yield
    finally:
        _http_owns_tls.depth = getattr(_http_owns_tls, "depth", 1) - 1
        _http_owns_connect.reset(token)


def _http_owns() -> bool:
    return _http_owns_connect.get() or getattr(_http_owns_tls, "depth", 0) > 0


def _http_orig(fn: Any, *args: Any, **kwargs: Any) -> Any:
    with _http_handled():
        return fn(*args, **kwargs)


async def _http_orig_async(fn: Any, *args: Any, **kwargs: Any) -> Any:
    # Only the task's own context is marked. The thread-local depth would stay
    # raised across the await and hide other tasks' calls (VAN-387).
    token = _http_owns_connect.set(True)
    try:
        return await fn(*args, **kwargs)
    finally:
        _http_owns_connect.reset(token)


def _extra_hosts() -> set[str]:
    raw = os.environ.get("VANTIO_EXTRA_LLM_HOSTS", "")
    return {h.strip().lower() for h in raw.split(",") if h.strip()}


def _host_listed(hostname: str, items: set[str]) -> bool:
    h = (hostname or "").lower()
    if not h:
        return False
    if h in items:
        return True
    for item in items:
        if item and "." in item and h.endswith("." + item):
            return True
    return False


def _host_matches_regional(hostname: str) -> bool:
    h = (hostname or "").lower()
    if not h:
        return False
    if h.startswith("bedrock-runtime") and h.endswith(".amazonaws.com"):
        # bedrock-runtime.{region}.amazonaws.com / bedrock-runtime-fips.{region}...
        labels = h.split(".")
        if len(labels) == 4 and labels[0] in ("bedrock-runtime", "bedrock-runtime-fips"):
            return True
    if h.startswith("bedrock-mantle.") and h.endswith(".api.aws"):
        labels = h.split(".")
        if len(labels) == 4 and labels[0] == "bedrock-mantle":
            return True
    if h.startswith("bedrock-agent-runtime") and h.endswith(".amazonaws.com"):
        labels = h.split(".")
        if len(labels) == 4 and labels[0] in (
            "bedrock-agent-runtime",
            "bedrock-agent-runtime-fips",
        ):
            return True
    if h == "aiplatform.googleapis.com":
        return True
    if h.endswith("-aiplatform.googleapis.com") and "." in h:
        return True
    if h in ("aiplatform.us.rep.googleapis.com", "aiplatform.eu.rep.googleapis.com"):
        return True
    if h == "endpoints.huggingface.cloud" or h.endswith(".endpoints.huggingface.cloud"):
        return True
    return False


def _is_ollama_local(hostname: str, port: Optional[str]) -> bool:
    h = (hostname or "").lower()
    p = "" if port is None else str(port)
    if p != "11434":
        return False
    return h in ("localhost", "127.0.0.1", "::1", "[::1]")


def _in_scope(hostname: str, port: Optional[str] = None) -> bool:
    return (
        _host_listed(hostname, _LLM_HOSTS | _extra_hosts())
        or _host_matches_regional(hostname)
        or _is_ollama_local(hostname, port)
        or _host_listed(hostname, set(_policy.get("blocked_hosts") or []))
        or _host_listed(hostname, set(_policy.get("allowed_hosts") or []))
    )


def _reset_policy() -> None:
    _policy.update({
        "allowed_hosts": [],
        "blocked_hosts": [],
    })


def _is_control_plane(hostname: str, path: str) -> bool:
    try:
        ingest = os.environ.get("VANTIO_INGEST_URL", "https://vantio.ai")
        parsed = urlparse(ingest)
        host = (parsed.hostname or "").lower()
        if not host or (hostname or "").lower() != host:
            return False
        return str(path or "").startswith("/api/v1/")
    except Exception:
        return False


def _is_control_plane_dest(hostname: str, port: Optional[str]) -> bool:
    """True when this TCP dest is the Gate control plane (any path)."""
    try:
        ingest = urlparse(os.environ.get("VANTIO_INGEST_URL") or "https://vantio.ai")
        host = (ingest.hostname or "").lower()
        if not host or (hostname or "").lower() != host:
            return False
        ingest_port = ingest.port or (443 if ingest.scheme == "https" else 80)
        if port is None or port == "":
            return True
        return str(port) == str(ingest_port)
    except Exception:
        return False


def _load_policy() -> None:
    """Optics does not fetch policy and does not send VANTIO_API_KEY for enforcement."""
    _reset_policy()
    key = os.environ.get("VANTIO_API_KEY") or ""
    if key.strip():
        # VAN-641: this line states only the check it performs: the variable is set.
        sys.stderr.write("[ ∅ VANTIO ] VANTIO_API_KEY is set in this environment.\n")
    return


def _body_to_text(body: Any) -> tuple[Optional[str], Optional[bytes], int]:
    """Return (text, bytes, length). Never raises."""
    if body is None:
        return None, None, 0
    if isinstance(body, bytes):
        try:
            return body.decode("utf-8"), body, len(body)
        except Exception:
            return None, body, len(body)
    if isinstance(body, bytearray):
        b = bytes(body)
        try:
            return b.decode("utf-8"), b, len(b)
        except Exception:
            return None, b, len(b)
    if isinstance(body, str):
        encoded = body.encode("utf-8")
        return body, encoded, len(encoded)
    return None, None, 0


def _aiohttp_request_body(kwargs: dict[str, Any]) -> Any:
    if kwargs.get("data") is not None:
        return kwargs["data"]
    if kwargs.get("json") is not None:
        try:
            return json.dumps(kwargs["json"])
        except Exception:
            return None
    return None

def _decide(hostname: str, port: Optional[str], path: str, body_len: int) -> str:
    """pass | observe. Optics does not block, cap spend, or apply a host list."""
    if not hostname or _is_control_plane(hostname, path) or not _in_scope(hostname, port):
        return "pass"
    return "observe"


def _host_port_from_url(url: Any) -> tuple[str, Optional[str], str]:
    """Return (hostname, port, path). Never raises."""
    try:
        if hasattr(url, "host") and hasattr(url, "port") and not isinstance(url, str):
            host = str(getattr(url, "host", "") or "")
            port = getattr(url, "port", None)
            path = str(getattr(url, "path", "/") or "/")
            return host, (str(port) if port is not None else None), path
        raw = url
        if hasattr(url, "full_url"):
            raw = url.full_url
        parsed = urlparse(str(raw))
        host = parsed.hostname or ""
        port = parsed.port
        path = parsed.path or "/"
        return host, (str(port) if port is not None else None), path
    except Exception:
        return "", None, "/"


def _session_for_call() -> Optional[dict[str, Any]]:
    """The session a new call belongs to: the caller's shield(), else the first one."""
    trace = _active_trace.get()
    if trace is not None and trace in _sessions:
        return _sessions[trace]
    if _trace_id in _sessions:
        return _sessions[_trace_id]
    if _sessions:
        return next(reversed(_sessions.values()))
    return None


def _run_record_max_calls(value: Optional[str] = None) -> int:
    """The most calls one run record lists, from VANTIO_RUN_RECORD_MAX_CALLS.

    Default 100000. ASCII digits, at least 1. Anything else gives the default.
    Same rule as runRecordMaxCalls in the CLI.
    """
    if value is None:
        value = os.environ.get("VANTIO_RUN_RECORD_MAX_CALLS", "")
    raw = str(value).strip()
    if not (raw.isascii() and raw.isdigit()):
        return _RUN_MAX_CALLS_DEFAULT
    number = int(raw)
    return number if number >= 1 else _RUN_MAX_CALLS_DEFAULT


def _append_bounded(calls: list[dict[str, Any]], overflow: dict[str, Any], rec: dict[str, Any]) -> None:
    """Keep rec in calls, or count it in overflow once calls is full (VAN-590)."""
    if len(calls) < _run_max_calls:
        calls.append(rec)
        return
    overflow["calls"] += 1
    host = rec.get("hostname")
    if host:
        overflow["hosts"].add(host)
    else:
        overflow["no_host"] += 1


def _append(rec: dict[str, Any]) -> None:
    global _generation
    with _lock:
        _append_bounded(_calls, _overflow, rec)
        session = _session_for_call()
        if session is not None:
            _append_bounded(session["calls"], session.setdefault("overflow", _new_overflow()), rec)
        _generation += 1
    _note_live(rec, session["trace_id"] if session is not None else None)
    _terminal.live_line(rec)
    _note_running(rec)
    try:
        _note_child_call()
    except Exception:
        pass


def _clock_local(moment: datetime) -> str:
    return moment.astimezone().strftime("%H:%M:%S")


def _clock_from_ts(value: object) -> str:
    if isinstance(value, str) and value.strip():
        text = value.strip().replace("Z", "+00:00")
        try:
            parsed = datetime.fromisoformat(text)
        except ValueError:
            parsed = None
        if parsed is not None:
            return _clock_local(parsed)
    return _clock_local(datetime.now().astimezone())


def _allowlist_suppresses(destination: str, allowlist: dict[str, Any]) -> bool:
    host = destination.lower()
    for raw in allowlist.get("destinations") or []:
        pattern = raw if isinstance(raw, str) else ""
        if isinstance(raw, dict):
            pattern = str(raw.get("destination") or "")
            alert = raw.get("alert")
        else:
            alert = None
        pattern = pattern.lower()
        matched = False
        if pattern.startswith("*."):
            suffix = pattern[1:]
            label = host[: -len(suffix)] if host.endswith(suffix) else ""
            matched = bool(label) and "." not in label
        elif pattern == host:
            matched = True
        if not matched:
            continue
        if isinstance(alert, bool):
            return not alert
        return allowlist.get("alert_on_allowlist") is not True
    return False


# The seen lock is held only while seen-destinations.json is rewritten. A lock
# older than this was left by a process that died holding it, and is taken
# over (VAN-386). Same rule as the Node CLI.
_SEEN_LOCK_STALE_S = 10.0


# With a live owner pid, a lock is taken over only after this long, in case
# the pid was reused. Same rule as the Node CLI.
_LOCK_OWNER_STALE_S = 60.0


def _lock_owner(lock: str) -> Optional[str]:
    """The pid in the lock's `owner` file (Node and Python write it), or None."""
    try:
        with open(os.path.join(lock, "owner"), encoding="ascii") as handle:
            text = handle.read().strip()
    except (OSError, ValueError):
        return None
    return text if text.isascii() and text.isdigit() else None


def _pid_alive(pid: int) -> bool:
    if pid <= 0:
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except OSError:
        return True
    return True


def _take_stale_seen_lock(lock: str) -> bool:
    """Return True when the caller should retry mkdir at once. A lock is stale
    when its owner pid is not running, or, with no owner file, when it is older
    than _SEEN_LOCK_STALE_S (VAN-386). Used for seen.lock and journal.lock."""
    owner = _lock_owner(lock)
    owner_dead = owner is not None and int(owner) != os.getpid() and not _pid_alive(int(owner))
    limit = _LOCK_OWNER_STALE_S if owner is not None else _SEEN_LOCK_STALE_S
    if not owner_dead:
        try:
            mtime = os.stat(lock).st_mtime
        except OSError:
            return True
        if time.time() - mtime <= limit:
            return False
    aside = f"{lock}.stale-{os.getpid()}-{time.time_ns()}"
    try:
        os.rename(lock, aside)
    except OSError:
        return True
    try:
        # Another process may have taken over between our check and rename.
        still = _lock_owner(aside) == owner and (owner_dead or time.time() - os.stat(aside).st_mtime > limit)
        if not still:
            try:
                os.rename(aside, lock)
            except OSError:
                pass
            return False
    except OSError:
        return True
    try:
        shutil.rmtree(aside, ignore_errors=True)
    except Exception:
        pass
    return True


def _vantio_home() -> str:
    """Directory for run logs. A blank VANTIO_HOME is unset, same as the CLI."""
    raw = os.environ.get("VANTIO_HOME") or ""
    home = raw.strip()
    if home:
        return home
    return os.path.join(os.path.expanduser("~"), ".vantio")


def _release_lock(lock: str) -> None:
    try:
        os.unlink(os.path.join(lock, "owner"))
    except OSError:
        pass
    try:
        os.rmdir(lock)
    except OSError:
        pass


# Per-process state for live calls (VAN-584). A destination this process has
# already recorded takes no seen lock and does not rewrite
# seen-destinations.json. A first sighting tries the lock once; when it is
# busy, the sighting goes to a background thread, so a caller (and an asyncio
# event loop) never sleeps on the lock.
_live_lock = threading.Lock()
_live_known: set[tuple[str, str, str, str]] = set()
# (key, record, home, program, host, queued at monotonic, trace id)
_live_pending: list[tuple[tuple[str, str, str, str], dict[str, Any], str, str, str, float, Optional[str]]] = []
_live_pending_keys: set[tuple[str, str, str, str]] = set()
# Keys a drain has taken off the queue and not finished. A call to one of them
# goes to the queue too, so it cannot pass the drained lines (call order).
_live_draining: set[tuple[str, str, str, str]] = set()
_live_wake = threading.Event()
_live_worker: Optional[threading.Thread] = None
# One drain round at a time (worker or exit), so the exit flush waits for
# sightings the worker has already taken off the queue.
_live_drain_lock = threading.Lock()
# The worker gives up on one pass after this long (a stale lock is taken over
# after _SEEN_LOCK_STALE_S, so this is longer than that).
_LIVE_WORKER_BUDGET_S = _SEEN_LOCK_STALE_S + 5.0
_LIVE_EXIT_BUDGET_S = 0.5


def _try_seen_lock(lock: str) -> bool:
    """One attempt, no waiting. True when this process now holds the lock. Its
    pid goes in `owner`, so a killed holder's lock is taken over at once."""
    for _ in range(3):
        try:
            os.mkdir(lock, 0o700)
        except FileExistsError:
            if not _take_stale_seen_lock(lock):
                return False
            continue
        try:
            fd = os.open(os.path.join(lock, "owner"), os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(fd, str(os.getpid()).encode("ascii"))
            finally:
                os.close(fd)
        except OSError:
            pass  # the age rule still applies
        return True
    return False


def _live_event(rec: dict[str, Any], program: str, host: str, fresh: bool, trace_id: Optional[str]) -> dict[str, Any]:
    return {
        "schema": "vantio.optics.live.v1",
        "kind": "new_destination" if fresh else "observation",
        "flag": "new_destination" if fresh else None,
        "flag_label": "New destination" if fresh else None,
        "clock": _clock_from_ts(rec.get("ts")),
        "time": rec.get("ts"),
        "program": program,
        "destination": host,
        "trace_id": trace_id or _trace_id or None,
        # VAN-600: a live line says where it came from, as the Node writer does.
        "origin": "real",
        "method": rec.get("method"),
        "path": mask_path(str(rec.get("path") or "").split("?", 1)[0]) or None,
        "bytes": rec.get("bytes") if isinstance(rec.get("bytes"), int) else rec.get("bytes_observed"),
    }


# live.jsonl: one lock for every append and every rotation (VAN-584 +
# VAN-590), the same as the Node CLI. Lines are appended, and the journal is
# rotated, only under <home>/journal.lock, so no line lands in a file already
# renamed to live.jsonl.1. A writer does not rotate over a live.jsonl.1 that a
# running reader (live.readers/<pid>.json) has not finished, up to
# four times the limit and at least 4 MiB (as the CLI); past that it rotates and writes a
# journal_gap line with the count the reader missed. A full queue also writes
# a journal_gap line, and every dropped line is reported on stderr at exit.
_JOURNAL_QUEUE_MAX = 10000
_JOURNAL_RETRY_S = 0.005
_JOURNAL_EXIT_BUDGET_S = 2.0
_LIVE_JOURNAL_HOLD_FACTOR = 4
_LIVE_JOURNAL_HOLD_MIN_BYTES = 4 * 1024 * 1024
_journal_gaps: dict[str, int] = {}  # home -> lines dropped, not yet noted in its journal
_journal_dropped = {"queue_full": 0, "exit_timeout": 0, "write_error": 0, "sighting_failed": 0}
# First sightings queued because the seen lock was busy.
_live_deferred = [0]


def _live_journal_counts() -> dict[str, int]:
    """Run-record fields (VAN-584 + VAN-590, read by VAN-600). 0 when none."""
    d = _journal_dropped
    return {
        "calls_deferred": _live_deferred[0],
        "journal_lines_dropped": d["queue_full"] + d["exit_timeout"] + d["write_error"],
    }


def _journal_gap_line(reason: str, count: int) -> str:
    return json.dumps({
        "schema": "vantio.optics.live.v1",
        "kind": "journal_gap",
        "reason": reason,
        "lines_dropped": count,
        "time": datetime.now(timezone.utc).isoformat(),
        "pid": os.getpid(),
    }) + "\n"


def _take_journal_lock(home: str, budget_s: float) -> Optional[str]:
    if not os.path.isdir(home):
        os.makedirs(home, mode=0o700, exist_ok=True)
    lock = os.path.join(home, "journal.lock")
    started = time.monotonic()
    while not _try_seen_lock(lock):
        if budget_s <= 0 or time.monotonic() - started > budget_s:
            return None
        time.sleep(0.002)
    return lock


def _live_readers(home: str) -> list[tuple[int, str, int]]:
    """(pid, ino, offset) of readers following this journal now."""
    folder = os.path.join(home, "live.readers")
    try:
        names = os.listdir(folder)
    except OSError:
        return []
    readers = []
    for name in names:
        stem, dot, ext = name.partition(".")
        if ext != "json" or not (stem.isascii() and stem.isdigit()):
            continue
        pid = int(stem)
        if not _pid_alive(pid):
            try:
                os.unlink(os.path.join(folder, name))
            except OSError:
                pass
            continue
        try:
            with open(os.path.join(folder, name), encoding="utf-8") as handle:
                cursor = json.load(handle)
            if isinstance(cursor.get("ino"), str) and isinstance(cursor.get("offset"), int):
                readers.append((pid, cursor["ino"], cursor["offset"]))
        except (OSError, ValueError, AttributeError):
            continue
    return readers


def _count_newlines(path: str, start: int) -> int:
    count = 0
    try:
        with open(path, "rb") as handle:
            handle.seek(max(0, start))
            for block in iter(lambda: handle.read(1 << 20), b""):
                count += block.count(b"\n")
    except OSError:
        pass
    return count


def _rotate_journal_locked(home: str, journal: str, size: int) -> int:
    """Caller holds the journal lock. Returns the new file's size, or -1 when
    the rotation is held for a reader that has not finished live.jsonl.1."""
    older = journal + ".1"
    try:
        older_ino: Optional[str] = str(os.stat(older).st_ino)
    except OSError:
        older_ino = None
    lost = 0
    behind: list[tuple[int, str, int]] = []
    if older_ino is not None:
        behind = [reader for reader in _live_readers(home) if reader[1] == older_ino]
        if behind:
            if size < max(_live_journal_max_bytes() * _LIVE_JOURNAL_HOLD_FACTOR, _LIVE_JOURNAL_HOLD_MIN_BYTES):
                return -1
            lost = _count_newlines(older, min(offset for _pid, _ino, offset in behind))
    os.replace(journal, older)
    if not lost:
        return 0
    # The readers left behind now start at the top of the new live.jsonl.1, so
    # it is held for them again, and they reach the gap line after it.
    try:
        moved = str(os.stat(older).st_ino)
    except OSError:
        moved = None
    for pid, _ino, _offset in behind if moved is not None else []:
        cursor = os.path.join(home, "live.readers", f"{pid}.json")
        temporary = f"{cursor}.{os.getpid()}.{os.urandom(6).hex()}.tmp"
        try:
            with open(temporary, "w", encoding="utf-8") as handle:
                json.dump({"pid": pid, "ino": moved, "offset": 0}, handle)
            os.replace(temporary, cursor)
        except OSError:
            try:
                os.unlink(temporary)
            except OSError:
                pass
    gap = _journal_gap_line("rotation_forced", lost)
    with open(journal, "a", encoding="utf-8") as handle:
        handle.write(gap)
    return len(gap.encode("utf-8"))


def _write_journal(home: str, text: str) -> None:
    """Caller holds the journal lock of `home`. Appends the lines in `text` in
    order; the size is checked before each line, so a file passes the limit by
    at most one line."""
    journal = os.path.join(home, "live.jsonl")
    limit = _live_journal_max_bytes()
    try:
        size = os.stat(journal).st_size
    except OSError:
        size = 0
    held = False
    chunk: list[str] = []
    for line in text.splitlines(keepends=True):
        if not held and size >= limit:
            if chunk:
                with open(journal, "a", encoding="utf-8") as handle:
                    handle.write("".join(chunk))
                chunk = []
            after = _rotate_journal_locked(home, journal, size)
            if after < 0:
                held = True
            else:
                size = after
        chunk.append(line)
        size += len(line.encode("utf-8"))
    if chunk:
        with open(journal, "a", encoding="utf-8") as handle:
            handle.write("".join(chunk))
    try:
        os.chmod(journal, 0o600)
    except OSError:
        pass


# Journal lines are buffered per process and written by a background thread
# every _JOURNAL_FLUSH_S, at once when _JOURNAL_BATCH lines wait, and at exit
# (VAN-584). A known destination's caller thread never writes them. A first
# sighting tries to write at once, without waiting for any lock.
_JOURNAL_FLUSH_S = 0.25
_JOURNAL_BATCH = 64
_journal_buf: list[tuple[str, str]] = []  # (home, line), in call order
_journal_buf_lock = threading.Lock()
# Held while lines leave the buffer and reach the file, so writers keep order.
_journal_write_lock = threading.Lock()
_journal_wake = threading.Event()
_journal_flusher: Optional[threading.Thread] = None


def _flush_journal_locked(budget_s: float) -> bool:
    """Caller holds _journal_write_lock. Returns False when a journal lock was
    busy and lines are still buffered."""
    while True:
        with _journal_buf_lock:
            if _journal_buf:
                home = _journal_buf[0][0]
                count = 0
                while count < len(_journal_buf) and _journal_buf[count][0] == home:
                    count += 1
            elif _journal_gaps:
                home, count = next(iter(_journal_gaps)), 0
            else:
                return True
        try:
            lock = _take_journal_lock(home, budget_s)
        except OSError:
            with _journal_buf_lock:
                del _journal_buf[:count]
                _journal_gaps.pop(home, None)
                _journal_dropped["write_error"] += count
            continue
        if lock is None:
            return False
        try:
            with _journal_buf_lock:
                lines = [line for _home, line in _journal_buf[:count]]
                del _journal_buf[:count]
                gap = _journal_gaps.pop(home, 0)
            if gap:
                lines.append(_journal_gap_line("queue_full", gap))
            try:
                _write_journal(home, "".join(lines))
            except OSError:
                with _journal_buf_lock:
                    _journal_dropped["write_error"] += count
        finally:
            _release_lock(lock)


def _flush_journal(budget_s: float = _JOURNAL_EXIT_BUDGET_S) -> bool:
    with _journal_write_lock:
        return _flush_journal_locked(budget_s)


def _journal_flusher_loop() -> None:
    wait = _JOURNAL_FLUSH_S
    while True:
        _journal_wake.wait(wait)
        _journal_wake.clear()
        with _journal_write_lock:
            done = _flush_journal_locked(0)
        wait = _JOURNAL_FLUSH_S if done else _JOURNAL_RETRY_S


def _buffer_journal(home: str, event: dict[str, Any]) -> None:
    global _journal_flusher
    start = None
    with _journal_buf_lock:
        if len(_journal_buf) >= _JOURNAL_QUEUE_MAX:
            _journal_dropped["queue_full"] += 1
            _journal_gaps[home] = _journal_gaps.get(home, 0) + 1
        else:
            _journal_buf.append((home, json.dumps(event) + "\n"))
        full = len(_journal_buf) >= _JOURNAL_BATCH
        if _journal_flusher is None or not _journal_flusher.is_alive():
            start = threading.Thread(target=_journal_flusher_loop, name="vantio-live-journal", daemon=True)
            _journal_flusher = start
    if start is not None:
        start.start()
    if full:
        _journal_wake.set()


def _append_journal(home: str, event: dict[str, Any]) -> None:
    """A first sighting's line: queued behind earlier lines, so the file keeps
    call order, and written now when no flush is running and the journal lock
    is free. Otherwise the background thread writes it soon. Never waits."""
    _buffer_journal(home, event)
    _try_flush_journal_now()


def _try_flush_journal_now() -> None:
    if _journal_write_lock.acquire(blocking=False):
        try:
            done = _flush_journal_locked(0)
        finally:
            _journal_write_lock.release()
        if done:
            return
    _journal_wake.set()


def _report_journal_drops() -> None:
    counts = [(reason, n) for reason, n in _journal_dropped.items() if n > 0]
    if not counts:
        return
    total = sum(n for _reason, n in counts)
    detail = ", ".join(f"{reason}={n}" for reason, n in counts)
    try:
        sys.stderr.write(f"[ ∅ VANTIO ] live journal: {total} line(s) not written ({detail})\n")
    except Exception:
        pass


def _record_first_sighting(
    key: tuple[str, str, str, str], rec: dict[str, Any], home: str, program: str, host: str, trace_id: Optional[str],
    flush: bool = True,
) -> None:
    """Caller holds the seen lock of `home`."""
    allow_path = os.path.join(home, "allowlist.json")
    allowlist: dict[str, Any] = {}
    if os.path.isfile(allow_path):
        with open(allow_path, encoding="utf-8") as handle:
            parsed = json.load(handle)
        if isinstance(parsed, dict):
            allowlist = parsed
    seen_path = os.path.join(home, "seen-destinations.json")
    pairs: list[dict[str, Any]] = []
    if os.path.isfile(seen_path):
        with open(seen_path, encoding="utf-8") as handle:
            parsed = json.load(handle)
        if isinstance(parsed, dict) and isinstance(parsed.get("pairs"), list):
            pairs = list(parsed["pairs"])
    pair_key = ("connection", program, host)
    known = {
        (str(pair.get("kind") or "connection"), str(pair.get("program") or ""), str(pair.get("destination") or ""))
        for pair in pairs
        if isinstance(pair, dict)
    }
    fresh = pair_key not in known and not _allowlist_suppresses(host, allowlist)
    if pair_key not in known:
        pairs.append({
            "kind": "connection",
            "program": program,
            "destination": host,
            "display": host,
            "first_ts": rec.get("ts"),
            "trace_id": trace_id or _trace_id or None,
            "alerted": fresh,
        })
        # Own temp name (pid plus random), so writers never rename each
        # other's half-written file.
        temporary = f"{seen_path}.{os.getpid()}.{os.urandom(6).hex()}.tmp"
        try:
            with open(temporary, "w", encoding="utf-8") as handle:
                json.dump({"schema": "vantio.optics.seen_destinations.v1", "pairs": pairs}, handle)
                handle.write("\n")
            os.chmod(temporary, 0o600)
            os.replace(temporary, seen_path)
        except BaseException:
            try:
                os.unlink(temporary)
            except OSError:
                pass
            raise
    with _live_lock:
        _live_known.add(key)
    event = _live_event(rec, program, host, fresh, trace_id)
    if flush:
        _append_journal(home, event)
    else:
        _buffer_journal(home, event)
    if fresh:
        sys.stderr.write(
            "New destination\n"
            f"  First connection: {event['clock']}\n"
            f"  Destination: {host}\n"
            f"  Program: {program}\n\n"
        )


def _take_live_pending(home: str, draining: bool = False) -> list[tuple[tuple[str, str, str, str], dict[str, Any], str, str, str, float, Optional[str]]]:
    global _live_pending, _live_pending_keys
    with _live_lock:
        items = [item for item in _live_pending if item[2] == home]
        _live_pending = [item for item in _live_pending if item[2] != home]
        _live_pending_keys = {item[0] for item in _live_pending}
        if draining:
            _live_draining.update(item[0] for item in items)
    return items


def _drain_live_round(budget_s: float) -> bool:
    """Try each waiting home's lock once. Returns True while sightings wait."""
    with _live_drain_lock:
        return _drain_live_round_locked(budget_s)


def _drain_live_round_locked(budget_s: float) -> bool:
    with _live_lock:
        homes: dict[str, float] = {}
        for item in _live_pending:
            homes.setdefault(item[2], item[5])
    now = time.monotonic()
    for home, oldest in homes.items():
        lock = os.path.join(home, "seen.lock")
        try:
            held = _try_seen_lock(lock)
        except OSError as exc:
            for _item in _take_live_pending(home):
                _journal_dropped["sighting_failed"] += 1
                sys.stderr.write(f"[ ∅ VANTIO ] could not record the live destination: {exc}\n")
            continue
        if not held:
            if now - oldest > budget_s:
                for _item in _take_live_pending(home):
                    _journal_dropped["sighting_failed"] += 1
                    sys.stderr.write("[ ∅ VANTIO ] could not record the live destination: seen destination file is busy\n")
            continue
        taken = []
        try:
            taken = _take_live_pending(home, draining=True)
            for key, rec, item_home, program, host, _queued, item_trace in taken:
                try:
                    with _live_lock:
                        known = key in _live_known
                    if known:
                        # Recorded earlier in this drain: no second seen-file read or write.
                        _buffer_journal(item_home, _live_event(rec, program, host, False, item_trace))
                        continue
                    _record_first_sighting(key, rec, item_home, program, host, item_trace, flush=False)
                except Exception as exc:
                    _journal_dropped["sighting_failed"] += 1
                    sys.stderr.write(f"[ ∅ VANTIO ] could not record the live destination: {exc}\n")
            # The drained lines in one journal write (never waits for the lock).
            _try_flush_journal_now()
        finally:
            with _live_lock:
                _live_draining.difference_update(item[0] for item in taken)
            _release_lock(lock)
    with _live_lock:
        return bool(_live_pending)


def _drain_live_pending(budget_s: float) -> None:
    """Record waiting first sightings. Sleeps between rounds, so it runs only
    on the worker thread or at exit, never on a caller's path."""
    pause = 0.001
    while _drain_live_round(budget_s):
        time.sleep(pause)
        pause = min(0.05, pause * 2)


def _live_worker_loop() -> None:
    while True:
        _live_wake.wait()
        _live_wake.clear()
        _drain_live_pending(_LIVE_WORKER_BUDGET_S)


def _ensure_live_worker() -> None:
    global _live_worker
    with _live_lock:
        if _live_worker is not None and _live_worker.is_alive():
            _live_wake.set()
            return
        worker = threading.Thread(target=_live_worker_loop, name="vantio-live-seen", daemon=True)
        _live_worker = worker
    worker.start()
    _live_wake.set()


def _flush_live_at_exit() -> None:
    # Anything still waiting at exit gets a short, final wait for the lock.
    with _live_lock:
        for index, item in enumerate(_live_pending):
            _live_pending[index] = item[:5] + (time.monotonic(),) + item[6:]
    _drain_live_pending(_LIVE_EXIT_BUDGET_S)
    with _journal_write_lock:
        if not _flush_journal_locked(_JOURNAL_EXIT_BUDGET_S):
            with _journal_buf_lock:
                _journal_dropped["exit_timeout"] += len(_journal_buf)
                _journal_buf.clear()
                _journal_gaps.clear()
    _report_journal_drops()


atexit.register(_flush_live_at_exit)


def _live_after_fork_in_child() -> None:
    """The parent's worker thread and its lock state do not exist in a child (VAN-492)."""
    global _live_lock, _live_worker, _live_wake, _live_pending, _live_pending_keys, _live_drain_lock
    global _journal_buf, _journal_buf_lock, _journal_write_lock, _journal_wake, _journal_flusher
    global _journal_gaps, _journal_dropped, _live_deferred
    _live_lock = threading.Lock()
    # The parent writes its own buffered lines; the child starts empty.
    _journal_buf = []
    _journal_gaps = {}
    _journal_dropped = {reason: 0 for reason in _journal_dropped}
    _live_deferred = [0]
    _journal_buf_lock = threading.Lock()
    _journal_write_lock = threading.Lock()
    _journal_wake = threading.Event()
    _journal_flusher = None
    _live_drain_lock = threading.Lock()
    _live_wake = threading.Event()
    _live_worker = None
    # The parent still owns its queued sightings; the child does not repeat them.
    _live_pending = []
    _live_pending_keys = set()
    _live_draining.clear()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_live_after_fork_in_child)


_LIVE_JOURNAL_MAX_BYTES_DEFAULT = 64 * 1024 * 1024
_LIVE_JOURNAL_MAX_BYTES_MIN = 4096


def _live_journal_max_bytes(value: Optional[str] = None) -> int:
    """VANTIO_LIVE_JOURNAL_MAX_BYTES. Same rule as liveJournalMaxBytes in the CLI."""
    if value is None:
        value = os.environ.get("VANTIO_LIVE_JOURNAL_MAX_BYTES", "")
    raw = str(value).strip()
    if not (raw.isascii() and raw.isdigit()):
        return _LIVE_JOURNAL_MAX_BYTES_DEFAULT
    return max(_LIVE_JOURNAL_MAX_BYTES_MIN, int(raw))


def _note_live(rec: dict[str, Any], trace_id: Optional[str] = None) -> None:
    """Record the destination while the call is happening. Does not stop the call."""
    try:
        host = str(rec.get("hostname") or "").strip().lower()
        if not host or "/" in host or " " in host:
            return
        home = _vantio_home()
        program = _program_label()
        key = (home, "connection", program, host)
        with _live_lock:
            known = key in _live_known and key not in _live_pending_keys and key not in _live_draining
            waiting = any(item[2] == home for item in _live_pending)
        if known:
            # Seen by this process already: no seen lock, no seen-file write.
            _buffer_journal(home, _live_event(rec, program, host, False, trace_id))
            return
        os.makedirs(home, mode=0o700, exist_ok=True)
        lock = os.path.join(home, "seen.lock")
        if not waiting and _try_seen_lock(lock):
            try:
                _record_first_sighting(key, rec, home, program, host, trace_id)
            finally:
                _release_lock(lock)
            return
        # The lock is busy (or sightings for this home are already waiting,
        # to keep their order): hand it to the background thread. Never sleep here.
        with _live_lock:
            _live_deferred[0] += 1
            _live_pending.append((key, dict(rec), home, program, host, time.monotonic(), trace_id))
            _live_pending_keys.add(key)
        _ensure_live_worker()
    except Exception as exc:
        sys.stderr.write(f"[ ∅ VANTIO ] could not record the live destination: {exc}\n")


# Machine-token gloss. Customer observed-outcome lines are chosen in _outcome
# from the HTTP status or transport kind, not from APPLICATION_ERROR's gloss.
_STATUS_HUMAN = {
    "OBSERVED": "Observed",
    "NOT_OBSERVED": "Not observed",
    "UNSUPPORTED": "Unsupported",
    "UNAVAILABLE": "Unavailable",
    "APPLICATION_ERROR": "Application error",
    "OPTICS_ERROR": "Optics error",
    "PARTIAL": "Partial",
    "SUCCESS": "Successful",
}


def _human_status(token: str) -> str:
    return _STATUS_HUMAN.get(token, "Unavailable")


def _normalize_http_status(status: Any) -> Optional[int]:
    """Integer HTTP status, or None when the value is not an integer code."""
    if isinstance(status, bool) or status is None or status == "":
        return None
    if isinstance(status, int):
        return status
    if isinstance(status, float):
        return int(status) if status.is_integer() else None
    try:
        return int(str(status).strip())
    except (TypeError, ValueError):
        return None


def _application_status(status: Any) -> str:
    """Application outcome from the raw HTTP status. 200–399 success, 400–599 error."""
    n = _normalize_http_status(status)
    if n is None:
        return "UNAVAILABLE"
    if 200 <= n < 400:
        return "SUCCESS"
    if 400 <= n <= 599:
        return "APPLICATION_ERROR"
    return "UNAVAILABLE"


def _ok_for_http_status(status: Any) -> bool:
    """True only for HTTP 200–399. 4xx and 5xx are not ok."""
    n = _normalize_http_status(status)
    return n is not None and 200 <= n < 400


def _http_status_from_exception(exc: BaseException) -> Optional[int]:
    """HTTP status carried by an HTTP-error exception, else None.

    urllib raises HTTPError for 4xx/5xx. requests, httpx, and aiohttp raise
    status errors only when the caller asks. A timeout or refused connection
    has no HTTP status.
    """
    if isinstance(exc, urllib.error.HTTPError):
        return _normalize_http_status(getattr(exc, "code", None))
    response = getattr(exc, "response", None)
    if response is not None:
        for attr in ("status_code", "status", "code"):
            n = _normalize_http_status(getattr(response, attr, None))
            if n is not None and 100 <= n <= 599:
                return n
    if type(exc).__name__ == "ClientResponseError":
        n = _normalize_http_status(getattr(exc, "status", None))
        if n is not None and 100 <= n <= 599:
            return n
    return None


def _duration_ms(t0: float) -> int:
    return max(0, int((time.time() - t0) * 1000))


# Request and response sizes for the HTTP call in progress (VAN-589). Set by
# _dispatch_gate and _account_response_bytes, taken by the _record_http_*
# helpers. A ContextVar keeps two asyncio tasks on one thread apart.
_req_bytes_cv: ContextVar[Optional[int]] = ContextVar("vantio_req_bytes", default=None)
_resp_bytes_cv: ContextVar[Optional[int]] = ContextVar("vantio_resp_bytes", default=None)


def _request_size(body: Any) -> Optional[int]:
    """Body length when it is in memory. None (unknown) for no body object or a stream."""
    if isinstance(body, (bytes, bytearray)):
        return len(body)
    if isinstance(body, str):
        return len(body.encode("utf-8"))
    return None


def _take_sizes(extra: dict[str, Any]) -> None:
    req = _req_bytes_cv.get()
    resp = _resp_bytes_cv.get()
    _req_bytes_cv.set(None)
    _resp_bytes_cv.set(None)
    extra.setdefault("request_bytes", req)
    extra.setdefault("bytes", resp)


def _record_http_response(
    hostname: str,
    action: str,
    mediation: str,
    status: Any,
    t0: float,
    **extra: Any,
) -> None:
    _take_sizes(extra)
    _record(
        hostname,
        action,
        mediation,
        status=_normalize_http_status(status),
        ok=_ok_for_http_status(status),
        duration_ms=_duration_ms(t0),
        **extra,
    )


def _record_http_exception(
    hostname: str,
    mediation: str,
    exc: BaseException,
    t0: float,
    *,
    record_send: bool,
    action: str,
    **extra: Any,
) -> None:
    """Store an HTTP error as an application outcome. Network failures stay network_error.

    A final HTTP status on this exception wins over a transport error nested
    in its chain. The walk does not invent a status from a handled retry.
    """
    status = _http_status_from_exception(exc)
    if status is not None:
        if record_send:
            _record_http_response(
                hostname,
                action,
                mediation,
                status,
                t0,
                **extra,
            )
        return
    _take_sizes(extra)
    kind, phrase = classify_exception(exc)
    fields: dict[str, Any] = {
        **extra,
        "ok": False,
        "duration_ms": _duration_ms(t0),
        "error_class": type(exc).__name__,
        "failure_kind": kind,
        "failure_response": phrase,
    }
    if kind != "wrapped":
        fields["error"] = "network_error"
    _record(hostname, "OBSERVED", mediation, **fields)


def _rollup_status(calls: list[dict[str, Any]]) -> tuple[str, str]:
    if not calls:
        return "NOT_OBSERVED", "NOT_OBSERVED"
    apps = {_application_status(call.get("status")) for call in calls}
    application = next(iter(apps)) if len(apps) == 1 else "PARTIAL"
    return "SUCCESS", application


def _record(
    hostname: Optional[str],
    action: str,
    mediation: str,
    **extra: Any,
) -> dict[str, Any]:
    rec = {
        "hostname": hostname,
        "provider": extra.pop("provider", "other"),
        "action": action,
        "mediation": mediation,
        "ts": datetime.now(timezone.utc).isoformat(),
        **extra,
    }
    # Every record passes here before it is stored or written (VAN-592).
    rec["hostname"] = mask_host(rec["hostname"])
    if "path" in rec:
        rec["path"] = mask_path(rec["path"])
    for key in ("error", "error_class"):
        if key in rec:
            rec[key] = mask_text(rec[key])
    # A call with no known host never gets the success word (VAN-394). It gets
    # the token the run summary uses for a run with nothing counted.
    optics = "SUCCESS" if hostname else "NOT_OBSERVED"
    application = _application_status(rec.get("status"))
    rec["opticsStatus"] = optics
    rec["applicationStatus"] = application
    rec["opticsLabel"] = _human_status(optics)
    apply_customer_outcome(rec)
    _append(rec)
    return rec


def _dispatch_gate(
    hostname: str,
    port: Optional[str],
    path: str,
    body: Any,
    _mediation: str,
) -> tuple[str, Any, list[str], bool]:
    """Return (kind, body, redactions, record_send).

    kind is pass or send. Optics does not block, dry-run, or rewrite the body.
    record_send is true when the caller should store an observation.
    """
    _, _, length = _body_to_text(body)
    _req_bytes_cv.set(_request_size(body))
    _resp_bytes_cv.set(None)
    if _decide(hostname, port, path, length) == "pass":
        return "pass", body, [], False
    return "send", body, [], True


def _account_response_bytes(headers: Any) -> None:
    """Record the response Content-Length for the call (VAN-589). No spend estimate (VAN-583)."""
    if not headers:
        return
    try:
        cl = headers.get("content-length") if hasattr(headers, "get") else None
        if cl:
            n = int(cl)
            if n >= 0:
                _resp_bytes_cv.set(n)
    except (TypeError, ValueError, AttributeError):
        return


def _urllib_method(url: Any, data: Any) -> str:
    """Return the method urllib will send for urlopen(url, data) or opener.open.

    Same rule as urllib.request.Request.get_method: an explicit Request.method
    wins; otherwise POST when there is a body (data passed in, or the
    Request's own data), else GET. The Request is not modified.
    """
    try:
        if hasattr(url, "get_method"):
            # A Request subclass can override get_method(). urllib sends what
            # that returns, so ask it. The stock Request is handled below so
            # that data passed to urlopen() next to a Request still counts.
            if type(url).get_method is not urllib.request.Request.get_method:
                return str(url.get_method()).upper()
            explicit = getattr(url, "method", None)
            if explicit:
                return str(explicit).upper()
            has_body = data is not None or getattr(url, "data", None) is not None
            return "POST" if has_body else "GET"
    except Exception:
        pass
    return "POST" if data is not None else "GET"


def _observe_urlopen(url, data=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT, *args, **kwargs):
    # The default must be the stdlib's sentinel, not None: None means "no
    # timeout" and would override socket.setdefaulttimeout (VAN-384).
    hostname, port, path = _host_port_from_url(url)
    try:
        raw_url = url
        if hasattr(url, "full_url"):
            raw_url = url.full_url
        scheme = "https" if str(raw_url).startswith("https") else "http"
    except Exception:
        scheme = "https"

    body = data if data is not None else getattr(url, "data", None)
    kind, payload, redactions, record_send = _dispatch_gate(
        hostname, port, path, body, "python_urllib"
    )
    if kind == "pass":
        return _http_orig(_orig_urlopen, url, data, timeout, *args, **kwargs)

    t0 = time.time()
    try:
        resp = _http_orig(_orig_urlopen, url, data, timeout, *args, **kwargs)
        _account_response_bytes(getattr(resp, "headers", None))
        if record_send:
            action = "OBSERVED"
            _record_http_response(
                hostname,
                action,
                "python_urllib",
                getattr(resp, "status", None) or getattr(resp, "code", None),
                t0,
                method=_urllib_method(url, data),
                path=path,
                scheme=scheme,
            )
        return resp
    except Exception as exc:
        _record_http_exception(
            hostname,
            "python_urllib",
            exc,
            t0,
            record_send=record_send,
            action="OBSERVED",
            method=_urllib_method(url, data),
            path=path,
            scheme=scheme,
        )
        raise


def _observe_opener_open(self, fullurl, data=None, timeout=socket._GLOBAL_DEFAULT_TIMEOUT):  # type: ignore[no-untyped-def]
    if _http_owns():
        return _orig_opener_open(self, fullurl, data, timeout)
    hostname, port, path = _host_port_from_url(fullurl)
    try:
        raw_url = fullurl
        if hasattr(fullurl, "full_url"):
            raw_url = fullurl.full_url
        scheme = "https" if str(raw_url).startswith("https") else "http"
    except Exception:
        scheme = "https"
    body = data if data is not None else getattr(fullurl, "data", None)
    kind, payload, redactions, record_send = _dispatch_gate(
        hostname, port, path, body, "python_urllib"
    )
    if kind == "pass":
        return _http_orig(_orig_opener_open, self, fullurl, data, timeout)
    t0 = time.time()
    try:
        resp = _http_orig(_orig_opener_open, self, fullurl, data, timeout)
        _account_response_bytes(getattr(resp, "headers", None))
        if record_send:
            action = "OBSERVED"
            _record_http_response(
                hostname,
                action,
                "python_urllib",
                getattr(resp, "status", None) or getattr(resp, "code", None),
                t0,
                method=_urllib_method(fullurl, data),
                path=path,
                scheme=scheme,
            )
        return resp
    except Exception as exc:
        _record_http_exception(
            hostname,
            "python_urllib",
            exc,
            t0,
            record_send=record_send,
            action="OBSERVED",
            method=_urllib_method(fullurl, data),
            path=path,
            scheme=scheme,
        )
        raise


def _install_opener() -> None:
    global _orig_opener_open
    if _orig_opener_open is not None:
        return
    _orig_opener_open = urllib.request.OpenerDirector.open
    urllib.request.OpenerDirector.open = _observe_opener_open  # type: ignore[assignment]


def _uninstall_opener() -> None:
    global _orig_opener_open
    try:
        if _orig_opener_open is not None:
            urllib.request.OpenerDirector.open = _orig_opener_open
    except Exception:
        pass
    _orig_opener_open = None


def _install_requests() -> None:
    global _orig_requests_send
    if _requests is None:
        return
    _orig_requests_send = _requests.sessions.Session.send

    def _observe_send(self, request, **kwargs):  # type: ignore[no-untyped-def]
        hostname, port, path = _host_port_from_url(getattr(request, "url", ""))
        body = getattr(request, "body", None)
        kind, payload, redactions, record_send = _dispatch_gate(
            hostname, port, path, body, "python_requests"
        )
        if kind == "pass":
            return _http_orig(_orig_requests_send, self, request, **kwargs)
        t0 = time.time()
        method = str(getattr(request, "method", "GET") or "GET").upper()
        scheme = "https" if str(getattr(request, "url", "")).startswith("https") else "http"
        try:
            resp = _http_orig(_orig_requests_send, self, request, **kwargs)
            _account_response_bytes(getattr(resp, "headers", None))
            if record_send:
                action = "OBSERVED"
                _record_http_response(
                    hostname,
                    action,
                    "python_requests",
                    getattr(resp, "status_code", None),
                    t0,
                    method=method,
                    path=path,
                    scheme=scheme,
                )
            return resp
        except Exception as exc:
            _record_http_exception(
                hostname,
                "python_requests",
                exc,
                t0,
                record_send=record_send,
                action="OBSERVED",
                method=method,
                path=path,
                scheme=scheme,
            )
            raise

    _requests.sessions.Session.send = _observe_send  # type: ignore[assignment]


def _uninstall_requests() -> None:
    global _orig_requests_send
    if _orig_requests_send is None:
        return
    try:
        if _requests is not None:
            _requests.sessions.Session.send = _orig_requests_send
    except Exception:
        pass
    _orig_requests_send = None


def _httpx_body(request: Any) -> Any:
    """Return the request body when httpx has it in memory, else None.

    `Request.content` raises `httpx.RequestNotRead` for a streaming body (a
    generator, an async iterator, or a multipart upload with a file). The body
    is only used for its length here, so a streaming body counts as unknown
    length instead of failing the user's call (VAN-384).
    """
    try:
        return request.content
    except Exception:
        return None


def _install_httpx() -> None:
    global _orig_httpx_sync_send, _orig_httpx_async_send
    if _httpx is None:
        return
    _orig_httpx_sync_send = _httpx.Client.send
    _orig_httpx_async_send = _httpx.AsyncClient.send

    def _observe_sync(self, request, **kwargs):  # type: ignore[no-untyped-def]
        hostname, port, path = _host_port_from_url(getattr(request, "url", ""))
        body = _httpx_body(request)
        kind, payload, redactions, record_send = _dispatch_gate(
            hostname, port, path, body, "python_httpx"
        )
        if kind == "pass":
            return _http_orig(_orig_httpx_sync_send, self, request, **kwargs)
        t0 = time.time()
        method = str(getattr(request, "method", "GET") or "GET").upper()
        scheme = "https" if str(request.url).startswith("https") else "http"
        try:
            resp = _http_orig(_orig_httpx_sync_send, self, request, **kwargs)
            _account_response_bytes(getattr(resp, "headers", None))
            if record_send:
                action = "OBSERVED"
                _record_http_response(
                    hostname,
                    action,
                    "python_httpx",
                    getattr(resp, "status_code", None),
                    t0,
                    method=method,
                    path=path,
                    scheme=scheme,
                )
            return resp
        except Exception as exc:
            _record_http_exception(
                hostname,
                "python_httpx",
                exc,
                t0,
                record_send=record_send,
                action="OBSERVED",
                method=method,
                path=path,
                scheme=scheme,
            )
            raise

    async def _observe_async(self, request, **kwargs):  # type: ignore[no-untyped-def]
        hostname, port, path = _host_port_from_url(getattr(request, "url", ""))
        body = _httpx_body(request)
        kind, payload, redactions, record_send = _dispatch_gate(
            hostname, port, path, body, "python_httpx"
        )
        if kind == "pass":
            return await _http_orig_async(_orig_httpx_async_send, self, request, **kwargs)
        t0 = time.time()
        method = str(getattr(request, "method", "GET") or "GET").upper()
        scheme = "https" if str(request.url).startswith("https") else "http"
        try:
            resp = await _http_orig_async(_orig_httpx_async_send, self, request, **kwargs)
            _account_response_bytes(getattr(resp, "headers", None))
            if record_send:
                action = "OBSERVED"
                _record_http_response(
                    hostname,
                    action,
                    "python_httpx",
                    getattr(resp, "status_code", None),
                    t0,
                    method=method,
                    path=path,
                    scheme=scheme,
                )
            return resp
        except Exception as exc:
            _record_http_exception(
                hostname,
                "python_httpx",
                exc,
                t0,
                record_send=record_send,
                action="OBSERVED",
                method=method,
                path=path,
                scheme=scheme,
            )
            raise

    _httpx.Client.send = _observe_sync  # type: ignore[assignment]
    _httpx.AsyncClient.send = _observe_async  # type: ignore[assignment]


def _uninstall_httpx() -> None:
    global _orig_httpx_sync_send, _orig_httpx_async_send
    if _orig_httpx_sync_send is None and _orig_httpx_async_send is None:
        return
    try:
        if _httpx is not None:
            if _orig_httpx_sync_send is not None:
                _httpx.Client.send = _orig_httpx_sync_send
            if _orig_httpx_async_send is not None:
                _httpx.AsyncClient.send = _orig_httpx_async_send
    except Exception:
        pass
    _orig_httpx_sync_send = None
    _orig_httpx_async_send = None


def _install_aiohttp() -> None:
    global _orig_aiohttp_request
    if _aiohttp is None:
        return
    _orig_aiohttp_request = _aiohttp.ClientSession._request

    async def _observe_request(self, method, str_or_url, **kwargs):  # type: ignore[no-untyped-def]
        hostname, port, path = _host_port_from_url(str_or_url)
        body = _aiohttp_request_body(kwargs)
        kind, payload, redactions, record_send = _dispatch_gate(
            hostname, port, path, body, "python_aiohttp"
        )
        if kind == "pass":
            return await _http_orig_async(_orig_aiohttp_request, self, method, str_or_url, **kwargs)
        send_kwargs = dict(kwargs)
        t0 = time.time()
        method_s = str(method or "GET").upper()
        try:
            raw = str(str_or_url)
        except Exception:
            raw = ""
        scheme = "https" if raw.startswith("https") else "http"
        try:
            resp = await _http_orig_async(_orig_aiohttp_request, self, method, str_or_url, **send_kwargs)
            _account_response_bytes(getattr(resp, "headers", None))
            if record_send:
                action = "OBSERVED"
                _record_http_response(
                    hostname,
                    action,
                    "python_aiohttp",
                    getattr(resp, "status", None),
                    t0,
                    method=method_s,
                    path=path,
                    scheme=scheme,
                )
            return resp
        except Exception as exc:
            _record_http_exception(
                hostname,
                "python_aiohttp",
                exc,
                t0,
                record_send=record_send,
                action="OBSERVED",
                method=method_s,
                path=path,
                scheme=scheme,
            )
            raise

    _aiohttp.ClientSession._request = _observe_request  # type: ignore[assignment]


def _uninstall_aiohttp() -> None:
    global _orig_aiohttp_request
    if _orig_aiohttp_request is None:
        return
    try:
        if _aiohttp is not None:
            _aiohttp.ClientSession._request = _orig_aiohttp_request
    except Exception:
        pass
    _orig_aiohttp_request = None


def _addr_host_port(address: Any) -> tuple[Optional[str], Optional[str], bool]:
    """Return (hostname, port, is_ipc). Never raises."""
    try:
        if isinstance(address, bytes):
            address = address.decode("utf-8", "replace")
        if isinstance(address, str):
            return None, None, True
        if isinstance(address, (tuple, list)) and address:
            host = address[0]
            port = address[1] if len(address) > 1 else None
            if isinstance(host, bytes):
                host = host.decode("utf-8", "replace")
            if isinstance(host, str) and ("/" in host or host.startswith("\0")):
                return None, None, True
            hostname = str(host).replace("[", "").replace("]", "") if host else None
            return hostname, (str(port) if port is not None else None), False
    except Exception:
        return None, None, False
    return None, None, False


def _gate_socket_dest(hostname: Optional[str], port: Optional[str]) -> tuple[str, bool]:
    """Return (decision, record_after).

    decision is pass or connect. record_after is true when the caller should
    time the real connect and store that duration.
    """
    if not hostname or _http_owns() or _is_control_plane_dest(hostname, port):
        return "pass", False
    kind, _payload, _redactions, record_send = _dispatch_gate(
        hostname, port, "/", None, "python_socket"
    )
    if kind == "pass":
        return "pass", False
    return "connect", bool(record_send)


def _record_socket_timing(
    hostname: str,
    t0: float,
    *,
    ok: bool,
    error_class: Optional[str] = None,
) -> None:
    action = "OBSERVED"
    extra: dict[str, Any] = {
        "ok": ok,
        "duration_ms": max(0, int((time.perf_counter() - t0) * 1000)),
    }
    if not ok:
        kind, phrase = socket_failure(error_class or "OSError")
        extra["error"] = "network_error"
        extra["error_class"] = error_class or "OSError"
        extra["failure_kind"] = kind
        extra["failure_response"] = phrase
    _record(hostname, action, "python_socket", **extra)


def _observe_socket_connect(self: Any, address: Any, *args: Any, **kwargs: Any) -> Any:
    hostname, port, ipc = _addr_host_port(address)
    if ipc:
        return _orig_socket_connect(self, address, *args, **kwargs)
    decision, record_after = _gate_socket_dest(hostname, port)
    if decision != "connect" or not record_after:
        return _orig_socket_connect(self, address, *args, **kwargs)
    t0 = time.perf_counter()
    try:
        result = _orig_socket_connect(self, address, *args, **kwargs)
    except Exception as exc:
        _record_socket_timing(hostname or "", t0, ok=False, error_class=type(exc).__name__)
        raise
    _record_socket_timing(hostname or "", t0, ok=True)
    return result


def _observe_socket_connect_ex(self: Any, address: Any) -> Any:
    hostname, port, ipc = _addr_host_port(address)
    if ipc:
        return _orig_socket_connect_ex(self, address)
    decision, record_after = _gate_socket_dest(hostname, port)
    if decision != "connect" or not record_after:
        return _orig_socket_connect_ex(self, address)
    t0 = time.perf_counter()
    try:
        rc = _orig_socket_connect_ex(self, address)
    except Exception as exc:
        _record_socket_timing(hostname or "", t0, ok=False, error_class=type(exc).__name__)
        raise
    if rc:
        _record_socket_timing(hostname or "", t0, ok=False, error_class="connect_ex")
    else:
        _record_socket_timing(hostname or "", t0, ok=True)
    return rc


def _observe_ssl_connect(self: Any, address: Any, *args: Any, **kwargs: Any) -> Any:
    hostname, port, ipc = _addr_host_port(address)
    if ipc:
        with _http_handled():
            return _orig_ssl_connect(self, address, *args, **kwargs)
    decision, record_after = _gate_socket_dest(hostname, port)
    if decision != "connect" or not record_after or _orig_ssl_connect is None:
        with _http_handled():
            return _orig_ssl_connect(self, address, *args, **kwargs)
    t0 = time.perf_counter()
    try:
        with _http_handled():
            result = _orig_ssl_connect(self, address, *args, **kwargs)
    except Exception as exc:
        _record_socket_timing(hostname or "", t0, ok=False, error_class=type(exc).__name__)
        raise
    _record_socket_timing(hostname or "", t0, ok=True)
    return result


def _observe_create_connection(address: Any, *args: Any, **kwargs: Any) -> Any:
    hostname, port, ipc = _addr_host_port(address)
    if ipc:
        with _http_handled():
            return _orig_create_connection(address, *args, **kwargs)
    decision, record_after = _gate_socket_dest(hostname, port)
    if decision != "connect" or not record_after:
        with _http_handled():
            return _orig_create_connection(address, *args, **kwargs)
    t0 = time.perf_counter()
    try:
        with _http_handled():
            result = _orig_create_connection(address, *args, **kwargs)
    except Exception as exc:
        _record_socket_timing(hostname or "", t0, ok=False, error_class=type(exc).__name__)
        raise
    _record_socket_timing(hostname or "", t0, ok=True)
    return result


def _observe_getaddrinfo(host: Any, port: Any, *args: Any, **kwargs: Any) -> Any:
    result = _orig_getaddrinfo(host, port, *args, **kwargs)
    try:
        name = host.decode("ascii", "replace") if isinstance(host, (bytes, bytearray)) else str(host or "")
        name = name.strip().lower().rstrip(".")
        if name and _in_scope(name, None if port is None else str(port)):
            with _remote_addresses_lock:
                seen = _remote_addresses.get(name)
                if seen is None and len(_remote_addresses) < _REMOTE_ADDRESS_HOSTS:
                    seen = _remote_addresses.setdefault(name, set())
                for item in result if seen is not None else ():
                    sockaddr = item[4] if len(item) > 4 else None
                    if len(seen) >= _REMOTE_ADDRESSES_PER_HOST:
                        break
                    if isinstance(sockaddr, tuple) and len(sockaddr) >= 2 and isinstance(sockaddr[0], str):
                        seen.add(f"{sockaddr[0].split('%', 1)[0]}|{int(sockaddr[1])}")
    except Exception:
        pass
    return result


def _remote_addresses_for(hostname: Any) -> list[dict[str, Any]]:
    name = str(hostname or "").strip().lower().rstrip(".")
    with _remote_addresses_lock:
        seen = sorted(_remote_addresses.get(name) or ())
    out: list[dict[str, Any]] = []
    for item in seen:
        address, _, port = item.rpartition("|")
        out.append({"address": address, "port": int(port)})
    return out


def _annotate_remote_addresses(calls: list[dict[str, Any]]) -> None:
    for call in calls:
        if not isinstance(call, dict) or "remote_addresses" in call:
            continue
        found = _remote_addresses_for(call.get("hostname"))
        if found:
            call["remote_addresses"] = found


def _install_socket() -> None:
    global _orig_socket_connect, _orig_socket_connect_ex, _orig_create_connection, _orig_ssl_connect, _orig_getaddrinfo
    if _orig_socket_connect is not None:
        return
    _orig_socket_connect = socket.socket.connect
    _orig_socket_connect_ex = socket.socket.connect_ex
    _orig_create_connection = socket.create_connection
    ssl_own = None
    try:
        ssl_own = ssl.SSLSocket.connect
        if ssl_own is _orig_socket_connect:
            ssl_own = None
    except Exception:
        ssl_own = None
    if _orig_getaddrinfo is None:
        _orig_getaddrinfo = socket.getaddrinfo
        socket.getaddrinfo = _observe_getaddrinfo  # type: ignore[assignment]
    socket.socket.connect = _observe_socket_connect  # type: ignore[method-assign]
    socket.socket.connect_ex = _observe_socket_connect_ex  # type: ignore[method-assign]
    socket.create_connection = _observe_create_connection  # type: ignore[assignment]
    if ssl_own is not None:
        _orig_ssl_connect = ssl_own
        ssl.SSLSocket.connect = _observe_ssl_connect  # type: ignore[method-assign]
    else:
        _orig_ssl_connect = None


def _uninstall_socket() -> None:
    global _orig_socket_connect, _orig_socket_connect_ex, _orig_create_connection, _orig_ssl_connect, _orig_getaddrinfo
    try:
        if _orig_socket_connect is not None:
            socket.socket.connect = _orig_socket_connect
        if _orig_socket_connect_ex is not None:
            socket.socket.connect_ex = _orig_socket_connect_ex
        if _orig_create_connection is not None:
            socket.create_connection = _orig_create_connection
        if _orig_ssl_connect is not None:
            ssl.SSLSocket.connect = _orig_ssl_connect
        if _orig_getaddrinfo is not None:
            socket.getaddrinfo = _orig_getaddrinfo  # type: ignore[assignment]
    except Exception:
        pass
    _orig_getaddrinfo = None
    _orig_socket_connect = None
    _orig_socket_connect_ex = None
    _orig_create_connection = None
    _orig_ssl_connect = None


def _http_conn_host_port(conn: Any) -> tuple[str, Optional[str]]:
    host = str(getattr(conn, "host", "") or "")
    port = getattr(conn, "port", None)
    return host, (str(port) if port is not None else None)


def _observe_http_client_request(
    self: Any,
    method: Any,
    url: Any,
    body: Any = None,
    headers: Any = None,
    encode_chunked: bool = False,
) -> Any:
    if _http_owns():
        return _orig_http_request(self, method, url, body, headers or {}, encode_chunked=encode_chunked)
    hostname, port = _http_conn_host_port(self)
    path = str(url or "/").split("?")[0] or "/"
    kind, payload, redactions, record_send = _dispatch_gate(
        hostname, port, path, body, "python_http_client"
    )
    if kind == "pass":
        return _http_orig(
            _orig_http_request, self, method, url, body, headers or {}, encode_chunked=encode_chunked
        )
    t0 = time.time()
    method_s = str(method or "GET").upper()
    try:
        resp = _http_orig(
            _orig_http_request, self, method, url, body, headers or {}, encode_chunked=encode_chunked
        )
        if record_send and getattr(self, "_vantio_pending", None) is None:
            action = "OBSERVED"
            rec = _record(
                hostname, action, "python_http_client", method=method_s, path=path, ok=True,
                duration_ms=int((time.time() - t0) * 1000),
            )
            _, _, nbytes = _body_to_text(body)
            self._vantio_pending = {"rec": rec, "path": path, "t0": t0, "request_bytes": nbytes}
        return resp
    except Exception as exc:
        _record_http_exception(
            hostname,
            "python_http_client",
            exc,
            t0,
            record_send=True,
            action="OBSERVED",
            method=method_s,
            path=path,
        )
        raise


def _observe_http_client_putrequest(
    self: Any,
    method: Any,
    url: Any,
    skip_host: bool = False,
    skip_accept_encoding: bool = False,
) -> Any:
    if _http_owns():
        return _orig_http_putrequest(self, method, url, skip_host, skip_accept_encoding)
    hostname, port = _http_conn_host_port(self)
    path = str(url or "/").split("?")[0] or "/"
    kind, _payload, _redactions, record_send = _dispatch_gate(
        hostname, port, path, None, "python_http_client"
    )
    if kind != "pass" and record_send and getattr(self, "_vantio_pending", None) is None:
        action = "OBSERVED"
        rec = _record(
            hostname, action, "python_http_client",
            method=str(method or "GET").upper(), path=path,
        )
        self._vantio_pending = {"rec": rec, "path": path, "t0": time.time(), "request_bytes": None}
    return _http_orig(_orig_http_putrequest, self, method, url, skip_host, skip_accept_encoding)


def _observe_http_client_getresponse(self: Any, *args: Any, **kwargs: Any) -> Any:
    global _generation
    if _http_owns():
        return _orig_http_getresponse(self, *args, **kwargs)
    pending = getattr(self, "_vantio_pending", None)
    try:
        resp = _orig_http_getresponse(self, *args, **kwargs)
    except Exception as exc:
        self._vantio_pending = None
        # The record was written when the request was sent. Without this it
        # would stay ok=True for a call the user saw fail (VAN-387).
        if pending and isinstance(pending.get("rec"), dict):
            try:
                kind, phrase = classify_exception(exc)
                rec = pending["rec"]
                _generation += 1
                rec["ok"] = False
                rec["duration_ms"] = _duration_ms(pending.get("t0") or time.time())
                rec["error_class"] = type(exc).__name__
                rec["failure_kind"] = kind
                rec["failure_response"] = phrase
                if kind != "wrapped":
                    rec["error"] = "network_error"
                apply_customer_outcome(rec)
            except Exception:
                pass
        raise
    self._vantio_pending = None
    if pending and isinstance(pending.get("rec"), dict):
        status = getattr(resp, "status", None)
        rec = pending["rec"]
        _generation += 1
        # Time to the response headers, not just to the end of the send.
        if pending.get("t0"):
            rec["duration_ms"] = _duration_ms(pending["t0"])
        rec["status"] = _normalize_http_status(status)
        rec["ok"] = _ok_for_http_status(status)
        rec["applicationStatus"] = _application_status(status)
        try:
            cl = resp.getheader("Content-Length") if hasattr(resp, "getheader") else None
            if cl is not None and str(cl).strip() != "":
                rec["bytes"] = int(cl)
        except (TypeError, ValueError):
            pass
        apply_customer_outcome(rec)
    return resp


def _install_http_client() -> None:
    global _orig_http_request, _orig_http_putrequest, _orig_http_getresponse
    if _orig_http_request is not None:
        return
    _orig_http_request = http.client.HTTPConnection.request
    _orig_http_putrequest = http.client.HTTPConnection.putrequest
    _orig_http_getresponse = http.client.HTTPConnection.getresponse
    http.client.HTTPConnection.request = _observe_http_client_request  # type: ignore[assignment]
    http.client.HTTPConnection.putrequest = _observe_http_client_putrequest  # type: ignore[assignment]
    http.client.HTTPConnection.getresponse = _observe_http_client_getresponse  # type: ignore[assignment]


def _uninstall_http_client() -> None:
    global _orig_http_request, _orig_http_putrequest, _orig_http_getresponse
    try:
        if _orig_http_request is not None:
            http.client.HTTPConnection.request = _orig_http_request
        if _orig_http_putrequest is not None:
            http.client.HTTPConnection.putrequest = _orig_http_putrequest
        if _orig_http_getresponse is not None:
            http.client.HTTPConnection.getresponse = _orig_http_getresponse
    except Exception:
        pass
    _orig_http_request = None
    _orig_http_putrequest = None
    _orig_http_getresponse = None


def _observe_urllib3_urlopen(self: Any, method: Any, url: Any, *args: Any, **kwargs: Any) -> Any:
    # urllib3 retries call urlopen again with extra positional arguments.
    # That re-entry is the same attempt; forward it unchanged.
    if _http_owns():
        return _orig_urllib3_request(self, method, url, *args, **kwargs)
    body = args[0] if args else kwargs.get("body")
    hostname, port = _http_conn_host_port(self)
    path = str(url or "/").split("?")[0] or "/"
    kind, payload, redactions, record_send = _dispatch_gate(
        hostname, port, path, body, "python_urllib3"
    )
    if kind == "pass":
        return _http_orig(_orig_urllib3_request, self, method, url, *args, **kwargs)
    call_args = args
    call_kwargs = kwargs
    t0 = time.time()
    method_s = str(method or "GET").upper()
    try:
        resp = _http_orig(
            _orig_urllib3_request, self, method, url, *call_args, **call_kwargs
        )
        if record_send:
            action = "OBSERVED"
            _record_http_response(
                hostname,
                action,
                "python_urllib3",
                getattr(resp, "status", None),
                t0,
                method=method_s,
                path=path,
            )
        return resp
    except Exception as exc:
        _record_http_exception(
            hostname,
            "python_urllib3",
            exc,
            t0,
            record_send=record_send,
            action="OBSERVED",
            method=method_s,
            path=path,
        )
        raise


def _install_urllib3() -> None:
    global _orig_urllib3_request
    if _urllib3 is None or _orig_urllib3_request is not None:
        return
    pool_mod = getattr(_urllib3, "connectionpool", None)
    if pool_mod is None:
        try:
            from urllib3 import connectionpool as pool_mod
        except ImportError:
            return
    pool_cls = getattr(pool_mod, "HTTPConnectionPool", None) if pool_mod is not None else None
    if pool_cls is None:
        return
    current = getattr(pool_cls, "urlopen", None)
    if current is None or current is _observe_urllib3_urlopen:
        return
    _orig_urllib3_request = current
    pool_cls.urlopen = _observe_urllib3_urlopen  # type: ignore[assignment]


def _uninstall_urllib3() -> None:
    global _orig_urllib3_request
    try:
        if _orig_urllib3_request is not None and _urllib3 is not None:
            pool_mod = getattr(_urllib3, "connectionpool", None)
            pool_cls = getattr(pool_mod, "HTTPConnectionPool", None) if pool_mod is not None else None
            if pool_cls is not None:
                pool_cls.urlopen = _orig_urllib3_request
    except Exception:
        pass
    _orig_urllib3_request = None


def _cmd_base(file: Any) -> str:
    try:
        name = os.path.basename(str(file or "")).lower()
        if name.endswith(".exe"):
            name = name[:-4]
        return name
    except Exception:
        return ""


def _tokenize_shell(s: str) -> list[str]:
    try:
        return shlex.split(str(s or ""), posix=True)
    except Exception:
        return []


def _strip_spawn_prefixes(tokens: list[str]) -> list[str]:
    i = 0
    n = len(tokens)
    while i < n:
        base = _cmd_base(tokens[i])
        if base not in ("env", "timeout", "nice"):
            return tokens[i:]
        i += 1
        if base == "env":
            while i < n:
                t = tokens[i]
                if t.startswith("-"):
                    if t in ("-u", "--unset") and i + 1 < n:
                        i += 2
                    else:
                        i += 1
                    continue
                if "=" in t:
                    i += 1
                    continue
                break
            continue
        if base == "timeout":
            while i < n and tokens[i].startswith("-"):
                if tokens[i] in ("-s", "--signal", "-k", "--kill-after") and i + 1 < n:
                    i += 2
                else:
                    i += 1
            if i < n:
                i += 1
            continue
        if base == "nice":
            if i < n and tokens[i] in ("-n", "--adjustment") and i + 1 < n:
                i += 2
            elif i < n and tokens[i].startswith("-") and tokens[i][1:].lstrip("-").isdigit():
                i += 1
            continue
    return tokens[i:] if i < n else []


def _canonical_cli_tool(base: str) -> Optional[str]:
    if base == "curl":
        return "curl"
    if base == "wget":
        return "wget"
    if base in ("http", "https", "httpie"):
        return "httpie"
    if base in ("aria2c", "aria2"):
        return "aria2c"
    return None


def _cli_from_tokens(tokens: list[str]) -> Optional[tuple[str, list[str], str]]:
    stripped = _strip_spawn_prefixes([str(t) for t in tokens])
    if not stripped:
        return None
    direct = _canonical_cli_tool(_cmd_base(stripped[0]))
    if direct:
        return direct, stripped[1:], _cmd_base(stripped[0])
    if _cmd_base(stripped[0]) not in ("sh", "bash", "dash", "zsh"):
        return None
    args = stripped[1:]
    try:
        c_idx = args.index("-c")
    except ValueError:
        return None
    if c_idx + 1 >= len(args):
        return None
    inner = _strip_spawn_prefixes(_tokenize_shell(args[c_idx + 1]))
    if not inner:
        return None
    tool = _canonical_cli_tool(_cmd_base(inner[0]))
    if not tool:
        return None
    return tool, inner[1:], _cmd_base(inner[0])


def _http_cli_from_spawn(command: Any, argv: Any) -> Optional[tuple[str, list[str], str]]:
    args = [str(a) for a in list(argv or [])]
    return _cli_from_tokens([str(command)] + args)


def _http_cli_from_exec(command: Any) -> Optional[tuple[str, list[str], str]]:
    tokens = _tokenize_shell(str(command or ""))
    if not tokens:
        return None
    return _cli_from_tokens(tokens)


def _http_cli_from_popen(args: Any, kwargs: dict[str, Any]) -> Optional[tuple[str, list[str], str]]:
    shell = bool(kwargs.get("shell"))
    if isinstance(args, bytes):
        args = args.decode("utf-8", "replace")
    if isinstance(args, str):
        if shell:
            return _http_cli_from_exec(args)
        return _cli_from_tokens([args])
    try:
        seq = list(args)
    except TypeError:
        return None
    if not seq:
        return None
    if shell:
        return _http_cli_from_exec(" ".join(str(x) for x in seq))
    return _cli_from_tokens([str(x) for x in seq])


def _stdin_byte_length(kwargs: Optional[dict[str, Any]]) -> int:
    kwargs = kwargs or {}
    data = kwargs.get("input")
    if data is not None:
        try:
            if isinstance(data, bytes):
                return len(data)
            if isinstance(data, str):
                enc = str(kwargs.get("encoding") or "utf-8")
                return len(data.encode(enc, "replace"))
        except Exception:
            return 0
    stdin = kwargs.get("stdin", None)
    fd: Optional[int] = None
    if stdin is None:
        try:
            fd = sys.stdin.fileno()
        except Exception:
            return 0
    elif stdin in (subprocess.PIPE, subprocess.DEVNULL):
        return 0
    elif isinstance(stdin, int):
        fd = stdin
    else:
        try:
            fd = stdin.fileno()
        except Exception:
            return 0
    try:
        st = os.fstat(fd)
        if stat.S_ISREG(st.st_mode):
            return int(st.st_size) or 0
    except Exception:
        return 0
    return 0


def _file_byte_length(rel: Any, stdin_size: int = 0) -> int:
    p = str(rel or "")
    if not p:
        return 0
    if p == "-":
        return int(stdin_size) or 0
    try:
        if os.path.isfile(p):
            return int(os.stat(p).st_size) or 0
    except Exception:
        return 0
    return 0


def _bytes_from_at_or_literal(value: Any, at_means_file: bool, stdin_size: int = 0) -> int:
    v = str(value if value is not None else "")
    if at_means_file and v.startswith("@"):
        return _file_byte_length(v[1:], stdin_size)
    return len(v.encode("utf-8"))


def _bytes_from_curl_form_value(value: Any, treat_at_as_file: bool, stdin_size: int = 0) -> int:
    v = str(value if value is not None else "")
    eq = v.find("=")
    rhs = v[eq + 1:] if eq >= 0 else v
    if not treat_at_as_file:
        return len(rhs.encode("utf-8"))
    if rhs.startswith("@") or rhs.startswith("<"):
        path = rhs[1:]
        semi = path.find(";")
        if semi >= 0:
            path = path[:semi]
        return _file_byte_length(path, stdin_size)
    return len(rhs.encode("utf-8"))


# Limits on what is read to find a URL (VAN-394). A curl -K config is read up
# to 1 MiB and a wget -i list up to 64 KiB (the list cap is as on main).
_CLI_CONFIG_CAP = 1024 * 1024
_CLI_LIST_CAP = 64 * 1024

_PER_PROCESS_PATH = re.compile(
    r"^/dev/(?:stdin|stdout|stderr|fd(?:/.*)?)$|^/proc/(?:self|thread-self|\d+)(?:/task/\d+)?/fd(?:/.*)?$"
)


def _is_per_process_path(path: str) -> bool:
    """True when the path reaches /dev/stdin, /dev/fd/N or /proc/<pid>/fd/N.

    VAN-459: other spellings reach the same descriptors: //dev/stdin,
    /dev/./stdin, /dev/../dev/stdin, a relative path, a link to /dev/stdin, or
    a path through a link to /dev or /dev/fd. The directory part is resolved
    with realpath and each link in the last part is followed by hand (up to
    40), checking every step. No file is opened here.
    """

    def plain(p: str) -> str:
        p = os.path.normpath(p)
        return "/" + p.lstrip("/") if p.startswith("/") else p

    cur = str(path or "")
    for _ in range(40):
        if _PER_PROCESS_PATH.match(cur) or _PER_PROCESS_PATH.match(plain(cur)):
            return True
        last = os.path.basename(cur)
        try:
            if last in ("", ".", ".."):
                full = plain(os.path.realpath(cur))
            else:
                full = os.path.join(plain(os.path.realpath(os.path.dirname(cur) or ".")), last)
        except Exception:
            return False
        if _PER_PROCESS_PATH.match(full):
            return True
        try:
            if not stat.S_ISLNK(os.lstat(full).st_mode):
                return False
            target = os.readlink(full)
        except OSError:
            return False
        cur = plain(os.path.join(os.path.dirname(full), target))
    return True


def _is_special_file(mode: int) -> bool:
    return stat.S_ISFIFO(mode) or stat.S_ISSOCK(mode) or stat.S_ISCHR(mode) or stat.S_ISBLK(mode)


def _read_regular_file(path: str, cap: int, skipped: Optional[list[str]] = None) -> Optional[bytes]:
    """Read up to cap bytes of a regular file, or return None.

    The child curl or wget reads this file after we do, so only a regular file
    is opened (VAN-394). Stat comes first: opening a FIFO, even non-blocking,
    lets a waiting writer through and the close then breaks its pipe. The open
    is still non-blocking and checked again with fstat, in case the path
    changed after the stat; then it is closed without a read.

    A FIFO, device or socket is added to ``skipped``. So is a regular file
    larger than the cap: the part that was not read could hold a URL. For such
    a file the last line that the cap cut is dropped.
    /dev/stdin, /dev/fd/N and /proc/self/fd/N name the child's descriptors
    once it runs; here they would name ours, so they are never opened.
    """

    def skip() -> None:
        if skipped is not None:
            skipped.append(path)
        return None

    if _is_per_process_path(path):
        return skip()
    before = os.stat(path).st_mode
    if not stat.S_ISREG(before):
        return skip() if _is_special_file(before) else None
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOCTTY", 0)
    fd = os.open(path, flags)
    try:
        opened = os.fstat(fd)
        mode = opened.st_mode
        if not stat.S_ISREG(mode):
            return skip() if _is_special_file(mode) else None
        # The size that stat reports is not trusted (procfs and sysfs report 0
        # for a file that has content): read to the end, up to cap + 1 bytes.
        chunks: list[bytes] = []
        left = cap + 1
        while left > 0:
            chunk = os.read(fd, left)
            if not chunk:
                break
            chunks.append(chunk)
            left -= len(chunk)
        return _cap_bytes(b"".join(chunks), cap, skipped, path)
    finally:
        os.close(fd)


def _cap_bytes(data: bytes, cap: int, skipped: Optional[list[str]], path: str) -> bytes:
    """Bytes past the cap are not parsed, and neither is the last line that the
    cap cut; the source is added to ``skipped``, since the rest could hold a URL."""
    if len(data) <= cap:
        return data
    if skipped is not None:
        skipped.append(path)
    if data[cap : cap + 1] == b"\n":
        return data[:cap]
    nl = data.rfind(b"\n", 0, cap)
    return b"" if nl < 0 else data[: nl + 1]


def _child_path(path: Any, kwargs: Optional[dict[str, Any]]) -> str:
    """A relative -K or -i path names a file in the child's working directory
    (the cwd argument), not ours (VAN-459)."""
    p = str(path or "")
    cwd = (kwargs or {}).get("cwd")
    if not p or p.startswith("/") or cwd is None:
        return p
    try:
        return os.path.join(os.fsdecode(cwd), p)
    except Exception:
        return p


def _read_child_stdin(
    kwargs: Optional[dict[str, Any]], cap: int, skipped: Optional[list[str]] = None
) -> Optional[bytes]:
    """The child's stdin for curl -K - and wget -i -, up to the cap, or None.

    VAN-459: bytes given in ``input`` are used, and a regular file is read with
    os.pread, so no offset moves. DEVNULL gives no bytes. A pipe (PIPE, or a
    pipe, terminal or socket that the child inherits) is only the child's to
    read: reading it would take the child's bytes or wait. It is added to
    ``skipped`` as "-", so the call is recorded with no host.
    """
    kwargs = kwargs or {}
    data = kwargs.get("input")
    if data is not None:
        if isinstance(data, (bytes, bytearray, memoryview)):
            raw = bytes(data[: cap + 1])
        else:
            enc = str(kwargs.get("encoding") or "utf-8")
            raw = str(data).encode(enc, "replace")[: cap + 1]
        return _cap_bytes(raw, cap, skipped, "-")
    stdin = kwargs.get("stdin", None)
    if stdin == subprocess.DEVNULL:
        return None
    fd: Optional[int] = None
    if stdin is None:
        fd = 0
    elif stdin == subprocess.PIPE:
        fd = None
    elif isinstance(stdin, int):
        fd = stdin
    else:
        try:
            fd = stdin.fileno()
        except Exception:
            fd = None
    regular = False
    if fd is not None:
        try:
            regular = stat.S_ISREG(os.fstat(fd).st_mode)
        except OSError:
            regular = False
    if fd is None or not regular:
        if skipped is not None:
            skipped.append("-")
        return None
    chunks: list[bytes] = []
    got = 0
    while got <= cap:
        chunk = os.pread(fd, min(65536, cap + 1 - got), got)
        if not chunk:
            break
        chunks.append(chunk)
        got += len(chunk)
    return _cap_bytes(b"".join(chunks), cap, skipped, "-")


def _urls_from_list_file(
    path: str,
    stdin_size: int = 0,
    kwargs: Optional[dict[str, Any]] = None,
    skipped: Optional[list[str]] = None,
) -> list[str]:
    cap = _CLI_LIST_CAP
    max_urls = 32
    text = ""
    kwargs = kwargs or {}
    try:
        if str(path or "") == "-":
            raw = _read_child_stdin(kwargs, cap, skipped)
        else:
            raw = _read_regular_file(_child_path(path, kwargs), cap, skipped)
        if raw is None:
            return []
        text = raw.decode("utf-8", "replace")
    except Exception:
        return []
    urls: list[str] = []
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        token = s.split()[0]
        if token.startswith("http://") or token.startswith("https://"):
            urls.append(token)
        if len(urls) >= max_urls:
            break
    return urls


_CURL_DATA_AT_FILE = {
    "-d": True,
    "--data": True,
    "--data-binary": True,
    "--data-ascii": True,
    "--data-urlencode": True,
    "--json": True,
    "--data-raw": False,
}


# VAN-459: curl's own option table, from `curl --help all` (curl 8.5.0): the
# options that take a value, the ones that do not, and the one-letter forms.
# Long names are matched as curl matches them: any case, an exact name, else
# the one name that the word starts (an unambiguous prefix), else --no-<flag>.
_CURL_VALUE_OPTS = frozenset((
    "abstract-unix-socket alt-svc aws-sigv4 cacert capath cert cert-type ciphers config "
    "connect-timeout connect-to continue-at cookie cookie-jar create-file-mode crlfile curves "
    "data data-ascii data-binary data-raw data-urlencode delegation dns-interface dns-ipv4-addr "
    "dns-ipv6-addr dns-servers doh-url dump-header egd-file engine etag-compare etag-save "
    "expect100-timeout form form-string ftp-account ftp-alternative-to-user ftp-method ftp-port "
    "ftp-ssl-ccc-mode happy-eyeballs-timeout-ms header help hostpubmd5 hostpubsha256 hsts "
    "interface ipfs-gateway json keepalive-time key key-type krb libcurl limit-rate local-port "
    "login-options mail-auth mail-from mail-rcpt max-filesize max-redirs max-time netrc-file "
    "noproxy oauth2-bearer output output-dir parallel-max pass pinnedpubkey preproxy proto "
    "proto-default proto-redir proxy proxy-cacert proxy-capath proxy-cert proxy-cert-type "
    "proxy-ciphers proxy-crlfile proxy-header proxy-key proxy-key-type proxy-pass "
    "proxy-pinnedpubkey proxy-service-name proxy-tls13-ciphers proxy-tlsauthtype "
    "proxy-tlspassword proxy-tlsuser proxy-user proxy1.0 pubkey quote random-file range rate "
    "referer request request-target resolve retry retry-delay retry-max-time sasl-authzid "
    "service-name socks4 socks4a socks5 socks5-gssapi-service socks5-hostname speed-limit "
    "speed-time stderr telnet-option tftp-blksize time-cond tls-max tls13-ciphers tlsauthtype "
    "tlspassword tlsuser trace trace-ascii trace-config unix-socket upload-file url url-query "
    "user user-agent variable write-out"
).split())
_CURL_FLAG_OPTS = frozenset((
    "anyauth append basic ca-native cert-status compressed compressed-ssh create-dirs crlf digest "
    "disable disable-eprt disable-epsv disallow-username-in-url doh-cert-status doh-insecure fail "
    "fail-early fail-with-body false-start form-escape ftp-create-dirs ftp-pasv ftp-pret "
    "ftp-skip-pasv-ip ftp-ssl-ccc ftp-ssl-control get globoff haproxy-clientip haproxy-protocol "
    "head http0.9 http1.0 http1.1 http2 http2-prior-knowledge http3 http3-only "
    "ignore-content-length include insecure ipv4 ipv6 junk-session-cookies list-only location "
    "location-trusted mail-rcpt-allowfails manual metalink negotiate netrc netrc-optional next "
    "no-alpn no-buffer no-clobber no-keepalive no-npn no-progress-meter no-sessionid ntlm ntlm-wb "
    "parallel parallel-immediate path-as-is post301 post302 post303 progress-bar proxy-anyauth "
    "proxy-basic proxy-ca-native proxy-digest proxy-http2 proxy-insecure proxy-negotiate "
    "proxy-ntlm proxy-ssl-allow-beast proxy-ssl-auto-client-cert proxy-tlsv1 proxytunnel raw "
    "remote-header-name remote-name remote-name-all remote-time remove-on-error retry-all-errors "
    "retry-connrefused sasl-ir show-error silent socks5-basic socks5-gssapi socks5-gssapi-nec ssl "
    "ssl-allow-beast ssl-auto-client-cert ssl-no-revoke ssl-reqd ssl-revoke-best-effort sslv2 "
    "sslv3 styled-output suppress-connect-headers tcp-fastopen tcp-nodelay tftp-no-options tlsv1 "
    "tlsv1.0 tlsv1.1 tlsv1.2 tlsv1.3 tr-encoding trace-ids trace-time use-ascii verbose version "
    "xattr"
).split())
_CURL_SHORT = {
    "#": "progress-bar", "0": "http1.0", "1": "tlsv1", "2": "sslv2", "3": "sslv3", "4": "ipv4",
    "6": "ipv6", ":": "next", "A": "user-agent", "B": "use-ascii", "C": "continue-at",
    "D": "dump-header", "E": "cert", "F": "form", "G": "get", "H": "header", "I": "head",
    "J": "remote-header-name", "K": "config", "L": "location", "M": "manual", "N": "no-buffer",
    "O": "remote-name", "P": "ftp-port", "Q": "quote", "R": "remote-time", "S": "show-error",
    "T": "upload-file", "U": "proxy-user", "V": "version", "X": "request", "Y": "speed-limit",
    "Z": "parallel", "a": "append", "b": "cookie", "c": "cookie-jar", "d": "data", "e": "referer",
    "f": "fail", "g": "globoff", "h": "help", "i": "include", "j": "junk-session-cookies",
    "k": "insecure", "l": "list-only", "m": "max-time", "n": "netrc", "o": "output",
    "p": "proxytunnel", "q": "disable", "r": "range", "s": "silent", "t": "telnet-option",
    "u": "user", "v": "verbose", "w": "write-out", "x": "proxy", "y": "speed-time",
    "z": "time-cond",
}
_CURL_LONG_NAMES = sorted(_CURL_VALUE_OPTS | _CURL_FLAG_OPTS)
# These print text and make no transfer.
_CURL_NO_TRANSFER = frozenset(("help", "manual", "version"))
# With no scheme and no --proto-default, curl guesses these from the host.
_CURL_NOT_HTTP_GUESS = re.compile(r"^(?:ftp|dict|ldap|imap|smtp|pop3)\.", re.I)
_CURL_CONFIG_DEPTH = 8
_CURL_MAX_URLS = 64


def _curl_long_name(word: str) -> Optional[tuple[str, bool]]:
    """(name, negated), or None. --expand-<option> comes back as
    "expand:<option>": it takes the option's value with {{variables}} in it."""
    w = str(word).lower()
    if not w:
        return None
    if w.startswith("expand-") and w[7:] in _CURL_VALUE_OPTS:
        return "expand:" + w[7:], False
    if w in _CURL_VALUE_OPTS or w in _CURL_FLAG_OPTS:
        return w, False
    if w.startswith("no-") and w[3:] in _CURL_FLAG_OPTS:
        return w[3:], True
    hits = [n for n in _CURL_LONG_NAMES if n.startswith(w)]
    return (hits[0], False) if len(hits) == 1 else None


class _CurlState:
    def __init__(self, stdin_size: int, kwargs: Optional[dict[str, Any]], skipped: Optional[list[str]]) -> None:
        self.raw: list[str] = []
        self.data_bytes = 0
        self.skipped: list[str] = skipped if skipped is not None else []
        self.proto_default = "http"
        self.proto_default_set = False
        self.globoff = False
        self.no_transfer = False
        self.uncertain = False
        self.unknown_option = False
        self.part_urls = 0
        self.stdin_size = stdin_size
        self.kwargs = kwargs


def _curl_url_word(st: _CurlState, value: Any) -> None:
    st.raw.append(str(value))
    st.part_urls += 1


def _curl_option(st: _CurlState, name: str, negated: bool, value: Optional[str], depth: int) -> None:
    """One curl option, from the command line or a config line."""
    if name.startswith("expand:"):
        # A {{variable}} is only known to curl: the value cannot be read.
        if "{{" in str(value):
            st.uncertain = True
            return
        name = name[len("expand:"):]
    if name == "url":
        _curl_url_word(st, value)
    elif name == "next":
        # curl stops before any transfer when a --next part has no URL.
        if st.part_urls == 0:
            st.no_transfer = True
        st.part_urls = 0
    elif name == "config":
        _read_curl_config(st, str(value), depth)
    elif name == "proto-default":
        st.proto_default = str(value).lower()
        st.proto_default_set = True
    elif name == "globoff":
        st.globoff = not negated
    elif name == "form":
        st.data_bytes += _bytes_from_curl_form_value(value, True, st.stdin_size)
    elif name == "form-string":
        st.data_bytes += _bytes_from_curl_form_value(value, False, st.stdin_size)
    elif name == "upload-file":
        st.data_bytes += _file_byte_length(value, st.stdin_size)
    elif f"--{name}" in _CURL_DATA_AT_FILE:
        st.data_bytes += _bytes_from_at_or_literal(value, _CURL_DATA_AT_FILE[f"--{name}"], st.stdin_size)
    elif name in _CURL_NO_TRANSFER:
        st.no_transfer = True


def _curl_config_value(rest: str) -> str:
    """A config value: "quoted with \\ escapes", or a word up to the first blank."""
    if rest.startswith('"'):
        out: list[str] = []
        i = 1
        while i < len(rest):
            ch = rest[i]
            if ch == '"':
                break
            if ch == "\\" and i + 1 < len(rest):
                i += 1
                e = rest[i]
                out.append({"t": "\t", "n": "\n", "r": "\r", "v": "\v"}.get(e, e))
            else:
                out.append(ch)
            i += 1
        return "".join(out)
    m = re.match(r"[^ \t]*", rest)
    return m.group(0) if m else ""


def _read_curl_config(st: _CurlState, path: str, depth: int) -> None:
    """A -K file, read as curl reads it: one option per line, "--" optional,
    the value after blanks, "=" or ":". Nested -K files are followed. curl
    skips a line it does not know, and so does this. curl stops before any
    transfer when a -K file is missing or is a directory, and so does this."""
    if depth >= _CURL_CONFIG_DEPTH:
        st.uncertain = True
        return
    is_stdin = str(path or "") == "-"
    before = len(st.skipped)
    raw: Optional[bytes] = None
    try:
        if is_stdin:
            raw = _read_child_stdin(st.kwargs, _CLI_CONFIG_CAP, st.skipped)
        else:
            raw = _read_regular_file(_child_path(path, st.kwargs), _CLI_CONFIG_CAP, st.skipped)
    except Exception:
        st.no_transfer = True
        return
    if raw is None:
        if not is_stdin and len(st.skipped) == before:
            st.no_transfer = True
        return
    for raw_line in raw.decode("utf-8", "replace").split("\n"):
        line = re.sub(r"^[ \t]+", "", raw_line)
        if line.endswith("\r"):
            line = line[:-1]
        if not line or line.startswith("#"):
            continue
        token = re.match(r"[^ \t=:]+", line)
        if not token:
            continue
        rest = re.sub(r"^[ \t]*[=:]?[ \t]*", "", line[len(token.group(0)):])
        word = token.group(0)
        opt: Optional[tuple[str, bool]]
        if len(word) == 2 and word[0] == "-" and word[1] != "-":
            short = _CURL_SHORT.get(word[1])
            opt = (short, False) if short else None
        else:
            opt = _curl_long_name(word[2:] if word.startswith("--") else word)
        if opt is None:
            continue
        takes = opt[0] in _CURL_VALUE_OPTS or opt[0].startswith("expand:")
        value = _curl_config_value(rest) if takes else None
        _curl_option(st, opt[0], opt[1], value, depth + 1)


def _curl_range(body: str) -> Optional[list[str]]:
    m = re.fullmatch(r"(\d+)-(\d+)(?::(\d+))?|([a-zA-Z])-([a-zA-Z])(?::(\d+))?", body)
    if not m:
        return None
    out: list[str] = []
    if m.group(1) is not None:
        step = int(m.group(3) or 1) or 1
        n = int(m.group(1))
        while n <= int(m.group(2)) and len(out) < _CURL_MAX_URLS:
            out.append(str(n).zfill(len(m.group(1))))
            n += step
    else:
        step = int(m.group(6) or 1) or 1
        n = ord(m.group(4))
        while n <= ord(m.group(5)) and len(out) < _CURL_MAX_URLS:
            out.append(chr(n))
            n += step
    return out


def _expand_curl_glob(url: str) -> list[str]:
    """{a,b} sets and [1-3] or [a-c] ranges in a URL, as curl expands them
    unless --globoff. An [IPv6] address has a ":" and is not a range."""
    found = [url]
    for _ in range(8):
        nxt: list[str] = []
        changed = False
        for u in found:
            m = re.search(r"\{([^{}]*)\}", u)
            r = re.search(r"\[([^\]:]*)\]", u)
            rng = _curl_range(r.group(1)) if r else None
            if m:
                changed = True
                for part in m.group(1).split(","):
                    nxt.append(u[: m.start()] + part + u[m.end():])
            elif rng is not None and r is not None:
                changed = True
                for part in rng:
                    nxt.append(u[: r.start()] + part + u[r.end():])
            else:
                nxt.append(u)
        found = nxt[:_CURL_MAX_URLS]
        if not changed:
            break
    return found


def _curl_http_url(value: str, st: _CurlState) -> Any:
    """A curl URL as curl would send it; None when it is surely not an HTTP
    URL (another scheme, or a guessed one); False when it cannot be read."""
    v = str(value)
    if not v:
        return None
    if re.match(r"^https?://", v, re.I):
        return v
    if _HAS_SCHEME.match(v):
        return None
    if not _PLAIN_HOST_URL.match(v):
        return False
    if st.proto_default_set:
        return f"{st.proto_default}://{v}" if re.fullmatch(r"https?", st.proto_default) else None
    return None if _CURL_NOT_HTTP_GUESS.match(re.sub(r"^[^@/]*@", "", v)) else f"http://{v}"


def _url_from_curl_config(
    path: str, skipped: Optional[list[str]] = None, kwargs: Optional[dict[str, Any]] = None
) -> Optional[str]:
    """The first HTTP URL in a -K file, or None. VAN-459: "-" is the child's
    stdin, never a file named "-"."""
    st = _CurlState(0, kwargs, skipped)
    _read_curl_config(st, path, 0)
    for r in st.raw:
        u = _curl_http_url(r, st)
        if u:
            return u
    return None


def _parse_curl_argv(
    argv: list[str],
    stdin_size: int = 0,
    skipped: Optional[list[str]] = None,
    kwargs: Optional[dict[str, Any]] = None,
) -> tuple[list[str], int]:
    """VAN-459: every URL curl would fetch: each URL word and --url, in every
    --next part, and every url line of every -K file (read at its place, not
    only when the command line has no URL). The value of an option that takes
    one is never read as a URL. When the result is uncertain, "?" is added to
    ``skipped`` so the call is recorded with no host if no watched URL is
    found."""
    st = _CurlState(stdin_size, kwargs, skipped)
    args = [str(a) for a in argv]
    ended = False
    i = 0
    while i < len(args):
        a = args[i]
        i += 1
        if ended or a == "-" or not a.startswith("-"):
            _curl_url_word(st, a)
            continue
        if a == "--":
            ended = True
            continue
        if a.startswith("--"):
            opt = _curl_long_name(a[2:])
            if opt is None:
                st.unknown_option = True
                break
            value: Optional[str] = None
            if opt[0] in _CURL_VALUE_OPTS or opt[0].startswith("expand:"):
                if i >= len(args):
                    break
                value = args[i]
                i += 1
            _curl_option(st, opt[0], opt[1], value, 0)
            continue
        for j in range(1, len(a)):
            name = _CURL_SHORT.get(a[j])
            if not name:
                st.unknown_option = True
                break
            if name in _CURL_VALUE_OPTS:
                val: Optional[str] = a[j + 1:]
                if not val:
                    val = args[i] if i < len(args) else None
                    i += 1
                if val is not None:
                    _curl_option(st, name, False, val, 0)
                break
            _curl_option(st, name, False, None, 0)
        if st.unknown_option:
            break
    # An option curl does not know (or an ambiguous prefix): curl 8.5 stops
    # before any transfer, and a newer curl may take a value for it that this
    # table cannot tell from a URL. No URL is read: one call with no host.
    if st.unknown_option:
        st.skipped.append("?")
        return [], st.data_bytes
    if st.no_transfer:
        del st.skipped[:]
        return [], st.data_bytes
    urls: list[str] = []
    for r in st.raw:
        for g in ([r] if st.globoff else _expand_curl_glob(r)):
            u = _curl_http_url(g, st)
            if u is False:
                st.uncertain = True
            elif u and len(urls) < _CURL_MAX_URLS:
                urls.append(u)
    if st.uncertain:
        st.skipped.append("?")
    return urls, st.data_bytes


def _take_input_file_arg(args: list[str], i: int, a: str) -> Optional[tuple[str, int]]:
    if a in ("-i", "--input-file"):
        return (args[i + 1] if i + 1 < len(args) else ""), i + 2
    if a.startswith("--input-file="):
        return a[len("--input-file="):], i + 1
    return None


# VAN-459: URLs in the URL places of a wget or httpie command line, with or
# without a scheme. wget fetches every one, and adds http:// to one with no
# scheme. httpie takes [METHOD] URL and adds http:// (https:// when run as
# `https`, or the --default-scheme value); ":port/path" is localhost. The value
# of an option that takes one is skipped, so `-O host` is not read as a URL.
# With no scheme, only a plain [user@]host[:port][/path] is read: no [IPv6].
_HAS_SCHEME = re.compile(r"^[A-Za-z][A-Za-z0-9+.-]*://")
_PLAIN_HOST_URL = re.compile(r"^(?:[^@/\s]+@)?[A-Za-z0-9][A-Za-z0-9.-]*(?::\d*)?(?:[/?#].*)?\Z")
# From `wget --help` (GNU Wget 1.21): the options shown with =VALUE. -n takes
# its letters as a value (-nv, -nc, -nH, -np).
_WGET_SHORT_VALUE = "aABDeiIlnoOPQRtTUwX"
_WGET_LONG_VALUE = frozenset((
    "execute", "output-file", "append-output", "report-speed", "input-file", "base", "config", "rejected-log",
    "tries", "retry-on-http-error", "output-document", "start-pos", "progress", "timeout", "dns-timeout",
    "connect-timeout", "read-timeout", "wait", "waitretry", "quota", "bind-address", "limit-rate",
    "restrict-file-names", "prefer-family", "user", "password", "use-askpass", "local-encoding", "remote-encoding",
    "directory-prefix", "cut-dirs", "http-user", "http-password", "default-page", "header", "compression",
    "proxy-user", "proxy-password", "referer", "user-agent", "load-cookies", "save-cookies", "post-data",
    "post-file", "method", "body-data", "body-file", "secure-protocol", "certificate", "certificate-type",
    "private-key", "private-key-type", "ca-certificate", "ca-directory", "crl-file", "pinnedpubkey", "random-file",
    "ciphers", "ftp-user", "ftp-password", "warc-file", "warc-header", "warc-max-size", "warc-dedup",
    "warc-tempdir", "level", "backups", "accept", "reject", "accept-regex", "reject-regex", "regex-type", "domains",
    "exclude-domains", "follow-tags", "ignore-tags", "include-directories", "exclude-directories",
))
# From `http --help` (HTTPie 3.2): the options that take a value. -i and
# --input-file are read as a URL list, so their value is skipped too.
_HTTPIE_SHORT_VALUE = "aAiopPs"
_HTTPIE_LONG_VALUE = frozenset((
    "boundary", "raw", "pretty", "style", "format-options", "response-charset", "response-mime", "print",
    "history-print", "output", "session", "session-read-only", "auth", "auth-type", "proxy", "max-redirects",
    "max-headers", "timeout", "verify", "ssl", "ciphers", "cert", "cert-key", "cert-key-pass", "default-scheme",
    "input-file",
))


def _cli_positionals(args: list[str], short_value: str, long_value: frozenset[str]) -> list[str]:
    out: list[str] = []
    ended = False
    i = 0
    while i < len(args):
        a = str(args[i])
        i += 1
        if ended or a == "-" or not a.startswith("-"):
            out.append(a)
            continue
        if a == "--":
            ended = True
            continue
        if a.startswith("--"):
            if "=" not in a and a[2:] in long_value:
                i += 1
            continue
        for j in range(1, len(a)):
            if a[j] in short_value:
                if j == len(a) - 1:
                    i += 1
                break
    return out


def _cli_place_urls(tool: str, args: list[str], base: str = "") -> list[str]:
    def to_url(value: str, scheme: str) -> Optional[str]:
        a = str(value)
        if a.startswith("http://") or a.startswith("https://"):
            return a
        if _HAS_SCHEME.match(a):
            return None
        if tool == "httpie" and a.startswith(":"):
            a = "localhost" + a
        return f"{scheme}://{a}" if _PLAIN_HOST_URL.match(a) else None

    if tool == "wget":
        found = (to_url(a, "http") for a in _cli_positionals(args, _WGET_SHORT_VALUE, _WGET_LONG_VALUE))
        return [u for u in found if u]
    if tool != "httpie":
        return []
    scheme: Optional[str] = "https" if base == "https" else "http"
    for i, a in enumerate(args):
        a = str(a)
        if a == "--":
            break
        v: Optional[str] = None
        if a == "--default-scheme":
            v = str(args[i + 1]) if i + 1 < len(args) else None
        elif a.startswith("--default-scheme="):
            v = a[len("--default-scheme="):]
        if v is not None:
            scheme = v.lower() if re.fullmatch(r"https?", v, re.I) else None
    if not scheme:
        return []
    pos = _cli_positionals(args, _HTTPIE_SHORT_VALUE, _HTTPIE_LONG_VALUE)
    at = 1 if len(pos) >= 2 and re.fullmatch(r"[A-Za-z]+", pos[0]) else 0
    url = to_url(pos[at], scheme) if at < len(pos) else None
    return [url] if url else []


def _parse_wget_argv(
    argv: list[str],
    stdin_size: int = 0,
    kwargs: Optional[dict[str, Any]] = None,
    skipped: Optional[list[str]] = None,
) -> tuple[list[str], int]:
    url: Optional[str] = None
    data_bytes = 0
    list_paths: list[str] = []
    args = [str(a) for a in argv]
    i = 0
    while i < len(args):
        a = args[i]
        if a in ("--post-data", "--body-data"):
            value = args[i + 1] if i + 1 < len(args) else ""
            data_bytes += len(str(value).encode("utf-8"))
            i += 2
            continue
        if a.startswith("--post-data="):
            data_bytes += len(a[len("--post-data="):].encode("utf-8"))
            i += 1
            continue
        if a.startswith("--body-data="):
            data_bytes += len(a[len("--body-data="):].encode("utf-8"))
            i += 1
            continue
        if a in ("--post-file", "--body-file"):
            data_bytes += _file_byte_length(args[i + 1] if i + 1 < len(args) else "", stdin_size)
            i += 2
            continue
        if a.startswith("--post-file="):
            data_bytes += _file_byte_length(a[len("--post-file="):], stdin_size)
            i += 1
            continue
        if a.startswith("--body-file="):
            data_bytes += _file_byte_length(a[len("--body-file="):], stdin_size)
            i += 1
            continue
        taken = _take_input_file_arg(args, i, a)
        if taken is not None:
            path, nxt = taken
            if path:
                list_paths.append(path)
            i = nxt
            continue
        if url is None and (a.startswith("http://") or a.startswith("https://")):
            url = a
        i += 1
    urls: list[str] = []
    if url:
        urls.append(url)
    for found in _cli_place_urls("wget", args):
        if found not in urls:
            urls.append(found)
    for path in list_paths:
        for found in _urls_from_list_file(path, stdin_size, kwargs, skipped):
            if found not in urls:
                urls.append(found)
    return urls, data_bytes


def _parse_url_only_argv(
    argv: list[str],
    stdin_size: int = 0,
    kwargs: Optional[dict[str, Any]] = None,
    skipped: Optional[list[str]] = None,
    tool: str = "",
    base: str = "",
) -> tuple[list[str], int]:
    urls: list[str] = []
    list_paths: list[str] = []
    args = [str(a) for a in argv]
    i = 0
    while i < len(args):
        a = args[i]
        taken = _take_input_file_arg(args, i, a)
        if taken is not None:
            path, nxt = taken
            if path:
                list_paths.append(path)
            i = nxt
            continue
        if (a.startswith("http://") or a.startswith("https://")) and a not in urls:
            urls.append(a)
        i += 1
    for found in _cli_place_urls(tool, args, base):
        if found not in urls:
            urls.append(found)
    for path in list_paths:
        for found in _urls_from_list_file(path, stdin_size, kwargs, skipped):
            if found not in urls:
                urls.append(found)
    return urls, 0


def _parse_cli_argv(
    tool: str,
    argv: list[str],
    kwargs: Optional[dict[str, Any]] = None,
    skipped: Optional[list[str]] = None,
    base: str = "",
) -> tuple[list[str], int]:
    stdin_size = _stdin_byte_length(kwargs)
    if tool == "wget":
        return _parse_wget_argv(argv, stdin_size, kwargs, skipped)
    if tool in ("httpie", "aria2c"):
        return _parse_url_only_argv(argv, stdin_size, kwargs, skipped, tool, base)
    return _parse_curl_argv(argv, stdin_size, skipped, kwargs)


def _cli_mediation(tool: str) -> str:
    if tool == "wget":
        return "python_wget"
    if tool == "httpie":
        return "python_httpie"
    if tool == "aria2c":
        return "python_aria2c"
    return "python_curl"


def _apply_cli_gate(
    tool: str, argv: list[str], kwargs: Optional[dict[str, Any]] = None, base: str = ""
) -> None:
    """Record in-scope CLI HTTP tools. Optics does not block or rewrite argv."""
    skipped: list[str] = []
    urls, data_bytes = _parse_cli_argv(tool, argv, kwargs, skipped, base)
    if not urls and not skipped:
        return
    mediation = _cli_mediation(tool)
    recorded = 0
    unread = 0
    for url in urls:
        hostname, port, path = _host_port_from_url(url)
        # A trailing dot names the same host (VAN-459).
        if hostname.endswith("."):
            hostname = hostname[:-1]
        if not hostname:
            unread += 1
        if _decide(hostname, port, path, data_bytes) != "observe":
            continue
        # Same sizes as the CLI's recordCli: the request body is the size
        # known here (VAN-589).
        _record(
            hostname,
            "OBSERVED",
            mediation,
            path=path,
            bytes_observed=data_bytes,
            request_bytes=data_bytes,
            bytes=data_bytes,
        )
        recorded += 1
    # Main would have read a -K or -i file (or the child's stdin) to find the
    # URL, and it could not be read in full: a FIFO, device or socket that the
    # child alone may read, stdin that is a pipe, or a file over the cap
    # (VAN-394, VAN-459). The part not read could hold a watched URL, so when
    # no watched URL was found the call is recorded with no host, also when an
    # unwatched URL was found. The run summary leaves it out of the call
    # count. A URL whose host cannot be read is treated the same way (VAN-459).
    if not recorded and (skipped or unread):
        _record(None, "OBSERVED", mediation, path=None, bytes_observed=data_bytes)


class _VantioPopen(subprocess.Popen):
    def __init__(self, args: Any, *pargs: Any, **kwargs: Any) -> None:
        try:
            cli = _http_cli_from_popen(args, kwargs)
            if cli is not None:
                _apply_cli_gate(cli[0], cli[1], kwargs, cli[2])
        except Exception:
            pass
        super().__init__(args, *pargs, **kwargs)


def _observe_os_system(command: Any) -> Any:
    try:
        cli = _http_cli_from_exec(command)
        if cli is not None:
            _apply_cli_gate(cli[0], cli[1], None, cli[2])
    except Exception:
        pass
    return _orig_os_system(command)


async def _observe_asyncio_exec(program: Any, *args: Any, **kwargs: Any) -> Any:
    try:
        cli = _http_cli_from_spawn(program, args)
        if cli is not None:
            _apply_cli_gate(cli[0], cli[1], kwargs, cli[2])
    except Exception:
        pass
    return await _orig_asyncio_exec(program, *args, **kwargs)


async def _observe_asyncio_shell(cmd: Any, **kwargs: Any) -> Any:
    try:
        cli = _http_cli_from_exec(cmd)
        if cli is not None:
            _apply_cli_gate(cli[0], cli[1], kwargs, cli[2])
    except Exception:
        pass
    return await _orig_asyncio_shell(cmd, **kwargs)


def _install_curl_spawn() -> None:
    global _orig_popen, _orig_os_system, _orig_asyncio_exec, _orig_asyncio_shell
    if _orig_popen is not None:
        return
    _orig_popen = subprocess.Popen
    subprocess.Popen = _VantioPopen  # type: ignore[misc,assignment]
    _orig_os_system = os.system
    os.system = _observe_os_system  # type: ignore[assignment]
    _orig_asyncio_exec = asyncio.create_subprocess_exec
    _orig_asyncio_shell = asyncio.create_subprocess_shell
    asyncio.create_subprocess_exec = _observe_asyncio_exec  # type: ignore[assignment]
    asyncio.create_subprocess_shell = _observe_asyncio_shell  # type: ignore[assignment]


def _uninstall_curl_spawn() -> None:
    global _orig_popen, _orig_os_system, _orig_asyncio_exec, _orig_asyncio_shell
    try:
        if _orig_popen is not None:
            subprocess.Popen = _orig_popen
        if _orig_os_system is not None:
            os.system = _orig_os_system
        if _orig_asyncio_exec is not None:
            asyncio.create_subprocess_exec = _orig_asyncio_exec
        if _orig_asyncio_shell is not None:
            asyncio.create_subprocess_shell = _orig_asyncio_shell
    except Exception:
        pass
    _orig_popen = None
    _orig_os_system = None
    _orig_asyncio_exec = None
    _orig_asyncio_shell = None


def _pycurl_decode(value: Any) -> str:
    if isinstance(value, (bytes, bytearray)):
        return bytes(value).decode("utf-8", "replace")
    return str(value or "")


class _VantioCurl:
    """Python proxy around pycurl.Curl — C type methods are immutable."""

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        object.__setattr__(self, "_curl", _orig_pycurl_curl(*args, **kwargs))
        object.__setattr__(self, "_vantio_url", None)
        object.__setattr__(self, "_vantio_body", None)

    def setopt(self, option: Any, value: Any) -> Any:
        try:
            if _pycurl is not None and option == _pycurl.URL:
                object.__setattr__(self, "_vantio_url", _pycurl_decode(value))
            elif _pycurl is not None and option == _pycurl.POSTFIELDS:
                object.__setattr__(self, "_vantio_body", value)
        except Exception:
            pass
        return self._curl.setopt(option, value)

    def perform(self, *args: Any, **kwargs: Any) -> Any:
        url = self._vantio_url or ""
        body = self._vantio_body
        hostname, port, path = _host_port_from_url(url)
        kind, payload, redactions, record_send = _dispatch_gate(
            hostname, port, path, body, "python_pycurl"
        )
        if kind == "pass":
            return self._curl.perform(*args, **kwargs)
        t0 = time.time()
        try:
            result = self._curl.perform(*args, **kwargs)
            if record_send:
                action = "OBSERVED"
                _record(
                    hostname,
                    action,
                    "python_pycurl",
                    path=path,
                    ok=True,
                    duration_ms=int((time.time() - t0) * 1000),
                )
            return result
        except Exception as exc:
            _record_http_exception(
                hostname,
                "python_pycurl",
                exc,
                t0,
                record_send=True,
                action="OBSERVED",
                path=path,
            )
            raise

    def __getattr__(self, name: str) -> Any:
        return getattr(self._curl, name)

    def __setattr__(self, name: str, value: Any) -> None:
        if name in ("_curl", "_vantio_url", "_vantio_body"):
            object.__setattr__(self, name, value)
        else:
            setattr(self._curl, name, value)


def _install_pycurl() -> None:
    global _orig_pycurl_curl
    if _pycurl is None or _orig_pycurl_curl is not None:
        return
    current = getattr(_pycurl, "Curl", None)
    if current is None or current is _VantioCurl:
        return
    _orig_pycurl_curl = current
    _pycurl.Curl = _VantioCurl  # type: ignore[misc,assignment]


def _uninstall_pycurl() -> None:
    global _orig_pycurl_curl
    try:
        if _orig_pycurl_curl is not None and _pycurl is not None:
            _pycurl.Curl = _orig_pycurl_curl
    except Exception:
        pass
    _orig_pycurl_curl = None


def _program_label(argv: Optional[list[str]] = None) -> str:
    args = list(sys.argv if argv is None else argv)
    skip_value = {"-e", "--eval", "-c", "--command"}
    index = 1
    while index < len(args):
        text = str(args[index] or "")
        if text in ("-m", "--module") and index + 1 < len(args):
            return os.path.basename(str(args[index + 1])) or "python"
        if text in skip_value:
            index += 2
            continue
        if not text or text.startswith("-"):
            index += 1
            continue
        base = os.path.basename(text)
        if base:
            return base
        index += 1
    if args:
        return os.path.basename(str(args[0])) or "python"
    return "python"


def _counted_calls(calls: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """The one rule for what counts (owner decision, option A, VAN-394).

    A call with no known host stays in `calls`, but it is left out of the
    call count, the host list and the run status. This is the same rule as
    countedCalls in the CLI's optics-cx.cjs.
    """
    return [c for c in calls if c and c.get("hostname")]


# Hook families this writer installs. A library that is not installed is not hooked.
_PY_HOOKS = ("urllib", "requests", "httpx", "aiohttp", "urllib3", "pycurl", "http.client", "socket", "subprocess_cli")

_RUN_INTERVAL_DEFAULT_MS = 5000
_RUN_INTERVAL_MIN_MS = 1000
_RUN_INTERVAL_MAX_MS = 3600000
_RUN_MIN_GAP_S = 0.25

_run_write_lock = threading.Lock()
_run_state_lock = threading.Lock()
_run_closed = True
_run_interval_ms = 0
_run_last_write = 0.0
_run_hosts_seen: set[str] = set()
_run_flush: Optional[threading.Timer] = None
# The pid that may write this run's record. None: no limit (shield() blocks).
# Set by start_running_record() for the process-wide wrap.
_run_owner_pid: Optional[int] = None
_run_stop: Optional[threading.Event] = None
_run_thread: Optional[threading.Thread] = None
_run_tmp_seq = 0
# How many of the calls in the record this process, as owner, wrote last time.
# It moves only after the record file was replaced.
_run_own_count = 0
# Calls this process, when it is not the owner, already added to the record.
# Keyed by id(); the value keeps the call alive so an id is never reused.
_run_sent: dict[int, Any] = {}


def _run_after_fork_in_child() -> None:
    """A forked child starts with new locks and none of its parent's calls (VAN-492).

    A lock another thread held at fork() would stay locked in the child for
    ever: that thread does not exist there. A `with` block the forking thread
    was inside still releases the old lock object, so replacing them is safe.
    """
    global _lock, _run_write_lock, _run_state_lock, _run_flush, _run_stop, _run_thread, _run_own_count
    _lock = threading.Lock()
    _run_write_lock = threading.Lock()
    _run_state_lock = threading.Lock()
    # The parent's timer and update thread do not exist in the child.
    _run_flush = None
    _run_stop = None
    _run_thread = None
    _run_own_count = 0
    _run_sent.clear()
    if _run_owner_pid is not None:
        # Under the process-wide wrap the parent reports its own calls. The
        # child reports only the calls it makes from here on.
        _calls.clear()
        _overflow.update(_new_overflow())
        for session in _sessions.values():
            session["calls"].clear()
            session["overflow"] = _new_overflow()
        _run_hosts_seen.clear()


if hasattr(os, "register_at_fork"):
    os.register_at_fork(after_in_child=_run_after_fork_in_child)


def _run_record_interval_ms(value: Optional[str] = None) -> int:
    """Milliseconds between running-record updates, from VANTIO_RUN_RECORD_INTERVAL_MS.

    Default 5000. Values below 1000 become 1000. "0" or "off" turns the
    running record off (returns 0). An unreadable value gives the default.
    Same rule as the CLI.
    """
    if value is None:
        value = os.environ.get("VANTIO_RUN_RECORD_INTERVAL_MS", "")
    raw = str(value).strip().lower()
    if raw == "":
        return _RUN_INTERVAL_DEFAULT_MS
    if raw in ("0", "off"):
        return 0
    # ASCII digits only: str.isdigit() alone accepts characters int() rejects.
    if not (raw.isascii() and raw.isdigit()):
        return _RUN_INTERVAL_DEFAULT_MS
    try:
        return min(_RUN_INTERVAL_MAX_MS, max(_RUN_INTERVAL_MIN_MS, int(raw)))
    except ValueError:
        return _RUN_INTERVAL_DEFAULT_MS


def _run_record_heartbeat_s(interval_ms: int) -> float:
    """Seconds after which an unchanged running record is rewritten anyway.

    Half the grace a reader allows (runStateOf: 3 intervals, at least 15 s).
    Same rule as runRecordHeartbeatMs in the CLI.
    """
    return max(15000, interval_ms * 3) / 2 / 1000.0


def start_running_record() -> None:
    """Keep ~/.vantio/runs/<trace>.json up to date while the process runs.

    The record carries run_state "running". The final record written by
    uninstall() replaces it and has no run_state. Used by the process-wide
    wrap (`vantio run python ...`), not by short shield() blocks. Only the
    first process of a run writes its record, running or final: a child that
    inherits the same trace id leaves the parent's record alone.
    """
    global _run_closed, _run_interval_ms, _run_stop, _run_thread, _run_last_write, _run_owner_pid
    owner = os.environ.get("VANTIO_RUN_RECORD_OWNER_PID")
    if owner and owner != str(os.getpid()):
        _run_owner_pid = -1
        return
    os.environ["VANTIO_RUN_RECORD_OWNER_PID"] = str(os.getpid())
    _run_owner_pid = os.getpid()
    interval = _run_record_interval_ms()
    if interval <= 0:
        return
    with _run_state_lock:
        if _run_thread is not None:
            return
        _run_closed = False
        _run_interval_ms = interval
        _run_last_write = 0.0
        _run_hosts_seen.clear()
        stop = threading.Event()
        _run_stop = stop

    heartbeat = _run_record_heartbeat_s(interval)

    def loop() -> None:
        while not stop.wait(interval / 1000.0):
            # VAN-590: no rewrite when no call changed, except a heartbeat that
            # keeps generated_at fresh enough to read as running.
            if _written_generation == _generation and time.monotonic() - _run_last_write < heartbeat:
                continue
            _write_running()

    thread = threading.Thread(target=loop, name="vantio-run-record", daemon=True)
    _run_thread = thread
    thread.start()


def _stop_running_record() -> None:
    global _run_closed, _run_stop, _run_thread
    with _run_state_lock:
        stop, thread = _run_stop, _run_thread
        _run_stop = None
        _run_thread = None
    if stop is not None:
        stop.set()
    if thread is not None and thread is not threading.current_thread():
        thread.join(timeout=2.0)


def _schedule_flush(wait: float) -> None:
    """One held-back write. The timer is started outside the write lock."""
    global _run_flush
    with _run_state_lock:
        if _run_flush is not None:
            return
        timer = threading.Timer(wait, _flush_running)
        timer.daemon = True
        _run_flush = timer
        timer.start()


def _write_running() -> None:
    global _run_last_write
    wait = 0.0
    with _run_write_lock:
        if _run_closed:
            return
        now = time.monotonic()
        # The gap is checked under the same lock as the write. Two callers
        # (a new host and a timer) cannot both pass it (VAN-492).
        if _run_last_write != 0.0:
            wait = _RUN_MIN_GAP_S - (now - _run_last_write)
        if wait <= 0:
            _run_last_write = now
            _write_run_log(running=True)
            return
    _schedule_flush(wait)


def _flush_running() -> None:
    global _run_flush
    with _run_state_lock:
        _run_flush = None
    _write_running()


def _note_running(rec: dict[str, Any]) -> None:
    """Write the running record now when a destination is new (at most 4 a second)."""
    try:
        if _run_closed:
            return
        # The first call with no known host (VAN-394) is written at once too,
        # under the key "": it stays in `calls`, and a child process of the
        # run can add its calls only to a record the owner has written.
        host = str(rec.get("hostname") or "")
        if host in _run_hosts_seen:
            return
        _run_hosts_seen.add(host)
        _write_running()
    except Exception:
        return


_RUN_LOG_LOCK_WAIT_S = 2.0
_RUN_LOG_LOCK_STALE_S = 10.0
_RUN_LOG_MAX_BYTES = 512 * 1024 * 1024


@contextmanager
def _run_log_lock(path: str) -> Iterator[None]:
    """Hold <path>.lock while this process reads and replaces the run log.

    Only Python processes take it. The Node interceptor (interceptor.cjs,
    writeRunLogFile) takes no lock and does not merge: it replaces the file.

    After the wait it goes on without the lock: writing the run log must never
    hold up the program's exit for long.
    """
    lock = path + ".lock"
    deadline = time.monotonic() + _RUN_LOG_LOCK_WAIT_S
    fd: Optional[int] = None
    while True:
        try:
            fd = os.open(lock, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            break
        except FileExistsError:
            try:
                if time.time() - os.stat(lock).st_mtime > _RUN_LOG_LOCK_STALE_S:
                    os.unlink(lock)
                    continue
            except OSError:
                continue
            if time.monotonic() >= deadline:
                break
            time.sleep(0.01)
        except OSError:
            break
    try:
        yield
    finally:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
            try:
                os.unlink(lock)
            except OSError:
                pass


def _read_existing_run_log(path: str, trace_id: str, run_id: Optional[str]) -> Optional[dict[str, Any]]:
    """The run log already at path, only when it is a regular file of this run."""
    if not run_id:
        return None
    flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError:
        return None
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode) or info.st_size > _RUN_LOG_MAX_BYTES:
            return None
        chunks = []
        while True:
            chunk = os.read(fd, 1 << 20)
            if not chunk:
                break
            chunks.append(chunk)
        data = json.loads(b"".join(chunks).decode("utf-8"))
    except (OSError, ValueError):
        return None
    finally:
        os.close(fd)
    if not isinstance(data, dict) or data.get("vantio_run_log") != "1":
        return None
    if data.get("trace_id") != trace_id or data.get("run_id") != run_id or not isinstance(data.get("calls"), list):
        return None
    return data


def _known_total_bytes(counted: list[dict[str, Any]]) -> Optional[int]:
    """Sum of call sizes, or None when any counted call has no size (VAN-589).

    A reader then shows the total as unknown instead of a smaller number.
    """
    total = 0
    for c in counted:
        size = c.get("bytes")
        if isinstance(size, bool) or not isinstance(size, (int, float)):
            return None
        total += size
    return int(total)


def _dropped_from(record: Any) -> tuple[int, int, set[str]]:
    """Calls a truncated record counts but does not list (VAN-590).

    Returns (counted calls, calls without a host, hosts). Worked out from the
    record's own summary less its listed calls, so a merge keeps them.
    """
    if not isinstance(record, dict) or record.get("truncated") is not True:
        return 0, 0, set()
    summary = record.get("summary") if isinstance(record.get("summary"), dict) else {}
    total, no_host = summary.get("total_calls"), summary.get("calls_without_host")
    if not isinstance(total, int) or not isinstance(no_host, int):
        return 0, 0, set()
    listed = [c for c in record.get("calls") or [] if isinstance(c, dict)]
    counted = _counted_calls(listed)
    hosts = {str(h) for h in summary.get("hosts") or [] if isinstance(h, str) and h}
    return max(0, total - len(counted)), max(0, no_host - (len(listed) - len(counted))), hosts


def _mark_truncated(record: dict[str, Any], dropped_calls: int) -> None:
    record["truncated"] = dropped_calls > 0
    if dropped_calls > 0:
        record["calls_limit"] = _run_max_calls
        record["calls_dropped"] = dropped_calls
    else:
        record.pop("calls_limit", None)
        record.pop("calls_dropped", None)


def _merged_summary(
    existing: dict[str, Any],
    mine: dict[str, Any],
    calls: list[Any],
    dropped: tuple[int, int, set[str]] = (0, 0, set()),
) -> dict[str, Any]:
    valid = [c for c in calls if isinstance(c, dict)]
    # The same rule as the writer of one process (VAN-394): a call with no
    # known host stays in `calls`, and it is left out of every count below.
    counted = _counted_calls(valid)
    summary = dict(existing.get("summary") if isinstance(existing.get("summary"), dict) else {})
    summary.update(mine)
    optics_status, application_status = _rollup_status(counted)
    summary.update({
        "total_calls": len(counted) + dropped[0],
        "calls_without_host": len(valid) - len(counted) + dropped[1],
        "hosts": sorted({str(c["hostname"]) for c in counted} | dropped[2]),
        "opticsStatus": optics_status,
        "applicationStatus": application_status,
        "opticsLabel": _human_status(optics_status),
        **summarize_customer_fields(counted, application_status),
    })
    # Fields the Node interceptor writes, kept true for the merged calls.
    if "total_bytes" in summary:
        summary["total_bytes"] = _known_total_bytes(counted) if not dropped[0] else None
    if "errors" in summary:
        summary["errors"] = sum(1 for c in counted if c.get("error") or c.get("ok") is False)
    if "providers" in summary:
        summary["providers"] = sorted({str(c["provider"]) for c in counted if c.get("provider")})
    if "by_host" in summary or "by_provider" in summary:
        by_host: dict[str, dict[str, int]] = {}
        by_provider: dict[str, dict[str, int]] = {}
        for c in counted:
            size = c["bytes"] if isinstance(c.get("bytes"), (int, float)) else 0
            failed = bool(c.get("error") or c.get("ok") is False)
            row = by_host.setdefault(str(c["hostname"]), {"calls": 0, "bytes": 0, "errors": 0})
            row["calls"] += 1
            row["bytes"] += size
            row["errors"] += 1 if failed else 0
            prow = by_provider.setdefault(str(c.get("provider") or "unknown"), {"calls": 0, "bytes": 0})
            prow["calls"] += 1
            prow["bytes"] += size
        summary["by_host"] = by_host
        summary["by_provider"] = by_provider
    return summary


RUN_RECORD_SCHEMA_VERSION = 3


def _merge_run_log(existing: Optional[dict[str, Any]], mine: dict[str, Any]) -> dict[str, Any]:
    """Add this process's calls to the log another process of the run wrote.

    The process that started first keeps the run identity.
    """
    if existing is None:
        return mine
    first = existing if str(existing.get("started_at") or "~") <= str(mine.get("started_at") or "~") else mine
    calls = list(existing["calls"]) + list(mine["calls"])
    a, b = _dropped_from(existing), _dropped_from(mine)
    dropped = (a[0] + b[0], a[1] + b[1], a[2] | b[2])
    merged = dict(existing)
    merged.update(mine)
    for key in ("program", "system_hostname", "pid", "ppid", "runtime", "started_at", "node_version", "platform", "arch", "cli_version"):
        if key in first:
            merged[key] = first[key]
    spans = [d for d in (existing.get("duration_ms"), mine.get("duration_ms")) if isinstance(d, int) and not isinstance(d, bool)]
    if spans:
        merged["duration_ms"] = max(spans)
    merged["calls"] = calls
    merged["summary"] = _merged_summary(existing, mine["summary"], calls, dropped)
    _mark_truncated(merged, dropped[0] + dropped[1])
    mediations = {m for m in str(existing.get("mediation") or "").split(",") if m} | {m for m in str(mine.get("mediation") or "").split(",") if m}
    merged["mediation"] = ",".join(sorted(mediations))
    # A legacy record keeps its version (VAN-593): its calls were not written
    # to schema v3, so the merged record is read with legacy tolerance.
    old = existing.get("schema_version")
    if not (isinstance(old, int) and not isinstance(old, bool) and old >= RUN_RECORD_SCHEMA_VERSION):
        if old is None:
            merged.pop("schema_version", None)
        else:
            merged["schema_version"] = old
    return merged


_run_write_warned = False


def _warn_run_write_once(exc: BaseException) -> None:
    """Name the first failed run-record write on stderr (VAN-590)."""
    global _run_write_warned
    if _run_write_warned:
        return
    _run_write_warned = True
    try:
        detail = str(exc).splitlines()[0] if str(exc) else type(exc).__name__
        sys.stderr.write(
            f"[ ∅ VANTIO ] could not write the run record: {detail}. "
            "The agent continues. Later failures are not shown.\n"
        )
    except Exception:
        pass


def _overflow_snapshot(overflow: Optional[dict[str, Any]]) -> tuple[int, int, set[str]]:
    if not overflow:
        return 0, 0, set()
    hosts: set[str] = set()
    for _ in range(3):
        try:
            # Another thread may add a host while this copies the set.
            hosts = set(overflow["hosts"])
            break
        except RuntimeError:
            continue
    return int(overflow["calls"]), int(overflow["no_host"]), hosts


def _write_run_log(
    trace_id: Optional[str] = None,
    calls: Optional[list[dict[str, Any]]] = None,
    started: Optional[float] = None,
    running: bool = False,
    overflow: Optional[dict[str, Any]] = None,
) -> None:
    global _run_tmp_seq, _run_own_count, _written_generation
    generation = _generation
    whole_run = calls is None
    if whole_run:
        overflow = _overflow
    over_calls, over_no_host, over_hosts = _overflow_snapshot(overflow)
    trace_id = trace_id if trace_id is not None else _trace_id
    calls = list(calls if calls is not None else _calls)
    started = started if started is not None else _started_ms
    # Under the process-wide wrap one process owns the run's record (VAN-458).
    wrap_trace = _run_owner_pid is not None and trace_id == _trace_id
    owner = wrap_trace and _run_owner_pid == os.getpid()
    if not trace_id:
        return
    # VAN-600: the process-wide wrap (`vantio run python`) writes a record
    # with zero calls, as Node does, so the record says which hooks were
    # attached. A short shield() block with no call still writes nothing.
    if not calls and not owner:
        return
    try:
        _annotate_remote_addresses(calls)
        home = _vantio_home()
        runs = os.path.join(home, "runs")
        os.makedirs(runs, mode=0o700, exist_ok=True)
        now = datetime.now(timezone.utc)
        # Owner decision, option A (VAN-394): a call with no known host stays
        # in `calls`, but it is left out of the call count. It is shown as its
        # own count instead.
        counted = _counted_calls(calls)
        hosts = sorted({c["hostname"] for c in counted} | over_hosts)
        cli_version = os.environ.get("VANTIO_CLI_VERSION", "").strip() or None
        mediations = sorted({c.get("mediation") or "python_urllib" for c in calls})
        optics_status, application_status = _rollup_status(counted)
        customer = summarize_customer_fields(counted, application_status)
        run_id = (os.environ.get("VANTIO_RUN_ID") or "")[:128] or None
        payload: dict[str, Any] = {
            "vantio_run_log": "1",
            # Run record schema v3: vantio/schemas/run-record.v3.json (VAN-593).
            "schema_version": RUN_RECORD_SCHEMA_VERSION,
            "schema_status": SCHEMA_STATUS,
            "plane": "optics",
            "workflow": "sight_loop",
            "data_note": "Developer egress data log — metadata only; never prompts or completions.",
            "status_labels": {
                "opticsStatus": "Optics status",
                "applicationStatus": "Observed outcome",
                "applicationOutcomeLabel": "Observed outcome",
                "providerResponse": "Provider response",
            },
            "trace_id": trace_id,
            # VAN-600: say what the record is. The Node writer writes the same keys.
            "origin": "real",
            "scope": {"runtimes": ["python"], "hooks": list(_PY_HOOKS), "proc_sampling": False},
            "truncated": False,
            **({"run_id": run_id} if run_id else {}),
            "program": _program_label(),
            "system_hostname": socket.gethostname(),
            "runtime": "python",
            "mediation": ",".join(mediations),
            "started_at": datetime.fromtimestamp(started, timezone.utc).isoformat() if started else now.isoformat(),
            "generated_at": now.isoformat(),
            "duration_ms": max(0, int((now.timestamp() - started) * 1000)) if started else None,
            "cli_version": cli_version,
            # The final record says the hook finished its last write. A reader
            # may then read a run ended by a signal (not SIGKILL) as complete.
            **({"run_state": "running", "update_interval_ms": _run_interval_ms} if running else {"final_flush": True}),
            # VAN-590: `calls` lists at most calls_limit calls. The summary counts all.
            "truncated": over_calls > 0,
            **({"calls_limit": _run_max_calls, "calls_dropped": over_calls} if over_calls > 0 else {}),
            # VAN-584 + VAN-590: first sightings that waited for a busy seen
            # lock, and live.jsonl lines not written. 0 when none.
            **_live_journal_counts(),
            "calls": calls,
            "summary": {
                "total_calls": len(counted) + (over_calls - over_no_host),
                "total_bytes": _known_total_bytes(counted) if over_calls == 0 else None,
                "calls_without_host": len(calls) - len(counted) + over_no_host,
                "hosts": hosts,
                "opticsStatus": optics_status,
                "applicationStatus": application_status,
                "opticsLabel": _human_status(optics_status),
                **customer,
            },
            "residual": {
                "note": "Python wrap observes urllib (urlopen and custom openers), requests/httpx/aiohttp/urllib3/pycurl when installed, http.client, socket.connect / connect_ex / create_connection, and subprocess curl/wget/httpie/aria2c to in-scope LLM hosts. File-body size is counted from stat; contents are not read. Argv is not rewritten. Optics does not block, delay, or rewrite. Browsers stay outside this wrap.",
            },
        }
        safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in trace_id)[:80]
        path = os.path.join(runs, f"{safe}.json")
        with _run_log_lock(path):
            existing = _read_existing_run_log(path, trace_id, run_id)
            if wrap_trace and not owner:
                # Not the owner (VAN-458). It never starts or replaces the
                # record. It may add its calls to the record of the same run
                # (VAN-387); that keeps the owner's run_state.
                if existing is None:
                    return
                # Only calls this process made and has not added yet. The
                # owner alone sets run_state: the append never carries it.
                sent = [c for c in calls if _run_sent.get(id(c)) is not c]
                if not sent:
                    return
                mine = dict(payload, calls=sent)
                mine.pop("run_state", None)
                mine.pop("update_interval_ms", None)
                # Only the owner's own final write says the record is final.
                mine.pop("final_flush", None)
                merged = _merge_run_log(existing, mine)
            elif owner:
                # The owner writes its own calls, then the calls other
                # processes of the run added after its last write.
                others = existing["calls"][_run_own_count:] if existing is not None else []
                if others:
                    dropped = _dropped_from(payload)
                    payload["calls"] = calls + others
                    payload["summary"] = _merged_summary(payload, payload["summary"], payload["calls"], dropped)
                merged = payload
            else:
                merged = _merge_run_log(existing, payload)
            if merged.get("run_state") is not None:
                # A record that still says running is not a final write, so
                # no final_flush from this or an earlier write stays in it.
                merged.pop("final_flush", None)
            # Temp file in the same directory, then rename: a reader sees the
            # old record or the new one, never half of one. The temp name does
            # not end in .json.
            _run_tmp_seq += 1
            tmp = f"{path}.{os.getpid()}.{_run_tmp_seq}.tmp"
            try:
                fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
                with os.fdopen(fd, "w", encoding="utf-8") as fh:
                    json.dump(merged, fh, indent=2)
                    fh.write("\n")
                os.replace(tmp, path)
            except Exception:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass
                raise
            # Only now is the record on disk.
            if owner:
                _run_own_count = len(calls)
            elif wrap_trace:
                for c in sent:
                    _run_sent[id(c)] = c
            if whole_run:
                _written_generation = generation
    except Exception as exc:
        # A log write never stops the agent. The first failure is named once.
        _warn_run_write_once(exc)


# VAN-709: a child process of a `vantio run` (a subprocess, or a
# multiprocessing or os.fork child) does not own the run record. Its calls go
# to a part file next to the record, runs/<trace>.json.child-<pid>, which
# `vantio run` merges into the final record. The part is written at the first
# call ("running") and when the child ends ("finished"). The name does not end
# in .json, so no reader lists it. Same rule as the Node interceptor.
_child_part_pid: Optional[int] = None
_child_part_seq = 0


def _is_run_child() -> bool:
    return (
        _run_owner_pid is not None
        and _run_owner_pid != os.getpid()
        and bool(_trace_id)
        and os.environ.get("VANTIO_RUN_ISSUED_TRACE_ID") == _trace_id
    )


def _write_child_part(finished: bool) -> None:
    global _child_part_seq
    safe = "".join(ch if ch.isalnum() or ch in "-_" else "_" for ch in _trace_id)[:80]
    runs = os.path.join(_vantio_home(), "runs")
    os.makedirs(runs, mode=0o700, exist_ok=True)
    path = os.path.join(runs, f"{safe}.json.child-{os.getpid()}")
    with _lock:
        calls = list(_calls)
        dropped = int(_overflow["calls"])
    _annotate_remote_addresses(calls)
    part = {
        "vantio_child_record": "1",
        "trace_id": _trace_id,
        "state": "finished" if finished else "running",
        "runtime": "python",
        "pid": os.getpid(),
        "ppid": os.getppid(),
        "program": _program_label(),
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "calls_dropped": dropped,
        "calls": calls,
    }
    _child_part_seq += 1
    tmp = f"{path}.{os.getpid()}.{_child_part_seq}.tmp"
    try:
        fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC | getattr(os, "O_NOFOLLOW", 0), 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(part, fh)
            fh.write("\n")
        os.replace(tmp, path)
    except Exception:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def _finish_child_part() -> None:
    if _child_part_pid != os.getpid():
        return
    try:
        _write_child_part(True)
    except Exception:
        pass


def _note_child_call() -> None:
    global _child_part_pid
    if _child_part_pid == os.getpid() or not _is_run_child():
        return
    _write_child_part(False)
    _child_part_pid = os.getpid()
    # A multiprocessing child ends with os._exit, so atexit does not run in
    # it. Its finalizers do.
    mp_util = sys.modules.get("multiprocessing.util")
    if mp_util is not None:
        try:
            mp_util.Finalize(None, _finish_child_part, exitpriority=100)
        except Exception:
            pass


def _finish_run_log(session: dict[str, Any]) -> None:
    """Stop the running record, then write the final record that replaces it."""
    # Buffered live lines are written first, so the final record has the
    # final counts. Lines the journal lock still blocks after the exit budget
    # are dropped and counted here (exit_timeout), as at process exit.
    try:
        with _journal_write_lock:
            if not _flush_journal_locked(_JOURNAL_EXIT_BUDGET_S):
                with _journal_buf_lock:
                    _journal_dropped["exit_timeout"] += len(_journal_buf)
                    _journal_buf.clear()
                    _journal_gaps.clear()
    except Exception:
        pass
    global _run_closed, _run_owner_pid, _run_own_count
    _stop_running_record()
    with _run_write_lock:
        _run_closed = True
        _write_run_log(session["trace_id"], session["calls"], session["started"], overflow=session.get("overflow"))
        _finish_child_part()
        _run_owner_pid = None
        _run_own_count = 0
        _run_sent.clear()


def _reset_overflow() -> None:
    """Called under _lock when the first session starts."""
    global _run_max_calls, _generation, _written_generation
    _run_max_calls = _run_record_max_calls()
    _overflow.update(_new_overflow())
    _generation = 0
    _written_generation = -1


class _InstallToken:
    """What install() hands back so uninstall() ends the same session."""

    __slots__ = ("trace_id", "context_token")

    def __init__(self, trace_id: str, context_token: Any) -> None:
        self.trace_id = trace_id
        self.context_token = context_token


def install(trace_id: str) -> _InstallToken:
    """Start observing. Returns a token for uninstall().

    A call made while another session is active in this context (a nested
    shield(), or a shield() under `vantio run python`) joins that session, as
    before. A call with no active session, such as each task of
    asyncio.gather(shield("a"), shield("b")), starts its own session and run log.
    """
    global _depth, _started_ms, _trace_id
    with _lock:
        _depth += 1
        if _depth == 1:
            _calls.clear()
            _reset_overflow()
            with _remote_addresses_lock:
                _remote_addresses.clear()
            _sessions.clear()
            _started_ms = time.time()
            _trace_id = trace_id
            _load_policy()
            urllib.request.urlopen = _observe_urlopen  # type: ignore[assignment]
            _install_opener()
            _install_requests()
            _install_httpx()
            _install_aiohttp()
            _install_socket()
            _install_http_client()
            _install_urllib3()
            _install_pycurl()
            _install_curl_spawn()
        parent = _active_trace.get()
        key = parent if parent is not None and parent in _sessions else trace_id
        session = _sessions.get(key)
        if session is None:
            session = {"trace_id": key, "calls": [], "started": time.time(), "refs": 0, "overflow": _new_overflow()}
            _sessions[key] = session
        session["refs"] += 1
    return _InstallToken(key, _active_trace.set(key))


def uninstall(token: Optional[_InstallToken] = None) -> None:
    """End the session install() returned token for.

    Without a token it ends the first session (the process-lifetime wrap).
    """
    global _depth
    finished: Optional[dict[str, Any]] = None
    with _lock:
        if _depth <= 0:
            return
        key: Optional[str] = None
        if isinstance(token, _InstallToken):
            key = token.trace_id
            try:
                _active_trace.reset(token.context_token)
            except (ValueError, RuntimeError):
                pass
        if key is None or key not in _sessions:
            key = _trace_id if _trace_id in _sessions else next(iter(_sessions), None)
        session = _sessions.get(key) if key is not None else None
        if session is not None:
            session["refs"] -= 1
            if session["refs"] <= 0:
                finished = _sessions.pop(key)
        _depth -= 1
        last = _depth == 0
    if finished is not None:
        if finished["trace_id"] == _trace_id:
            _finish_run_log(finished)
        else:
            _write_run_log(finished["trace_id"], finished["calls"], finished["started"], overflow=finished.get("overflow"))
    if last:
        with _lock:
            if _depth != 0:
                return
            urllib.request.urlopen = _orig_urlopen  # type: ignore[assignment]
            _uninstall_opener()
            _uninstall_requests()
            _uninstall_httpx()
            _uninstall_aiohttp()
            _uninstall_socket()
            _uninstall_urllib3()
            _uninstall_pycurl()
            _uninstall_http_client()
            _uninstall_curl_spawn()
            _reset_policy()
