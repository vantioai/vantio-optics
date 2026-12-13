"""Documented shield() usage. tests/test_typing.py runs pyright on this file."""
from vantio import shield, VantioContext


@shield
async def run() -> int:
    return 1


@shield(trace_id="fixed")
async def run_pinned(x: int) -> str:
    return str(x)


async def main() -> None:
    async with shield() as ctx:
        tid: str = ctx.trace_id
        print(tid)
    async with shield(trace_id="t") as ctx2:
        c: VantioContext = ctx2
        print(c)
    n: int = await run()
    s: str = await run_pinned(3)
    print(n, s)
