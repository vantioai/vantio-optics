"""
Vantio Optics Python SDK: see what your AI agents send. Local, metadata only.
Provides shield() decorator/context-manager and report_anomaly() for cloud ingest.
fetch_policy() does not load a policy. redact_pii() does not rewrite text.
Phantom Engine is in development (Roadmap).
Zero dependencies beyond the Python standard library. requests, httpx, and
aiohttp are optional: if they are installed, shield() observes them the same way
as urllib.
"""
from __future__ import annotations

import asyncio
import functools
import hashlib
import inspect
import hmac
import json
import os
import sys
import urllib.parse
import urllib.request
import urllib.error
import uuid
import warnings
import contextvars
from contextvars import ContextVar
from dataclasses import dataclass, field
from typing import Any, Awaitable, Callable, Coroutine, List, Optional, ParamSpec, TypeVar, overload

from ._http_observe import install as install_http_observe
from ._http_observe import uninstall as uninstall_http_observe
from ._telemetry import send_run_telemetry_once

T = TypeVar("T")
P = ParamSpec("P")
R = TypeVar("R")

_trace_id_var: ContextVar[Optional[str]] = ContextVar("vantio_trace_id", default=None)


def _sdk_version() -> Optional[str]:
    """Best-effort SDK version for anonymous telemetry. Never raises."""
    try:
        from vantio import __version__  # lazy import — avoids an import cycle
        return __version__
    except Exception:
        return None


@dataclass
class VantioContext:
    trace_id: str


def _is_async_callable(fn: object) -> bool:
    if inspect.iscoroutinefunction(fn):
        return True
    call = getattr(fn, "__call__", None)
    return call is not None and inspect.iscoroutinefunction(call)


def _decorate(fn: Callable[P, Awaitable[R]], trace_id: Optional[str]) -> Callable[P, Coroutine[Any, Any, R]]:
    """Shared decorator implementation used by both `@shield` (bare) and
    `@shield(trace_id=...)` (via _ShieldContextManager.__call__ below) so the
    two entry points can never drift out of sync with each other.

    Only async functions are accepted. A sync function is rejected here, at
    decoration time, before its body can run."""
    if not callable(fn):
        raise TypeError(f"shield() decorates an async function; got {type(fn).__name__}")
    if not _is_async_callable(fn):
        name = getattr(fn, "__qualname__", None) or getattr(fn, "__name__", None) or type(fn).__name__
        raise TypeError(
            f"@shield needs an async function (async def); {name!r} is not async. "
            "For sync code, use `async with shield():` around the call."
        )

    @functools.wraps(fn)
    async def wrapper(*args: P.args, **kwargs: P.kwargs) -> R:
        tid = trace_id or str(uuid.uuid4())
        token = _trace_id_var.set(tid)
        # Lane 1: anonymous, opt-in, once-per-process usage ping. Never blocks.
        send_run_telemetry_once(_sdk_version())
        observe = install_http_observe(tid)
        try:
            return await fn(*args, **kwargs)
        finally:
            uninstall_http_observe(observe)
            _trace_id_var.reset(token)

    return wrapper


class _ShieldContextManager:
    """Async context manager form: async with shield() as ctx: ...

    Also callable as a decorator factory so `@shield(trace_id="x")` works —
    without __call__ here, `shield(trace_id="x")` returns this object, and
    `@shield(trace_id="x")` would then try to call it as a decorator and fail
    with a confusing "object is not callable" TypeError.
    """

    def __init__(self, trace_id: Optional[str] = None) -> None:
        self._trace_id = trace_id or str(uuid.uuid4())
        self._token: Optional[contextvars.Token[Optional[str]]] = None
        self._observe: Any = None

    async def __aenter__(self) -> VantioContext:
        self._token = _trace_id_var.set(self._trace_id)
        # Lane 1: anonymous, opt-in, once-per-process usage ping. Never blocks.
        send_run_telemetry_once(_sdk_version())
        self._observe = install_http_observe(self._trace_id)
        return VantioContext(trace_id=self._trace_id)

    async def __aexit__(self, *_: Any) -> None:
        observe, self._observe = self._observe, None
        uninstall_http_observe(observe)
        if self._token is not None:
            _trace_id_var.reset(self._token)

    def __call__(self, fn: Callable[P, Awaitable[R]]) -> Callable[P, Coroutine[Any, Any, R]]:
        return _decorate(fn, self._trace_id)


@overload
def shield(fn: Callable[P, Awaitable[R]], *, trace_id: Optional[str] = None) -> Callable[P, Coroutine[Any, Any, R]]: ...


@overload
def shield(fn: None = None, *, trace_id: Optional[str] = None) -> _ShieldContextManager: ...


def shield(
    fn: Optional[Callable[P, Awaitable[R]]] = None, *, trace_id: Optional[str] = None
) -> "Callable[P, Coroutine[Any, Any, R]] | _ShieldContextManager":
    """
    shield() — canonical Vantio interceptor.

    Use as a decorator:
        @shield
        async def run_agent(): ...

    With an explicit, pinned trace id:
        @shield(trace_id="my-fixed-id")
        async def run_agent(): ...

    Or as a context manager:
        async with shield() as ctx:
            print(ctx.trace_id)
            await run_agent()

    Generates a VANTIO_TRACE_ID and propagates it via contextvars through
    every async hop in the call tree. While active, shield() observes urllib
    and, when those libraries are installed, requests, httpx, and aiohttp —
    metadata only. socket.connect / connect_ex, http.client, urllib3, and subprocess curl/wget to in-scope hosts share
    host-block and observe. Browsers stay outside this wrap.
    """
    if fn is None:
        # Called as shield() or shield(trace_id=...) — return an object that
        # works as either an async context manager or a decorator factory,
        # since the caller's intent isn't known until it's used one way or
        # the other.
        return _ShieldContextManager(trace_id=trace_id)

    # Called as bare @shield.
    return _decorate(fn, trace_id)


def get_current_trace_id() -> Optional[str]:
    """Returns the VANTIO_TRACE_ID for the current async context, or None."""
    return _trace_id_var.get()


def _ingest_url_problem(raw: str) -> Optional[str]:
    """Return why an ingest URL is refused, or None when it may carry the key.

    Same rule as ``vantio export``: http or https only, no credentials in the
    URL, and plain http only to this machine.
    """
    try:
        parsed = urllib.parse.urlsplit(str(raw))
        host = (parsed.hostname or "").lower()
        has_credentials = parsed.username is not None or parsed.password is not None
    except ValueError:
        return "ingest URL is not valid"
    scheme = parsed.scheme.lower()
    if scheme not in ("http", "https") or not parsed.netloc:
        return "ingest URL must be http or https"
    if has_credentials:
        return "ingest URL must not contain credentials"
    if scheme == "http" and host not in ("localhost", "127.0.0.1", "::1"):
        return "ingest URL refuses plaintext to a remote host"
    return None


class _RefuseRedirect(urllib.request.HTTPRedirectHandler):
    """The ingest request carries the API key, so it never follows a redirect.

    urllib would send the identity header on to the new URL, which can be
    another host or plain http.
    """

    def redirect_request(self, req, fp, code, msg, headers, newurl):  # type: ignore[no-untyped-def]
        raise urllib.error.HTTPError(req.full_url, code, "redirect refused", headers, fp)


def _open_ingest(req: urllib.request.Request, timeout: float) -> Any:
    return urllib.request.build_opener(_RefuseRedirect).open(req, timeout=timeout)


async def report_anomaly(
    *,
    target_host: Optional[str] = None,
    bytes_severed: Optional[int] = None,
    pid: Optional[int] = None,
    timestamp_ns: Optional[int] = None,
    action_taken: str = "OBSERVED",
    ingest_url: Optional[str] = None,
    api_key: Optional[str] = None,
    audit_mode: Optional[bool] = None,
) -> None:
    """
    Send an anomaly event to the Vantio ingest endpoint.

    Scope: Phantom Engine and Enterprise, separately provisioned. This is not
    part of free Optics, which runs local-first with no account and no API key.

    Must be called within a shield() context. Non-fatal — never crashes the agent.
    Activated only when VANTIO_CLOUD_INGEST=true (or '1').
    """
    trace_id = get_current_trace_id()
    if trace_id is None:
        warnings.warn("[vantio] report_anomaly() called outside shield() context — skipping")
        return

    cloud = os.environ.get("VANTIO_CLOUD_INGEST", "").lower() in ("true", "1")
    if not cloud:
        return

    url = ingest_url or os.environ.get("VANTIO_INGEST_URL")
    key = api_key or os.environ.get("VANTIO_API_KEY")
    if not url or not key:
        return

    # The identity header carries the API key. It never goes over plain http
    # to another machine.
    problem = _ingest_url_problem(url)
    if problem:
        warnings.warn(f"[vantio] report_anomaly() skipped: {problem}")
        return

    is_audit = audit_mode if audit_mode is not None else os.environ.get("VANTIO_AUDIT_MODE") == "1"

    payload = json.dumps({
        "traceId": trace_id,
        "auditMode": is_audit,
        "eventPayload": {
            k: v for k, v in {
                "target_host":   target_host,
                "bytes_severed": bytes_severed,
                "pid":           pid,
                "timestamp_ns":  timestamp_ns,
                "action_taken":  action_taken,
            }.items() if v is not None
        },
    }).encode("utf-8")

    # HMAC-SHA256 of the trace ID keyed by the API key.
    # Sent as x-vantio-hmac for optional future server-side validation.
    # Note: the server currently returns its own HMAC over the response in
    # x-vantio-signature; this outbound header is not validated server-side today.
    sig = hmac.new(key.encode(), trace_id.encode(), hashlib.sha256).hexdigest()

    try:
        req = urllib.request.Request(
            f"{url.rstrip('/')}/api/v1/ingest",
            data=payload,
            headers={
                "Content-Type":      "application/json",
                "x-vantio-identity": key,
                "x-vantio-hmac":     sig,
            },
            method="POST",
        )
        loop = asyncio.get_running_loop()
        # Bound the blocking urlopen — without a timeout a stalled ingest endpoint
        # would hang the executor thread (and this coroutine) indefinitely.
        await loop.run_in_executor(None, functools.partial(_open_ingest, req, 5))
    except Exception as exc:
        # Non-fatal — never crash the agent over an ingest failure. But NOT
        # silent: a bare `except: pass` here made a 403 (e.g. a free-tier key
        # attempting cloud ingest, which requires Pro/Enterprise) or any other
        # persistent failure completely invisible. Mirrors the JS SDK, which
        # already surfaces non-fatal ingest failures via console.warn.
        warnings.warn(f"[vantio] report_anomaly() ingest request failed (non-fatal): {exc}")


# ── Policy fetch (parity with JS SDK fetchPolicy) ─────────────────────────────


@dataclass
class VantioPolicy:
    """
    Local policy shape. Optics does not fetch it and does not apply it.
    Phantom Engine is in development (Roadmap). Build one manually in tests.

    Note: the ``pii_redact`` attribute corresponds to ``redact_pii`` in the
    JSON policy object and in the JS SDK. Named ``pii_redact`` here to avoid
    shadowing the module-level ``redact_pii()`` function.
    """
    enforce: bool = False
    # Accepted for compatibility only. Optics never acts on it: it stores no
    # prompts or completions and does not redact request text.
    pii_redact: bool = False
    pii_types: List[str] = field(default_factory=lambda: ["ssn", "email", "credit_card", "phone"])
    allowed_hosts: List[str] = field(default_factory=list)
    blocked_hosts: List[str] = field(default_factory=list)
    max_request_bytes: int = 0
    spend_cap_usd: float = 0.0
    # When true, enforcement decisions should be logged/reported as DRY_RUN_*
    # events but requests are NOT blocked. Mirrors dry_run in the JS SDK.
    dry_run: bool = False


def _normalize_policy(raw: dict) -> VantioPolicy:
    """Coerce an untrusted policy dict to a VantioPolicy with safe defaults."""
    def _bool(v: Any, d: bool) -> bool:
        return v if isinstance(v, bool) else d

    def _str_list(v: Any, d: List[str]) -> List[str]:
        if isinstance(v, list):
            return [x for x in v if isinstance(x, str)]
        return list(d)

    def _nonneg(v: Any, d: float) -> float:
        try:
            n = float(v)
            return n if n >= 0 else d
        except (TypeError, ValueError):
            return d

    return VantioPolicy(
        enforce=_bool(raw.get("enforce"), False),
        pii_redact=_bool(raw.get("redact_pii"), False),
        pii_types=_str_list(raw.get("pii_types"), ["ssn", "email", "credit_card", "phone"]),
        allowed_hosts=_str_list(raw.get("allowed_hosts"), []),
        blocked_hosts=_str_list(raw.get("blocked_hosts"), []),
        max_request_bytes=int(_nonneg(raw.get("max_request_bytes"), 0)),
        spend_cap_usd=float(_nonneg(raw.get("spend_cap_usd"), 0.0)),
        dry_run=_bool(raw.get("dry_run"), False),
    )


def fetch_policy(
    api_key: str,
    *,
    ingest_url: Optional[str] = None,
    timeout: float = 5.0,
) -> VantioPolicy:
    """
    Optics does not fetch a policy and does not send the API key.

    This writes a loud line and returns a permissive :class:`VantioPolicy`.
    Phantom Engine is in development (Roadmap).
    """
    del api_key, ingest_url, timeout
    sys.stderr.write(
        "[ ∅ VANTIO ] fetch_policy does not load a policy and does not send VANTIO_API_KEY. "
        "Phantom Engine is in development (Roadmap). Optics stays observational.\n"
    )
    return VantioPolicy()


# ── Local text helper (parity name with JS SDK redactPII) ─────────────────────


@dataclass
class RedactionResult:
    """
    Result of a :func:`redact_pii` call.

    Attributes:
        text:       The original string. Optics does not rewrite it.
        redactions: Always empty. Phantom Engine is in development (Roadmap).
    """
    text: str
    redactions: List[str]


def redact_pii(
    text: str,
    pii_types: Optional[List[str]] = None,
) -> RedactionResult:
    """
    Optics does not rewrite request text.

    This writes a loud line and returns the original text with an empty
    redaction list. Phantom Engine is in development (Roadmap).
    """
    # Intentionally a no-op. Optics stores no prompts or completions, so there
    # is nothing for it to scrub. The function and its pii_types argument stay
    # so existing callers keep working. It does not remove PII from text.
    del pii_types
    sys.stderr.write(
        "[ ∅ VANTIO ] redact_pii does not rewrite request text. "
        "Phantom Engine is in development (Roadmap).\n"
    )
    if not isinstance(text, str):
        return RedactionResult(text=text, redactions=[])
    return RedactionResult(text=text, redactions=[])
