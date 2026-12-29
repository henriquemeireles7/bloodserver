# Changelog

All notable changes to `bloodserver` are documented in this file.

## [0.1.0] - 2026-12-29

### Added
- Pure-Blood 8-package workspace (`core`, `balancer`, `deploy`, `cleaner`, `join`, `healer`, `ui`, `cli`) on Blood `0.0.23` under `Apache-2.0`.
- Active-active fleet compute balancer across Linux SSH workers, Apple Silicon macOS bridge workers, and local control nodes with capability routing and GPU Metal shard/batch planning.
- Coolify-lite SSH deployer with atomic symlink releases, Caddy HTTPS, hardened systemd templates, WAL-safe SQLite backups, and auto-rollback.
- Mole-style cache/worktree/temp scanner and cleaner with dry-run previews, preview-hash confirmation, and `/srv/backups` protection.
- Loopback Fleet Cockpit HTTP UI (`packages/ui`) with SSE updates, menubar view, native macOS `BloodServer.app` generator, and stdio MCP server.
- Offline `bloodserver demo [--json]` command, `examples/quickstart/fleet.example.json`, and `AGENTS.md` contributor contract.

### Changed
- Standardized all default runtime paths on `$HOME` / XDG (`~/.config/bloodserver`, `~/.local/state/bloodserver`) and `BLOODSERVER_CONFIG` / `BLOODSERVER_STATE_DIR` / `BLOODSERVER_REPOS_ROOT` overrides with zero hardcoded host paths or personal IPs.
- Standardized repository license to `Apache-2.0`.
