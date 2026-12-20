# Vantio Optics

**Local records of AI calls.**

Optics records in-scope calls on the machine where the CLI runs. That machine can be Linux, macOS, or Windows through WSL.

Optics records destination, process, size, and timing for in-scope calls. An in-scope call is a catalog hostname or a DNS suffix of a listed name, a regional Bedrock, Mantle, agents, Vertex, or Hugging Face Inference Endpoints pattern, Ollama on port 11434 at localhost, 127.0.0.1, ::1, or [::1], or a host added with VANTIO_EXTRA_LLM_HOSTS. Prompts and completions are not stored. Phantom Engine is in development.

Free Optics needs no account and no API key.

## Install

These versions are what the public registries returned on 2026-11-19. Pin them. An unpinned install follows whatever the registry marks latest later.

| Package | Registry | Version | Install |
| --- | --- | --- | --- |
| `@vantio/cli` | npm | 0.3.27 | `npm install -g @vantio/cli@0.3.27` |
| `vantio-agent-sdk` | PyPI | 3.1.2 | `pip install 'vantio-agent-sdk==3.1.2'` |
| `@vantio/agent-sdk` | npm | 0.2.4 | `npm install @vantio/agent-sdk@0.2.4` |
| `@vantio/optics-mcp` | npm | 0.1.2 | `npx -y @vantio/optics-mcp@0.1.2` |

`@vantio/cli` needs Node.js `>=18.3.0`. `vantio-agent-sdk` needs Python `>=3.10`. There is no installer at `https://vantio.ai/install.sh`.

`@vantio/cli` 0.3.27 is npm latest. It fixes two 0.3.26 bugs: `vantio run python` failed to install the Python wrap when `vantio-agent-sdk` was installed, and Node `http`/`https` calls showed no HTTP status. Do not pin 0.3.26.

PyPI marks `vantio-agent-sdk` **3.1.2** as latest. 3.1.1 also works with CLI 0.3.27.

These pages describe the published releases in the table, including PyPI `vantio-agent-sdk` 3.1.2. They do not claim this git tree matches those registry versions. Build from this tree only when you mean to run this source.

## Quick start

```bash
npm install -g @vantio/cli@0.3.27
vantio --version
vantio run node agent.js
vantio discover --local
vantio prove --format=md
```

`vantio run` records supported Node calls (`node`, `npx`, `tsx`, `ts-node`) through the Node HTTP stack. It does not by itself record Python.

```bash
pip install 'vantio-agent-sdk==3.1.2'
vantio run python agent.py
```

Without `vantio-agent-sdk` on that interpreter, `vantio run python` does not intercept. You can also call `shield()` from the Python package. The Node package `@vantio/agent-sdk` provides a trace helper. It does not write `~/.vantio/runs`. Node records come from `vantio run`.

`@vantio/optics-mcp` reads local run logs.

The editor extension in `extensions/vantio-optics` wraps the same CLI commands. It is not an npm package.

## Phantom Engine

Optics records. It does not enroll a system and does not apply policy. A call Optics did not record was not observed.

- [vantio-optics](https://github.com/vantioai/vantio-optics)
- [@vantio/cli](https://www.npmjs.com/package/@vantio/cli)

## Docs

- [Install and versions](docs/products/optics/INSTALLATION.md)
- [Quickstart](docs/products/optics/QUICKSTART.md)
- [Public manual](docs/products/optics/README.md)
- [Recipes for coding agents](docs/products/optics/recipes/README.md) (Roadmap: Claude Code, Gemini CLI, Codex CLI, Aider, OpenHands)
- [Publishing](docs/publishing.md) (manual, disabled)

## Links

Read the manual in this repository. The pages on vantio.ai are a separate site and are not this copy.

- [Public manual](docs/products/optics/README.md)
- [vantio-optics](https://github.com/vantioai/vantio-optics)
- [@vantio/cli](https://www.npmjs.com/package/@vantio/cli)

## License

MIT. Copyright (c) 2026 Vantio AI, Inc. See [LICENSE](LICENSE).
