"""VAN-459: curl -K - and wget -i - read the child's stdin, and //dev/stdin and
other spellings of /dev/stdin name the child's stdin too.

The wrapper reads stdin only when it is a regular file, and never opens any
spelling of /dev/stdin. Stdin that is a pipe is left to the child: the call is
recorded with no host and the child still gets every byte. Every command is a
stand-in on PATH. No network call is made.
"""

from __future__ import annotations

import json
import os
import shutil
import subprocess
import sys
import tempfile
import textwrap
import unittest

_HERE = os.path.dirname(os.path.abspath(__file__))
_SDK_DIR = os.path.dirname(_HERE)
MARK = "mark.example.test"
WATCHED = "api.openai.com"
CFG = f'url = "https://{WATCHED}/v1"\n'

# Each step runs one command, then a call to MARK, so the run log splits into
# the calls of each step. A stand-in given "-" reads its stdin to the end and
# appends the byte count to $SEEN.
_AGENT = textwrap.dedent(
    """
    import asyncio, json, os, subprocess, sys
    sys.path.insert(0, sys.argv[1])
    from vantio import shield

    MARK = %r

    def mark():
        subprocess.run(["curl", f"https://{MARK}/"], stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)

    def body():
        for step in json.loads(os.environ["STEPS"]):
            kind = step["kind"]
            if kind == "popen":
                stdin = {"devnull": subprocess.DEVNULL, "inherit": None, "pipe": subprocess.PIPE}[step["stdin"]]
                p = subprocess.Popen(step["argv"], stdin=stdin, stdout=subprocess.DEVNULL,
                                     stderr=subprocess.DEVNULL, cwd=step.get("cwd"))
                if step["stdin"] == "pipe":
                    p.stdin.write(step.get("write", "").encode())
                    p.stdin.close()
                p.wait(timeout=10)
            elif kind == "run_input":
                subprocess.run(step["argv"], input=step["input"].encode(), stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=10)
            elif kind == "system":
                os.system(step["cmd"])
            mark()

    async def main():
        async with shield(trace_id=os.environ["TRACE"]):
            body()

    asyncio.run(main())
    """
) % MARK


class _Run:
    def __init__(self) -> None:
        self.work = tempfile.mkdtemp(prefix="van459-py-")
        self.bin = os.path.join(self.work, "bin")
        self.home = os.path.join(self.work, "home")
        self.files = os.path.join(self.work, "files")
        for d in (self.bin, self.home, self.files):
            os.makedirs(d)
        stand = '#!/bin/sh\nfor a in "$@"; do if [ "$a" = "-" ]; then wc -c | tr -d " " >> "$SEEN"; break; fi; done\nexit 0\n'
        for tool in ("curl", "wget"):
            path = os.path.join(self.bin, tool)
            with open(path, "w", encoding="utf-8") as fh:
                fh.write(stand)
            os.chmod(path, 0o755)
        for name in ("cfg", "stdin-cfg"):
            with open(os.path.join(self.files, name), "w", encoding="utf-8") as fh:
                fh.write(CFG)
        with open(os.path.join(self.files, "list"), "w", encoding="utf-8") as fh:
            fh.write(f"https://{WATCHED}/v1\n")
        os.symlink("/dev/stdin", os.path.join(self.files, "lnk-stdin"))
        os.symlink("/dev", os.path.join(self.files, "lnk-dev"))
        os.symlink("/dev/fd", os.path.join(self.files, "lnk-fd"))
        # A file named "-" in the agent's working directory: "-K -" must not read it.
        with open(os.path.join(self.work, "-"), "w", encoding="utf-8") as fh:
            fh.write(CFG)
        self.agent = os.path.join(self.work, "agent.py")
        with open(self.agent, "w", encoding="utf-8") as fh:
            fh.write(_AGENT)
        self.seen = os.path.join(self.work, "seen")

    def close(self) -> None:
        shutil.rmtree(self.work, ignore_errors=True)

    def run(self, trace: str, steps: list, stdin_mode: str) -> list:
        env = {
            "PATH": self.bin + os.pathsep + os.environ.get("PATH", ""),
            "HOME": self.home,
            "VANTIO_HOME": self.home,
            "VANTIO_EXTRA_LLM_HOSTS": MARK,
            "NO_PROXY": "*",
            "SEEN": self.seen,
            "TRACE": trace,
            "STEPS": json.dumps(steps).replace("{dir}", self.files),
        }
        cmd = [sys.executable, "-I", self.agent, _SDK_DIR]
        if stdin_mode == "file":
            with open(os.path.join(self.files, "stdin-cfg"), "rb") as fh:
                done = subprocess.run(cmd, stdin=fh, cwd=self.work, env=env, capture_output=True, text=True, timeout=120)
        else:
            # The agent's stdin is a pipe that the test writes CFG into and closes.
            done = subprocess.run(cmd, input=CFG, cwd=self.work, env=env, capture_output=True, text=True, timeout=120)
        if done.returncode != 0:
            raise AssertionError(f"the agent failed ({done.returncode}): {done.stderr[-2000:]}")
        with open(os.path.join(self.home, "runs", f"{trace}.json"), encoding="utf-8") as fh:
            log = json.load(fh)
        per: list = [[]]
        for call in log["calls"]:
            if call.get("hostname") == MARK:
                per.append([])
            else:
                per[-1].append(call.get("hostname"))
        per.pop()
        return per

    def seen_counts(self) -> list:
        try:
            with open(self.seen, encoding="utf-8") as fh:
                return [int(x) for x in fh.read().split()]
        except OSError:
            return []


class StdinTests(unittest.TestCase):
    def setUp(self) -> None:
        self.r = _Run()
        self.addCleanup(self.r.close)

    def check(self, trace: str, cases: list, stdin_mode: str) -> None:
        got = self.r.run(trace, [c[1] for c in cases], stdin_mode)
        self.assertEqual(len(got), len(cases), "one mark call per step")
        wrong = [f"{c[0]}: got {g}, expected {c[2]}" for c, g in zip(cases, got) if g != c[2]]
        self.assertEqual(wrong, [])

    def test_other_spellings_of_dev_stdin_are_never_opened(self) -> None:
        # The parent's stdin is a regular file with a watched URL: reading any
        # of these paths here would record that host.
        def k(path: str, tool: str = "curl") -> dict:
            flag = "-K" if tool == "curl" else "-i"
            return {"kind": "popen", "argv": [tool, flag, path], "stdin": "devnull"}

        self.check("van459pyspell", [
            ("//dev/stdin", k("//dev/stdin"), [None]),
            ("///dev//stdin", k("///dev//stdin"), [None]),
            ("/dev/./stdin", k("/dev/./stdin"), [None]),
            ("/dev/../dev/stdin", k("/dev/../dev/stdin"), [None]),
            ("a link to /dev/stdin", k("{dir}/lnk-stdin"), [None]),
            ("through a link to /dev", k("{dir}/lnk-dev/stdin"), [None]),
            ("through a link to /dev/fd", k("{dir}/lnk-fd/0"), [None]),
            ("/dev/fd/0", k("/dev/fd/0"), [None]),
            ("/proc/self/fd/0", k("/proc/self/fd/0"), [None]),
            ("/proc/self/../self/fd/0", k("/proc/self/../self/fd/0"), [None]),
            ("a relative path to /dev/stdin", k("../../../../../../../../../../dev/stdin"), [None]),
            ("wget -i //dev/stdin", k("//dev/stdin", "wget"), [None]),
            # Negative: a regular file with the same content is read.
            ("a regular config", k("{dir}/cfg"), [WATCHED]),
        ], "file")

    def test_curl_k_dash_reads_a_regular_file_never_a_pipe_never_a_file_named_dash(self) -> None:
        self.check("van459pydash", [
            ("-K - inherit (regular file)", {"kind": "popen", "argv": ["curl", "-K", "-"], "stdin": "inherit"}, [WATCHED]),
            ("os.system curl -K - (regular file)", {"kind": "system", "cmd": "curl -K - >/dev/null 2>&1"}, [WATCHED]),
            # DEVNULL: no bytes, and the file named "-" in the working directory is not read.
            ("-K - DEVNULL", {"kind": "popen", "argv": ["curl", "-K", "-"], "stdin": "devnull"}, []),
            ("-i - DEVNULL", {"kind": "popen", "argv": ["wget", "-i", "-"], "stdin": "devnull"}, []),
            # A pipe is the child's: never read, one call with no host.
            ("-K - PIPE", {"kind": "popen", "argv": ["curl", "-K", "-"], "stdin": "pipe", "write": CFG}, [None]),
            ("-i - PIPE", {"kind": "popen", "argv": ["wget", "-i", "-"], "stdin": "pipe",
                           "write": f"https://{WATCHED}/v1\n"}, [None]),
            # subprocess.run(input=...) hands Popen a PIPE and writes the input
            # later, so the wrapper cannot see it: one call with no host.
            ("-K - run(input=)", {"kind": "run_input", "argv": ["curl", "-K", "-"], "input": CFG}, [None]),
        ], "file")
        counts = self.r.seen_counts()
        n = len(CFG.encode())
        self.assertEqual(counts[-3:], [n, len(f"https://{WATCHED}/v1\n".encode()), n], counts)

    def test_curl_k_dash_on_an_inherited_pipe_is_left_to_the_child(self) -> None:
        self.check("van459pypipe", [
            ("-K - inherit (pipe)", {"kind": "popen", "argv": ["curl", "-K", "-"], "stdin": "inherit"}, [None]),
        ], "pipe")
        self.assertEqual(self.r.seen_counts(), [len(CFG.encode())])

    def test_a_relative_path_is_read_from_the_childs_working_directory(self) -> None:
        def step(argv: list, cwd: bool) -> dict:
            out = {"kind": "popen", "argv": argv, "stdin": "devnull"}
            if cwd:
                out["cwd"] = "{dir}"
            return out

        self.check("van459pycwd", [
            ("-K cfg with cwd", step(["curl", "-K", "cfg"], True), [WATCHED]),
            ("-i list with cwd", step(["wget", "-i", "list"], True), [WATCHED]),
            # Negative: the agent's own directory has no such file. curl stops
            # before any transfer on a missing -K file; wget reads no list.
            ("-K cfg without cwd", step(["curl", "-K", "cfg"], False), []),
            ("-i list without cwd", step(["wget", "-i", "list"], False), []),
        ], "file")


if __name__ == "__main__":
    unittest.main()
