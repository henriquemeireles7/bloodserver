# AGENTS.md — `bloodserver` Contributor Contract

> Claude Code users: [`CLAUDE.md`](CLAUDE.md) loads this file automatically (`@AGENTS.md`). For operational workflows, CLI schemas, and MCP tool usage, read [`skills/bloodserver/SKILL.md`](skills/bloodserver/SKILL.md).

- **Layer:** Layer 2 Open-Source Infra (`Apache-2.0`, Blood `0.0.23`). Depends only on Blood `std`, `clot.lib`, `bloodkit`, `bloodui`, and `bloodflows`. Never import `spine` or any commercial app.
- **Verify Before Finishing:**
  ```sh
  blood check && blood test
  blood build packages/cli -o /tmp/bloodserver && /tmp/bloodserver doctor --json && /tmp/bloodserver demo --json
  ```
- **Core Invariants:**
  - `packages/core` MUST remain `caps: []` (zero I/O, pure guards/math/parsers).
  - Never weaken protected-path guards (`/srv/backups`, `/.ssh`, `/.config/bloodserver`, `/.git`, `*.db*`, `*.sqlite*`, `*.key`, `*.pem`, `*.env`).
  - Mutating commands (`clean`, `care`, `heal`, `deploy`, `node_drain`) MUST default to preview / `--dry-run` and require explicit `--apply` (plus preview hash or confirm ID where enforced).
  - Unknown sensor/probe values stay `-1` or `"unknown"` — never fabricate `0` or `"healthy"`.
- **CLI / Machine Contract:**
  - `--json` subcommands emit pure single-document JSON on stdout; incidental logs go to stderr.
  - Exit codes: `0` success, `1` domain/runtime failure, `2` usage/argument error.
- **Zero Leaks / Privacy:**
  - Never hardcode personal home paths, private IPs, SSH keys, vault passphrases, or internal monorepo paths.
  - Default runtime paths use env overrides (`BLOODSERVER_CONFIG`, `BLOODSERVER_STATE_DIR`, `BLOODSERVER_REPOS_ROOT`) and XDG `~/.config/bloodserver` / `~/.local/state/bloodserver` expanded from `$HOME`.
  - Use RFC 5737 documentation IPs (`203.0.113.0/24`, `198.51.100.0/24`) and temp dirs in tests and examples.
