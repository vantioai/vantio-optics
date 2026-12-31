# LlamaIndex (Python) + Vantio Optics

LlamaIndex uses `httpx` — use the Python SDK `@shield` decorator (same as LangChain Python).

```bash
pip install 'vantio-agent-sdk==3.1.2' llama-index
```

```python
from llama_index.llms.openai import OpenAI
from vantio import shield

@shield
async def ask(q: str):
    llm = OpenAI(model="gpt-4o-mini")
    return await llm.acomplete(q)
```

Fence: observe. Phantom Engine is Early Access and is not in this repository. Python `shield()` in the current PyPI release records urllib and, when installed, httpx — which LlamaIndex uses. Pin `vantio-agent-sdk==3.1.2` (PyPI latest, checked 2026-12-13).
