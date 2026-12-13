# @vantio/optics-mcp

**Vantio Optics** MCP server — read-only **Observe** for AI and editors.

This MCP lists local run logs, inspects traffic metadata, exports proofs, and discovers destinations. Phantom Engine is in development.

> Blind by design: no prompts or completions. Fence: observe only.

## Install

```bash
# from this repository
pnpm install --filter @vantio/optics-mcp

# published package, npm latest on 2026-10-21
npm install -g @vantio/optics-mcp@0.1.2
```

Generate Optics traffic first (optional but recommended):

```bash
npm install -g @vantio/cli@0.3.27
vantio run node your-agent.js
```

## Cursor / Claude Desktop config

```json
{
  "mcpServers": {
    "vantio-optics": {
      "command": "npx",
      "args": ["-y", "@vantio/optics-mcp"]
    }
  }
}
```

Local checkout:

```json
{
  "mcpServers": {
    "vantio-optics": {
      "command": "node",
      "args": [
        "/absolute/path/to/vantio-optics/packages/vantio-optics-mcp/bin/vantio-optics-mcp.js"
      ]
    }
  }
}
```

## Tools (observe only)

| Tool | Purpose |
|------|---------|
| `optics_list_runs` | List `~/.vantio/runs` |
| `optics_get_run` | Load one run (metadata only) |
| `optics_prove` | Markdown Sight Loop proof |
| `optics_discover_local` | Aggregate hosts from local logs |
| `optics_explain` | Optics privacy + fence |
| `optics_upgrade_path` | Names Phantom Engine, which is in development |

## Upgrade path

1. **Optics** (free, this MCP) — local records
2. **Phantom Engine** — in development

https://vantio.ai/pricing

## License

MIT · Vantio AI, Inc.
