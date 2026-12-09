"""
Process-lifetime wrap for `vantio run python …`.

Installs the same urllib / requests / httpx / aiohttp / urllib3 / pycurl / http.client /
socket / subprocess curl, wget, httpie, and aria2c hooks as shield(), then writes
the run log on interpreter exit. Browser paths stay outside.
"""
from __future__ import annotations

import atexit
import os
import uuid

from vantio import _http_observe, _terminal
from vantio._http_observe import install, start_running_record, uninstall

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
    try:
        uninstall()
    except Exception:
        return
    try:
        calls = list(_http_observe._calls)
        counted = _http_observe._counted_calls(calls)
        _terminal.run_summary(calls, _http_observe._started_ms, _http_observe._rollup_status(counted))
    except Exception:
        return
