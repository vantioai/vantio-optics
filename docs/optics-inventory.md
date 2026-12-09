# `vantio inventory` (Roadmap)

> **Roadmap.** This command is on `main` but is not in a published `@vantio/cli` release. The npm release (0.3.27) does not have it. This page stays labelled Roadmap until a release ships it. Wording on this page is pending review.

`vantio inventory` lists the agent tooling configured on this machine: MCP servers, skills, agents, commands and plugins. It reads config files only.

What it never does:

- It never runs a command, server or script that it finds.
- It opens no network connection and uploads nothing. Telemetry is not involved.
- It does not block, change or protect any tool. It reports what the config files say.
- It never prints env values, header values, URL paths or queries, or args that look like secrets.

## Usage

```bash
vantio inventory                    # table, saves a snapshot
vantio inventory --json --no-save   # JSON, writes nothing
vantio inventory --fail-on-change   # exit 3 if anything changed since the snapshot
vantio inventory --project ../app   # read project files from another directory
```

## Sources

The source list is one table (`SOURCES` in `packages/vantio-cli/bin/optics-inventory.cjs`). Adding a tool is one row. "Confirmed" means the path and format were checked against the tool's own documentation on 2026-12-08. "Best-effort" rows were not confirmed and may be wrong or out of date.

| Tool | Location | Scope | What is read | Status |
| --- | --- | --- | --- | --- |
| Claude Code | `~/.claude.json` | user, and per-project (local) | `mcpServers`, `projects.<path>.mcpServers` | Confirmed |
| Claude Code | `.mcp.json` in the project | project | `mcpServers` | Confirmed |
| Claude Code | `~/.claude/settings.json`, `.claude/settings.json`, `.claude/settings.local.json` | user, project | `enabledPlugins` | Confirmed (file); plugin key best-effort |
| Claude Code | `~/.claude/skills/<name>/SKILL.md`, `.claude/skills/<name>/SKILL.md` | user, project | skills | Confirmed |
| Claude Code | `~/.claude/agents/*.md`, `.claude/agents/*.md` | user, project | agents | Confirmed |
| Claude Code | `~/.claude/commands/**/*.md`, `.claude/commands/**/*.md` | user, project | commands | Confirmed |
| Claude Code | `~/.claude/plugins/installed_plugins.json` | user | installed plugins and their `.claude-plugin/plugin.json` | Best-effort (file location confirmed, format not documented) |
| Cursor | `~/.cursor/mcp.json`, `.cursor/mcp.json` | user, project | `mcpServers` | Best-effort |
| VS Code | `.vscode/mcp.json` | project | `servers` | Confirmed |
| VS Code | user profile `mcp.json` (`~/.config/Code/User`, `~/Library/Application Support/Code/User`, `%APPDATA%\Code\User`) | user | `servers` | Best-effort (per-OS path) |
| VS Code | `settings.json` (user profile and `.vscode/`) | user, project | `mcp.servers` | Best-effort (older form) |
| Codex | `~/.codex/config.toml`, `.codex/config.toml` | user, project | `[mcp_servers.<name>]` | Confirmed |
| Gemini CLI | `~/.gemini/settings.json`, `.gemini/settings.json` | user, project | `mcpServers` | Confirmed |
| Windsurf | `~/.codeium/windsurf/mcp_config.json`, `~/.codeium/windsurf-next/mcp_config.json` | user | `mcpServers` | Confirmed |
| Windsurf | `$XDG_CONFIG_HOME/devin/mcp_config.json` (default `~/.config/devin`), `%AppData%\devin\mcp_config.json` | user | `mcpServers` | Confirmed |
| Zed | `.zed/settings.json` | project | `context_servers` | Confirmed |
| Zed | `~/.config/zed/settings.json`, `%APPDATA%\Zed\settings.json` | user | `context_servers` | Best-effort (user path) |
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` (macOS), `%APPDATA%\Claude\claude_desktop_config.json` (Windows), `~/.config/Claude/claude_desktop_config.json` (Linux) | user | `mcpServers` | Confirmed |

The project is the nearest directory above the current directory that holds `.git`, or the current directory. Project files are read from both. `CLAUDE_CONFIG_DIR` is not read yet.

## What each entry shows

MCP servers: name, transport (`stdio`, `http` or `sse`), the command and masked args for `stdio`, the URL host and port for `http` and `sse`, env key names, header key names, the config file and the scope.

Skills, agents, commands and plugins: name, path and the sha256 of the definition file.

Masking uses the same placeholders as VAN-592 (masking recorded metadata):

- `{secret}`: a value with a known key prefix, a JWT, the value after a flag such as `--token` or `--api-key`, a `NAME=value` arg with a secret-like name, or the token after `Bearer`.
- `{email}`: an email address.
- `{id}`: a long random ID (24 or more hex characters, or a long run of letters and digits that looks random).

UUIDs, short IDs, model names, package names and ordinary paths stay readable. URLs in args lose their userinfo, query and fragment, and each path segment is checked. MCP server names are checked the same way.

## Snapshot and changes

The snapshot is `$VANTIO_HOME/inventory/snapshot.json` (default `~/.vantio`), written with mode 0600. It holds, per project, each entry's masked fields and a sha256. For an MCP server the sha256 covers the transport, command, masked args, URL host and path, and the env and header key names. It does not cover env or header values, so a rotated token is not reported as a change.

The next run reports entries that were added, removed or changed. A change to the command, args, URL host, transport or definition file is flagged. `--no-save` skips writing the snapshot.

An unreadable snapshot is an error. Remove the file to start over, or run with `--no-save`.

## Safety limits

- Symlinks that resolve outside the home directory or the project are not followed.
- Files over 8 MiB, FIFOs and other non-regular files are skipped.
- A malformed file is skipped with a warning on stderr. The rest of the inventory is still reported.

## JSON shape

`--json` prints one object. Keys are snake_case. The shape is versioned by `schema_version` and may change before 1.0.

```json
{
  "schema_version": 1,
  "generated_at": "2026-12-08T00:00:00.000Z",
  "platform": "linux",
  "project_root": "/work/app",
  "entries": [
    {
      "kind": "mcp_server",
      "tool": "claude_code",
      "name": "github",
      "scope": "user",
      "source": "~/.claude.json",
      "transport": "stdio",
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-github", "--token", "{secret}"],
      "url_host": null,
      "env_keys": ["GITHUB_TOKEN"],
      "header_keys": [],
      "sha256": "…",
      "key": "…"
    }
  ],
  "changes": { "previous_snapshot": true, "added": [], "removed": [], "changed": [] },
  "warnings": [{ "path": "/work/app/.cursor/mcp.json", "reason": "malformed" }],
  "summary": { "mcp_servers": 1, "skills": 0, "agents": 0, "commands": 0, "plugins": 0, "files_read": 1, "files_skipped": 1, "added": 0, "removed": 0, "changed": 0, "flagged": 0 },
  "snapshot": { "saved": true, "path": "~/.vantio/inventory/snapshot.json" },
  "exit_code": 0
}
```

`kind` is one of `mcp_server`, `skill`, `agent`, `command`, `plugin`. Entries from `~/.claude.json` project sections carry `project`. Skill, agent, command and plugin entries carry `path`. A changed entry carries `changed_fields` and `flagged`. Warning reasons: `malformed`, `too_large`, `not_a_regular_file`, `not_a_directory`, `symlink_outside_allowed_roots`, `outside_allowed_roots`, `broken_symlink`, `unreadable`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Inventory printed. A change is not an error by default. |
| 1 | Error: a bad option, an unreadable snapshot, or the snapshot could not be written. |
| 3 | `--fail-on-change` was given and something was added, removed or changed since the snapshot. |

## Not covered yet

- Hooks in Claude Code settings files, plugin-provided MCP servers, Codex and Gemini CLI extensions or skills, JetBrains and other editors.
- `CLAUDE_CONFIG_DIR`, VS Code Insiders and non-default VS Code profiles.
- Other machines. It reads this machine only.
