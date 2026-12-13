"""MCP stdio awareness for Python children of `vantio run`.

Observe only (VAN-583). Every write goes to the child first, unchanged and
at once. The Node library then evaluates a copy of each complete line for the
record. This module does not listen, does not replace the child process, and
never withholds or rewrites a byte.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

_HELPER = Path(__file__).resolve().parent.parent / "mcp-awareness-frame.js"
_LOG_MAX = 1024 * 1024


def install() -> None:
    if os.environ.get("VANTIO_MCP_AWARENESS") not in ("on", "1"):
        return
    if getattr(subprocess, "_vantio_mcp_installed", False):
        return
    subprocess._vantio_mcp_installed = True  # type: ignore[attr-defined]
    sys.stderr.write("[ ∅ VANTIO ] mcp awareness mode=observe injection=log rug_pull=log\n")
    removed = _removed_settings()
    if removed:
        sys.stderr.write(
            f"[ ∅ VANTIO ] {', '.join(removed)}: block mode was removed. "
            "MCP findings are logged only and every frame is forwarded.\n"
        )
    # `vantio run` says this once and sets VANTIO_MCP_RULES_NOTED for its children.
    if os.environ.get("VANTIO_MCP_RULES_NOTED") != "1" and _policy_has_rules(os.environ.get("VANTIO_MCP_POLICY")):
        sys.stderr.write(
            "[ ∅ VANTIO ] VANTIO_MCP_POLICY: allow/deny rules are ignored. Optics keeps only the approved pins. "
            "Rule-based control is Phantom Engine (Roadmap).\n"
        )
    original = subprocess.Popen

    # A subclass, not a function: other code (vantio-agent-sdk, typing's
    # subprocess.Popen[bytes], isinstance checks) needs Popen to stay a class.
    class _AwarePopen(original):  # type: ignore[misc,valid-type]
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs)
            try:
                _attach(self, args, original)
            except Exception:
                pass

    subprocess.Popen = _AwarePopen  # type: ignore[misc]


_RULE_KEYS = ("default", "tools", "class_defaults", "argument_rules", "server_requests")


def _policy_has_rules(path) -> bool:
    """The operator file keeps only its `approved` pins (VAN-583)."""
    if not path:
        return False
    try:
        if not os.path.isfile(path) or os.path.getsize(path) > 64 * 1024:
            return False
        with open(path, encoding="utf-8") as handle:
            parsed = json.load(handle)
    except (OSError, ValueError):
        return False
    servers = parsed.get("servers") if isinstance(parsed, dict) else None
    if not isinstance(servers, dict):
        return False
    return any(isinstance(row, dict) and any(key in row for key in _RULE_KEYS) for row in servers.values())


def _removed_settings() -> list:
    """`vantio run` already says this once; this covers a direct import."""
    out = []
    if os.environ.get("VANTIO_MCP_MODE") == "enforce":
        out.append("VANTIO_MCP_MODE=enforce")
    if os.environ.get("VANTIO_MCP_INJECTION") == "block":
        out.append("VANTIO_MCP_INJECTION=block")
    if os.environ.get("VANTIO_MCP_RUG_PULL") == "block":
        out.append("VANTIO_MCP_RUG_PULL=block")
    return out


def _attach(proc: subprocess.Popen, args: tuple, original) -> None:
    stdin = proc.stdin
    if stdin is None or not hasattr(stdin, "write"):
        return
    command = ""
    if args and isinstance(args[0], (list, tuple)) and args[0]:
        command = str(args[0][0])
    elif args and isinstance(args[0], str):
        command = args[0]
    server_id = _server_id(command)
    orig_write = stdin.write
    orig_close = stdin.close
    pending = bytearray()

    def write(data):
        # The caller's bytes go to the child first, unchanged. The record is
        # made from a copy afterwards and cannot change what was sent.
        written = orig_write(data)
        try:
            copy = data.encode() if isinstance(data, str) else bytes(data)
            pending.extend(copy)
            while b"\n" in pending:
                line, _, _rest = bytes(pending).partition(b"\n")
                del pending[: len(line) + 1]
                _observe(server_id, line + b"\n", original)
        except Exception:
            pending.clear()
        return written

    def close():
        if pending:
            tail = bytes(pending)
            pending.clear()
            try:
                _observe(server_id, tail, original)
            except Exception:
                pass
        return orig_close()

    stdin.write = write  # type: ignore[method-assign]
    stdin.close = close  # type: ignore[method-assign]


def _observe(server_id: str, line: bytes, original) -> None:
    verdict = _ask(line, server_id, original)
    records = verdict.get("records") if isinstance(verdict, dict) else []
    if isinstance(records, list):
        _log(records)


def _ask(line: bytes, server_id: str, original) -> dict:
    node = shutil.which("node")
    if node is None or not _HELPER.is_file():
        return {"records": []}
    env = dict(os.environ)
    try:
        proc = original(
            [node, str(_HELPER), server_id],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=env,
        )
        out, _err = proc.communicate(line, timeout=5)
    except Exception:
        return {"records": []}
    try:
        parsed = json.loads(out.decode("utf-8") if out else "{}")
    except (UnicodeError, json.JSONDecodeError):
        return {"records": []}
    if not isinstance(parsed, dict):
        return {"records": []}
    return parsed


def _log(records: list) -> None:
    # Same rule as the run-log readers: a blank VANTIO_HOME is unset.
    root = (os.environ.get("VANTIO_HOME") or "").strip() or str(Path.home() / ".vantio")
    path = Path(root) / "mcp-observations.jsonl"
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        size = path.stat().st_size if path.is_file() else 0
        with path.open("a", encoding="utf-8") as handle:
            for record in records:
                if not isinstance(record, dict) or record.get("schema") != "vantio.mcp_observation.v1":
                    continue
                reason = (record.get("decision") or {}).get("reason")
                if reason in ("ignored_non_json", "empty"):
                    continue
                line = json.dumps(_masked(_with_process(record)), separators=(",", ":")) + "\n"
                if size >= _LOG_MAX:
                    return
                handle.write(line)
                size += len(line.encode("utf-8"))
    except OSError:
        return


_TRACE_ID_CHARS = frozenset("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._:-")


def _with_process(record: dict) -> dict:
    """VAN-642: `pid` is this process (the MCP client). `trace_id` is the
    `vantio run` trace id, left out when unset or not a plain token."""
    out = dict(record)
    out["pid"] = os.getpid()
    trace_id = os.environ.get("VANTIO_TRACE_ID") or ""
    if 0 < len(trace_id) <= 128 and all(ch in _TRACE_ID_CHARS for ch in trace_id):
        out["trace_id"] = trace_id
    return out


def _masked(record: dict) -> dict:
    """Server and tool names pass the same mask as recorded paths (VAN-592).
    A `path` passes the stored-path rule (VAN-642). Without the mask module a
    path is left out, never written raw."""
    try:
        from vantio._mask import mask_mcp_record
    except Exception:
        out = dict(record)
        out.pop("path", None)
        return out
    return mask_mcp_record(record)


def _server_id(command: str) -> str:
    base = command.replace("\\", "/").rsplit("/", 1)[-1]
    if base.endswith(".exe"):
        base = base[:-4]
    if base and all(ch.isalnum() or ch in "_.:-" for ch in base) and len(base) <= 64:
        return base
    return "child"
