# Injected onto PYTHONPATH by `vantio run python …`.
# When vantio-agent-sdk is installed, this records supported outbound calls
# for this interpreter. Missing SDK is a warning, not a crash.
# MCP awareness uses the same Node library as `vantio run node`. It does not
# replace the SDK and it does not listen.
import sys

try:
    import mcp_awareness

    mcp_awareness.install()
except Exception as exc:
    sys.stderr.write(
        f"[ ∅ VANTIO ] Python MCP awareness did not install ({type(exc).__name__}); agent continues.\n"
    )

try:
    from vantio._process_wrap import install_process_wrap

    install_process_wrap()
except ImportError:
    try:
        import atexit
        import os
        import uuid

        from vantio._http_observe import install, uninstall

        tid = os.environ.get("VANTIO_TRACE_ID") or str(uuid.uuid4())
        os.environ.setdefault("VANTIO_TRACE_ID", tid)
        install(tid)
        atexit.register(uninstall)
    except ImportError:
        sys.stderr.write(
            "[ ∅ VANTIO ] Python wrap needs vantio-agent-sdk on this interpreter.\n"
            "  pip install vantio-agent-sdk\n"
            "  Then: vantio run python agent.py\n"
        )
except Exception as exc:
    sys.stderr.write(
        f"[ ∅ VANTIO ] Python wrap did not install ({type(exc).__name__}); agent continues.\n"
    )


def _run_next_sitecustomize():
    """Run the sitecustomize this file shadows (VAN-590).

    Python imports only the first sitecustomize on sys.path, and this one is
    first. The next one, from PYTHONPATH, a venv, conda or the distro, is found
    by the same search without this directory, and run after this file, under
    the name sitecustomize. An error in it is reported the way Python reports
    one and the program continues.
    """
    import importlib.machinery
    import importlib.util
    import os

    here = os.path.dirname(os.path.realpath(__file__))
    rest = []
    for entry in sys.path:
        try:
            if os.path.realpath(entry or os.getcwd()) == here:
                continue
        except (OSError, TypeError, ValueError):
            pass
        rest.append(entry)
    spec = importlib.machinery.PathFinder.find_spec("sitecustomize", rest)
    if spec is None or spec.loader is None:
        return
    if spec.origin and os.path.realpath(spec.origin) == os.path.realpath(__file__):
        return
    module = importlib.util.module_from_spec(spec)
    ours = sys.modules.get("sitecustomize")
    sys.modules["sitecustomize"] = module
    try:
        spec.loader.exec_module(module)
    except Exception as exc:
        if ours is not None:
            sys.modules["sitecustomize"] = ours
        sys.stderr.write(
            f"Error in sitecustomize; set PYTHONVERBOSE for traceback:\n{type(exc).__name__}: {exc}\n"
        )


try:
    _run_next_sitecustomize()
except Exception as exc:
    sys.stderr.write(
        f"[ ∅ VANTIO ] could not run the next sitecustomize ({type(exc).__name__}); agent continues.\n"
    )
