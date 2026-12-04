"""Record which hosts real curl contacts for each curl shape in van394-shapes.json.

Not a test. It writes `curl_truth` into both copies of the fixture:

    python3 -I van459-curl-truth.py <fixture.json> [<second copy of fixture.json>]

Each curl shape runs with the real curl on PATH, its stdin from /dev/null, in an
empty working directory, with http_proxy, https_proxy and all_proxy set to a
local server that logs each request line and answers 200. So no request leaves
the host: curl sends every transfer to that server, and the server's log names
the host of each one (the URL of a GET, the target of a CONNECT). Shapes that
set their own proxy, DNS-over-HTTPS URL, connect-to or socket are not run
(their `curl_truth` entry is null), since curl would not use the local server.
Shapes with a FIFO, socket or stdin file are in other groups and are not run.
"""

from __future__ import annotations

import http.server
import json
import os
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
from urllib.parse import urlsplit

GROUPS = ("shapes", "van459_curl")
NOT_RUN = ("-x", "--proxy", "--preproxy", "--socks", "--doh-url", "--noproxy", "--connect-to", "--unix-socket",
           "--abstract-unix-socket")


class _Log(http.server.BaseHTTPRequestHandler):
    lines: list = []

    def _answer(self) -> None:
        _Log.lines.append((self.command, self.path))
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()

    do_GET = do_POST = do_PUT = do_HEAD = do_CONNECT = do_DELETE = do_PATCH = _answer

    def log_message(self, *args: object) -> None:
        pass


def host_of(command: str, target: str) -> str:
    if command == "CONNECT":
        host = target.rsplit(":", 1)[0]
    else:
        host = urlsplit(target).hostname or ""
    return host.strip("[]").lower().rstrip(".")


def make_files(doc: dict, files_dir: str) -> None:
    for name, spec in doc["files"].items():
        path = os.path.join(files_dir, name)
        if spec.get("fifo") or spec.get("socket") or spec.get("procenv"):
            continue
        if spec.get("dir"):
            os.mkdir(path)
        elif spec.get("symlink"):
            os.symlink(spec["symlink"].replace("{dir}", files_dir), path)
        else:
            text = spec.get("text", "") + spec.get("repeat", "") * spec.get("times", 0) + spec.get("then", "")
            with open(path, "wb") as fh:
                fh.write(text.replace("{dir}", files_dir).encode("utf-8"))


def main() -> None:
    paths = sys.argv[1:]
    with open(paths[0], encoding="utf-8") as fh:
        doc = json.load(fh)
    watched = {"api.openai.com", "api.anthropic.com", "llm.example.test"}
    server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Log)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    proxy = f"http://127.0.0.1:{server.server_address[1]}"
    version = subprocess.run(["curl", "--version"], capture_output=True, text=True).stdout.split("\n")[0]
    work = tempfile.mkdtemp(prefix="van459-truth-")
    files_dir = os.path.join(work, "files")
    os.mkdir(files_dir)
    make_files(doc, files_dir)
    env = {"PATH": os.environ.get("PATH", ""), "HOME": work, "http_proxy": proxy, "https_proxy": proxy,
           "HTTPS_PROXY": proxy, "all_proxy": proxy, "ALL_PROXY": proxy}
    truth: dict = {}
    try:
        for group in GROUPS:
            for shape in doc.get(group, []):
                if shape["tool"] != "curl":
                    continue
                argv = [a.replace("{dir}", files_dir) for a in shape["argv"]]
                if any(a == n or a.startswith(n) for a in argv for n in NOT_RUN):
                    truth[shape["id"]] = None
                    continue
                cwd = tempfile.mkdtemp(dir=work)
                _Log.lines = []
                subprocess.run(["curl", *argv], cwd=cwd, env=env, stdin=subprocess.DEVNULL,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
                hosts = [host_of(c, t) for c, t in _Log.lines]
                truth[shape["id"]] = sorted(h for h in hosts if h in watched)
    finally:
        server.shutdown()
        shutil.rmtree(work, ignore_errors=True)
    doc["curl_truth"] = {"curl": version, "hosts": truth}
    text = json.dumps(doc, indent=1, ensure_ascii=False) + "\n"
    for path in paths:
        with open(path, "w", encoding="utf-8") as fh:
            fh.write(text)
    print(f"{len(truth)} shapes, {sum(v is None for v in truth.values())} not run")


if __name__ == "__main__":
    socket.setdefaulttimeout(30)
    main()
