# Contributing to Vantio Optics

Vantio Optics keeps local records of AI calls. This repository holds the public Optics packages.

| Path | Package |
| --- | --- |
| `packages/vantio-cli` | `@vantio/cli` on npm. Published version on 2026-11-19: `0.3.27`. This tree: `0.5.0` (release candidate, not published). |
| `packages/vantio-agent-sdk-py` | `vantio-agent-sdk` on PyPI. Published version on 2026-11-19: `3.1.2`. This tree: `3.2.0` (release candidate, not published). |
| `packages/vantio-agent-sdk` | `@vantio/agent-sdk` on npm. Published version on 2026-11-19: `0.2.4`. This tree: `0.4.0` (release candidate, not published). |
| `packages/vantio-optics-mcp` | `@vantio/optics-mcp` on npm. Published version on 2026-11-19: `0.1.2`. This tree: `0.3.0` (release candidate, not published). |
| `extensions/vantio-optics` | Editor extension. Not an npm package. |

Phantom Engine is in development and stays outside this repository. Do not add kernel code or lab material here.

## Cloud agents

Cursor cloud agents follow [AGENTS.md](AGENTS.md) and `.cursor/rules/`. The review rules in this file stay as they are.

## Development

pnpm is the package manager for the JavaScript workspace. The root `packageManager` field pins the version.

```bash
pnpm install
pnpm lint
pnpm test
pnpm build
```

CLI tests require `strace` on the machine. Python tests:

```bash
python3 -m pip install --disable-pip-version-check requests httpx aiohttp 'urllib3>=2.8.1' build
python3 -m unittest discover -s packages/vantio-agent-sdk-py/tests -t packages/vantio-agent-sdk-py -v
```

Run the CLI from source with `node packages/vantio-cli/bin/vantio.js`. That binary is this tree's version, not the npm release.

## Review rules

- Do not add the TypeScript `any` type. Use `unknown` and narrow it.
- Do not put prompts, completions, or other linguistic content into telemetry.
- Do not commit `package-lock.json` or `yarn.lock`.
- Do not add eBPF, kernel probes, `/sys/fs/bpf/` references, or imports from a Phantom Engine repository.

Publishing is documented in [docs/publishing.md](docs/publishing.md). Do not dispatch the publish workflow from a pull request.
