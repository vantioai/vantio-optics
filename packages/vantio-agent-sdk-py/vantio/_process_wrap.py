"""
Process-lifetime wrap for `vantio run python …`.

Installs the same urllib / requests / httpx / aiohttp / urllib3 / pycurl / http.client /
socket / subprocess curl, wget, httpie, and aria2c hooks as shield(), then writes
the run log on interpreter exit. Browser paths stay outside.
"""
from __future__ import annotations

import atexit
import os
import sys
import uuid

from vantio import _http_observe, _terminal
from vantio._http_observe import install, start_running_record, uninstall

# VAN-581. Same line as the CLI prints for a Node run that records no calls.
ZERO_CALL_HINT = (
    "[ ∅ VANTIO ] 0 calls recorded. Only known AI hosts are recorded by default. "
    "To add hosts, set VANTIO_EXTRA_LLM_HOSTS=host1,host2.\n"
)

_installed = False


def install_process_wrap() -> None:
    global _installed
    if _installed:
        return
    tid = os.environ.get("VANTIO_TRACE_ID") or str(uuid.uuid4())
    os.environ.setdefault("VANTIO_TRACE_ID", tid)
    install(tid)
    # Same live block and Run Summary as `vantio run node` (VAN-589).
    _terminal.enable()
    # Registered first: nothing in the running-record setup may stop the final write.
    atexit.register(_shutdown)
    _installed = True
    try:
        start_running_record()
    except Exception:
        pass


def _shutdown() -> None:
    owner = _http_observe._run_owner_pid == os.getpid()
    try:
        uninstall()
    except Exception:
        return
    try:
        calls = list(_http_observe._calls)
        counted = _http_observe._counted_calls(calls)
        _terminal.run_summary(calls, _http_observe._started_ms, _http_observe._rollup_status(counted))
    except Exception:
        pass
    try:
        _zero_call_hint(owner)
    except Exception:
        return


def _zero_call_hint(owner: bool) -> None:
    """VAN-581: under `vantio run`, a run that recorded no calls says so once.

    Only the process that owns the run record prints it. --json (VANTIO_JSON=1)
    keeps stderr to the JSON events.
    """
    if not owner or _http_observe._calls:
        return
    if os.environ.get("VANTIO_JSON") == "1":
        return
    trace = os.environ.get("VANTIO_TRACE_ID")
    if not trace or os.environ.get("VANTIO_RUN_ISSUED_TRACE_ID") != trace:
        return
    sys.stderr.write(ZERO_CALL_HINT)
    sys.stderr.flush()
