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

from vantio._http_observe import install, start_running_record, uninstall

_installed = False


def install_process_wrap() -> None:
    global _installed
    if _installed:
        return
    tid = os.environ.get("VANTIO_TRACE_ID") or str(uuid.uuid4())
    os.environ.setdefault("VANTIO_TRACE_ID", tid)
    install(tid)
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
