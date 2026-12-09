"""
Terminal feedback for `vantio run python ...` (VAN-589).

Same live block and Run Summary as the Node interceptor (interceptor.cjs
logFreeObservation and its exit handler). Same rules: VANTIO_JSON=1 prints one
JSON object per line on stderr instead of text; a run with no recorded call
prints no summary, with or without --summary. Only the process-wide wrap turns
this on. shield() blocks stay silent.
"""
from __future__ import annotations

import json
import os
import sys
import time
from typing import Any, Optional

from ._outcome import SCHEMA_STATUS

_enabled = False
_owner_pid: Optional[int] = None

_HUMAN = {
    "OBSERVED": "Observed",
    "NOT_OBSERVED": "Not observed",
    "UNSUPPORTED": "Unsupported",
    "UNAVAILABLE": "Unavailable",
    "APPLICATION_ERROR": "Application error",
    "OPTICS_ERROR": "Optics error",
    "PARTIAL": "Partial",
    "SUCCESS": "Successful",
}


def enable() -> None:
    global _enabled, _owner_pid
    _enabled = True
    _owner_pid = os.getpid()


def disable() -> None:
    global _enabled, _owner_pid
    _enabled = False
    _owner_pid = None


def _active() -> bool:
    # A forked child carries the parent's calls. Only the process that turned
    # feedback on prints, as each Node process prints only its own calls.
    return _enabled and _owner_pid == os.getpid()


def _human(token: str) -> str:
    return _HUMAN.get(token, str(token or "Unavailable"))


def _colors() -> dict[str, str]:
    try:
        tty = sys.stderr.isatty()
    except Exception:
        tty = False
    on = (lambda code: code if tty else "")
    return {
        "reset": on("\x1b[0m"),
        "dim": on("\x1b[2m"),
        "bold": on("\x1b[1m"),
        "yellow": on("\x1b[33m"),
        "cyan": on("\x1b[36m"),
    }


def _json_mode() -> bool:
    return os.environ.get("VANTIO_JSON") == "1"


def _write(text: str) -> None:
    try:
        sys.stderr.write(text)
        sys.stderr.flush()
    except Exception:
        pass


def _int_or_none(value: Any) -> Optional[int]:
    if isinstance(value, bool) or not isinstance(value, int):
        return None
    return value


def live_line(rec: dict[str, Any]) -> None:
    """One block per recorded call. Same fields and order as Node."""
    if not _active():
        return
    try:
        status = rec.get("status")
        http_status = status if isinstance(status, int) and not isinstance(status, bool) else None
        application = str(rec.get("applicationStatus") or "UNAVAILABLE")
        optics = "SUCCESS"
        host = rec.get("hostname") or None
        provider = rec.get("provider") or None
        method = rec.get("method") or None
        path = rec.get("path") or None
        detail = rec.get("error_class") or None
        duration_ms = _int_or_none(rec.get("duration_ms"))
        size = _int_or_none(rec.get("bytes"))
        if _json_mode():
            _write(json.dumps({
                "schema_status": SCHEMA_STATUS,
                "event": "observation",
                "opticsStatus": optics,
                "applicationStatus": application,
                "httpStatus": http_status,
                "host": host,
                "provider": provider,
                "method": method,
                "path": path,
                "detail": detail,
                "duration_ms": duration_ms,
                "bytes": size,
            }, separators=(",", ":")) + "\n")
            return
        c = _colors()
        lines = [
            "",
            f"{c['dim']}[ ∅ VANTIO ]{c['reset']} Optics status: {_human(optics)}",
            f"  Application outcome: {_human(application)}",
            f"  http_status: {'none' if http_status is None else http_status}",
        ]
        if host:
            lines.append(f"  host:     {c['cyan']}{host}{c['reset']}")
        if provider:
            lines.append(f"  provider: {provider}")
        if method:
            lines.append(f"  method:   {method}{' ' + str(path) if path else ''}")
        if detail:
            lines.append(f"  detail:   {detail}")
        if duration_ms is not None:
            lines.append(f"  duration: {duration_ms}ms")
        if size is not None:
            lines.append(f"  bytes:    {size:,}")
        lines.append(f"  pid:      {os.getpid()}")
        lines.append(f"  {c['dim']}Observed locally. Prompts and completions are never stored.{c['reset']}")
        lines.append(f"  {c['dim']}Next: vantio tail{c['reset']}")
        _write("\n".join(lines) + "\n")
    except Exception:
        return


def run_summary(calls: list[dict[str, Any]], started_s: float, rollup: tuple[str, str]) -> None:
    """Printed once when the interpreter exits. Nothing when no call was recorded."""
    if not _active():
        return
    try:
        if not calls:
            return
        counted = [c for c in calls if c and c.get("hostname")]
        no_host = len(calls) - len(counted)
        hosts: list[str] = []
        for call in counted:
            if call["hostname"] not in hosts:
                hosts.append(call["hostname"])
        sizes = [_int_or_none(c.get("bytes")) for c in counted]
        known_total = sum(s for s in sizes if s is not None)
        all_known = all(s is not None for s in sizes)
        duration_ms = max(0, int((time.time() - started_s) * 1000)) if started_s else 0
        if _json_mode():
            _write(json.dumps({
                "schema_status": SCHEMA_STATUS,
                "event": "run_summary",
                "opticsStatus": rollup[0],
                "applicationStatus": rollup[1],
                "calls": len(counted),
                "calls_without_host": no_host,
                "hosts": hosts,
                "total_bytes": known_total if all_known else None,
                "duration_ms": duration_ms,
            }, separators=(",", ":")) + "\n")
            return
        c = _colors()
        if known_total > 0:
            total_text = f"{known_total:,}"
        else:
            total_text = "0" if not counted else "unknown"
        lines = [
            "",
            f"{c['dim']}[ ∅ VANTIO ]{c['reset']} {c['bold']}Run Summary{c['reset']}",
            f"  LLM calls:    {c['yellow']}{len(counted)}{c['reset']}",
            f"  Hosts:        {c['cyan']}{', '.join(hosts) or 'none'}{c['reset']}",
            f"  Total bytes:  {total_text}",
            f"  Duration:     {duration_ms / 1000:.1f}s",
        ]
        if no_host > 0:
            lines.append(f"  Calls with no known host: {no_host} (not counted above)")
        lines.append(f"  {c['dim']}→ Run `vantio prove` to export a local proof artifact from this run.{c['reset']}")
        lines.append("")
        _write("\n".join(lines))
    except Exception:
        return
