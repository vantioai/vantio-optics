"""Mask secrets in recorded metadata before it is written (VAN-592).

The same rules live in packages/vantio-cli/bin/optics-mask.cjs. Both test
suites read one shared case list (tests/mask_cases.json here and
test/fixtures/mask-cases.json in the CLI), so the two runtimes cannot drift.

A path is split on "/". Each segment that looks like a secret is replaced as a
whole:

- ``{secret}``: known key prefixes (sk-, sk-ant-, sk_live_ and the like, ghp_
  and other gh?_, github_pat_, xox?-, AKIA, ASIA, AIza, npm_, glpat-, hf_) and
  JSON Web Tokens
- ``{email}``: an email address, plain or percent-encoded
- ``{id}``: a long random ID: 24+ hex characters, or a 24+ character base64 /
  base64url run that mixes character classes the way random text does

Short IDs, UUIDs (8-4-4-4-12), model names and normal words stay readable.
VANTIO_UNMASK=1 turns masking off for local debugging and prints one
warning on stderr.
"""

from __future__ import annotations

import os
import re
import sys
from typing import Any
from urllib.parse import unquote

_KEY_RE = re.compile(
    "(?<![A-Za-z0-9])(?:"
    + "|".join(
        [
            "sk-ant-[A-Za-z0-9_-]{16,}",
            "sk-[A-Za-z0-9_-]{16,}",
            "(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}",
            "gh[pousr]_[A-Za-z0-9]{20,}",
            "github_pat_[A-Za-z0-9_]{20,}",
            "xox[abposr]-[A-Za-z0-9-]{10,}",
            "(?:AKIA|ASIA)[0-9A-Z]{16}",
            "AIza[0-9A-Za-z_-]{30,}",
            "npm_[A-Za-z0-9]{20,}",
            "glpat-[A-Za-z0-9_-]{16,}",
            "hf_[A-Za-z0-9]{20,}",
            r"eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*",
        ]
    )
    + ")"
)
_EMAIL_RE = re.compile(r"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}")
_UUID_RE = re.compile(r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}")
_HEX_RE = re.compile(r"(?<![0-9A-Za-z])[0-9a-fA-F]{24,}(?![0-9A-Za-z])")
_RUN_RE = re.compile(r"[A-Za-z0-9_+=-]{24,}")
_TOKEN_RE = re.compile(r"[A-Za-z0-9._%+=~@-]+")
_PIECE_RE = re.compile(r"[-_]")
_NOT_ALNUM_RE = re.compile(r"[^A-Za-z0-9]")

_warned = False


def _unmasked() -> bool:
    global _warned
    if os.environ.get("VANTIO_UNMASK") != "1":
        return False
    if not _warned and os.environ.get("VANTIO_UNMASK_WARNED") != "1":
        _warned = True
        os.environ["VANTIO_UNMASK_WARNED"] = "1"
        try:
            sys.stderr.write(
                "[ ∅ VANTIO ] VANTIO_UNMASK=1: recorded paths, hosts, errors and MCP names are not masked. "
                "Use this for local debugging only.\n"
            )
        except Exception:
            pass
    return True


def _char_class(ch: str) -> int:
    if "a" <= ch <= "z":
        return 0
    if "A" <= ch <= "Z":
        return 1
    return 2


def _random_run(segment: str) -> bool:
    # Same rule as randomRun in optics-mask.cjs.
    for run in _RUN_RE.findall(segment):
        if max(len(piece) for piece in _PIECE_RE.split(run)) < 12:
            continue
        alnum = _NOT_ALNUM_RE.sub("", run)
        changes = 0
        letter_digit = 0
        for i in range(1, len(alnum)):
            a = _char_class(alnum[i - 1])
            b = _char_class(alnum[i])
            if a != b:
                changes += 1
            if (a == 2) != (b == 2):
                letter_digit += 1
        if letter_digit >= 4 or changes / (len(alnum) - 1) >= 0.4:
            return True
    return False


def _decoded(segment: str) -> str:
    if "%" not in segment:
        return segment
    try:
        return unquote(segment, errors="strict")
    except UnicodeDecodeError:
        return segment


def mask_segment(segment: Any) -> Any:
    """One path segment or one word of text. Returns the placeholder or the input."""
    if not isinstance(segment, str) or len(segment) < 8:
        return segment
    plain = _decoded(segment)
    if _KEY_RE.search(plain):
        return "{secret}"
    if _EMAIL_RE.search(plain):
        return "{email}"
    if _UUID_RE.fullmatch(plain):
        return segment
    if _HEX_RE.search(plain) or _random_run(plain):
        return "{id}"
    return segment


def mask_path(path: Any) -> Any:
    """A recorded URL path. The query string and fragment are dropped as before."""
    if not isinstance(path, str) or not path:
        return path
    bare = path.split("#", 1)[0].split("?", 1)[0]
    if _unmasked():
        return bare
    return "/".join(mask_segment(part) for part in bare.split("/"))


def mask_text(text: Any) -> Any:
    """Free text such as an error code: each word is checked like a path segment."""
    if not isinstance(text, str) or not text:
        return text
    if _unmasked():
        return text
    return _TOKEN_RE.sub(lambda m: mask_segment(m.group(0)), text)


def mask_host(host: Any) -> Any:
    """A host name never keeps user:password@. The rest of the host is kept."""
    if not isinstance(host, str) or not host or "@" not in host:
        return host
    if _unmasked():
        return host
    return host.rsplit("@", 1)[1]


# A path read back from a stored record. A path that cannot be handled safely
# (not a string, not starting with "/", over 512 characters, or with a space,
# control or non-ASCII character) is omitted: None, never passed on. Same rule
# as maskStoredPath in optics-mask.cjs.
_STORED_PATH_RE = re.compile(r"/[\x21-\x7e]*")
_MAX_STORED_PATH = 512


def mask_stored_path(path: Any) -> Any:
    if not isinstance(path, str):
        return None
    bare = path.split("#", 1)[0].split("?", 1)[0]
    if len(bare) > _MAX_STORED_PATH or not _STORED_PATH_RE.fullmatch(bare):
        return None
    return mask_path(bare)


def mask_mcp_record(record: Any) -> Any:
    """One MCP observation record, written or read. Server and tool names are
    masked as text; a `path` (VAN-642) passes mask_stored_path and is left out
    when it cannot be handled safely. Same rule as maskMcpRecord in Node."""
    if not isinstance(record, dict):
        return record
    out = dict(record)
    for key in ("server_id", "tool_name"):
        if isinstance(out.get(key), str):
            out[key] = mask_text(out[key])
    if "path" in out:
        path = mask_stored_path(out["path"])
        if path:
            out["path"] = path
        else:
            del out["path"]
    return out
