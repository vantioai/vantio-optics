"""VAN-454: a watched http.client call that fails after the send is recorded as not ok."""

from __future__ import annotations

import http.client
import json
import os
import socket
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from vantio import shield


class _SilentServer:
    """Accepts connections and never answers."""

    def __enter__(self) -> "_SilentServer":
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]
        self.held: list = []

        def accept() -> None:
            while True:
                try:
                    conn, _ = self.sock.accept()
                except OSError:
                    return
                self.held.append(conn)

        threading.Thread(target=accept, daemon=True).start()
        return self

    def __exit__(self, *exc: object) -> None:
        for conn in self.held:
            conn.close()
        self.sock.close()


class _HangUpServer:
    """Reads the request, then closes the connection without a response."""

    def __enter__(self) -> "_HangUpServer":
        self.sock = socket.socket()
        self.sock.bind(("127.0.0.1", 0))
        self.sock.listen(8)
        self.port = self.sock.getsockname()[1]

        def serve() -> None:
            while True:
                try:
                    conn, _ = self.sock.accept()
                except OSError:
                    return
                try:
                    conn.recv(65536)
                finally:
                    conn.close()

        threading.Thread(target=serve, daemon=True).start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.sock.close()


class _OkServer:
    def __enter__(self) -> "_OkServer":
        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def _reply(self) -> None:
                length = int(self.headers.get("Content-Length") or 0)
                if length:
                    self.rfile.read(length)
                self.send_response(200)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"{}")

            do_GET = _reply  # noqa: N815 - http.server API
            do_POST = _reply  # noqa: N815 - http.server API

            def log_message(self, *_args: object) -> None:
                return

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.httpd.server_address[1]
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        return self

    def __exit__(self, *exc: object) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()


class HttpClientFailureTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self._home = tempfile.mkdtemp()
        self._saved = {k: os.environ.get(k) for k in ("VANTIO_HOME", "VANTIO_EXTRA_LLM_HOSTS")}
        os.environ["VANTIO_HOME"] = self._home
        os.environ["VANTIO_EXTRA_LLM_HOSTS"] = "127.0.0.1"

    def tearDown(self) -> None:
        for key, value in self._saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value

    def _client_calls(self, trace: str) -> list:
        data = json.loads((Path(self._home) / "runs" / f"{trace}.json").read_text(encoding="utf-8"))
        return [c for c in data["calls"] if c.get("mediation") == "python_http_client"]

    def _assert_failed(self, rec: dict, failure_kind: str) -> None:
        self.assertIs(rec["ok"], False)
        self.assertNotIn("status", rec)
        self.assertEqual(rec["error"], "network_error")
        self.assertEqual(rec["failure_kind"], failure_kind)
        self.assertNotEqual(rec["applicationStatus"], "SUCCESS")

    async def test_request_then_getresponse_timeout_is_not_ok(self) -> None:
        with _SilentServer() as server:
            async with shield(trace_id="van454-request"):
                conn = http.client.HTTPConnection("127.0.0.1", server.port, timeout=0.5)
                conn.request("POST", "/v1/messages", body=b"{}")
                with self.assertRaises(TimeoutError):
                    conn.getresponse()
                conn.close()
        calls = self._client_calls("van454-request")
        self.assertEqual(len(calls), 1)
        self._assert_failed(calls[0], "timeout")
        self.assertEqual(calls[0]["error_class"], "TimeoutError")
        self.assertEqual(calls[0]["path"], "/v1/messages")

    async def test_putrequest_then_getresponse_timeout_is_not_ok(self) -> None:
        with _SilentServer() as server:
            async with shield(trace_id="van454-putrequest"):
                conn = http.client.HTTPConnection("127.0.0.1", server.port, timeout=0.5)
                conn.putrequest("GET", "/v1/models")
                conn.endheaders()
                with self.assertRaises(TimeoutError):
                    conn.getresponse()
                conn.close()
        calls = self._client_calls("van454-putrequest")
        self.assertEqual(len(calls), 1)
        self._assert_failed(calls[0], "timeout")

    async def test_server_hang_up_without_response_is_not_ok(self) -> None:
        with _HangUpServer() as server:
            async with shield(trace_id="van454-hangup"):
                conn = http.client.HTTPConnection("127.0.0.1", server.port, timeout=2)
                conn.request("POST", "/v1/messages", body=b"{}")
                with self.assertRaises((http.client.RemoteDisconnected, ConnectionError)):
                    conn.getresponse()
                conn.close()
        calls = self._client_calls("van454-hangup")
        self.assertEqual(len(calls), 1)
        self.assertIs(calls[0]["ok"], False)
        self.assertNotIn("status", calls[0])
        self.assertIn(calls[0]["error_class"], ("RemoteDisconnected", "ConnectionResetError"))

    async def test_normal_200_is_still_ok_with_status(self) -> None:
        with _OkServer() as server:
            async with shield(trace_id="van454-ok"):
                conn = http.client.HTTPConnection("127.0.0.1", server.port, timeout=2)
                conn.request("POST", "/v1/messages", body=b"{}")
                resp = conn.getresponse()
                self.assertEqual(resp.read(), b"{}")
                conn.putrequest("GET", "/v1/models")
                conn.endheaders()
                resp = conn.getresponse()
                self.assertEqual(resp.read(), b"{}")
                conn.close()
        calls = self._client_calls("van454-ok")
        self.assertEqual(len(calls), 2)
        for rec in calls:
            self.assertIs(rec["ok"], True)
            self.assertEqual(rec["status"], 200)
            self.assertNotIn("error", rec)
            self.assertNotIn("failure_kind", rec)


if __name__ == "__main__":
    unittest.main()
