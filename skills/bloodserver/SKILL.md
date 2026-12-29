---
name: bloodserver
description: Operate, configure, and contribute to bloodserver — the self-hosted pure-Blood fleet control plane for distributed compute offload, SSH app deployment, safe storage cleaning, health healing, and the macOS live cockpit.
---

# `bloodserver` Agent Skill

Use this skill whenever an agent needs to inspect fleet capacity, offload builds/tests, preview storage cleanups, plan SSH deployments, boot the loopback cockpit, or modify the `bloodserver` codebase.

## When to Use

- **Distributed compute offload (`balance` / `exec` / `gpu`):** Route `blood check`, `blood test`, `blood build`, `bun`, browser, media, or Metal GPU jobs across Linux SSH workers, Apple Silicon Macs, and local control nodes.
- **Coolify-lite SSH deploy (`deploy` / `apps` / `rollback` / `logs`):** Deploy static sites or stateful Blood apps with atomic symlink swaps, Caddy HTTPS, systemd units, WAL SQLite backups, and automatic rollback.
- **Mole-style storage cleaner (`clean` / `care`):** Scan build caches, stale worktrees, and temp directories across machines while enforcing disk quotas and immutable backup guards.
- **Fleet monitoring & self-healing (`status` / `pulse` / `heal` / `alerts`):** Inspect live load, battery/thermal guards, repo health, uptime monitors, and deterministic self-heal previews.
- **Live cockpit & macOS menu bar (`serve` / `macos install`):** Run the pure-Blood loopback HTTP cockpit (`http://127.0.0.1:7750`, `/menubar`, `/healthz`, `/readyz`) or package `BloodServer.app`.

## First-Step Read-Only Diagnostics

Always start with read-only, zero-SSH inspection before proposing or executing any fleet mutation:

```sh
# 1. Build the single native binary (Blood 0.0.23)
mkdir -p build && blood build packages/cli -o build/bloodserver

# 2. Verify all subsystems & active config (single valid JSON object on stdout)
./build/bloodserver doctor --json --config examples/quickstart/fleet.example.json

# 3. Inspect a complete offline synthetic fleet snapshot (zero SSH, zero disk writes)
./build/bloodserver demo --json

# 4. Inspect live local/fleet metrics or explain routing without running remote commands
./build/bloodserver status --json
./build/bloodserver balance --explain --json blood test
```

Key `doctor --json` fields: `version`, `nodes`, `config_source`, `backups_guarded` (must be `true`), `slug`, `join`, `heal`, `ui`, `sh_clean`, `http`, `mcp`, `vault`.

- **Schemas & Integrations:** Validate against [`schemas/doctor.schema.json`](../../schemas/doctor.schema.json) and [`schemas/fleet.schema.json`](../../schemas/fleet.schema.json). See [`docs/INTEGRATIONS.md`](../../docs/INTEGRATIONS.md) for Claude Code, Codex, Cursor, and CI snippets.
- **Shell Completions & `NO_COLOR=1`:** Run `bloodserver completions <bash|zsh|fish>`; CLI honors `NO_COLOR=1`.

## `fleet.example.json` Schema

Fleet topology lives in `BLOODSERVER_CONFIG` (default `~/.config/bloodserver/fleet.json`). Never commit live hosts, private IPs, or SSH keys. Use RFC 5737 documentation IPs (`203.0.113.0/24`, `198.51.100.0/24`) in examples and tests.

```json
{
  "version": 1,
  "nodes": [
    {
      "id": "local-control",
      "role": "control",
      "transport": "local",
      "local": true,
      "arch": "x86_64-linux",
      "cores": 8,
      "max_cores": 8,
      "max_jobs": 3,
      "capabilities": ["linux-x86_64", "local-only"]
    },
    {
      "id": "worker-linux-1",
      "role": "worker",
      "transport": "ssh",
      "host": "worker@203.0.113.10",
      "ssh_key": "~/.ssh/bloodserver-worker-ed25519",
      "arch": "x86_64-linux",
      "work_root": "/srv/ci/blood",
      "cores": 8,
      "max_cores": 8,
      "max_jobs": 6,
      "weight": 100,
      "capabilities": ["linux-x86_64", "clang", "zstd"]
    },
    {
      "id": "worker-mac-1",
      "role": "worker",
      "transport": "blood-bridge-v1",
      "arch": "arm64-darwin",
      "cores": 12,
      "active_max_cores": 6,
      "turbo_max_cores": 12,
      "idle_turbo_sec": 300,
      "active_bg_qos": true,
      "max_jobs": 3,
      "weight": 100,
      "capabilities": ["darwin-arm64", "metal-rt", "gpu-metal"]
    }
  ]
}
```

## Non-Negotiable Safety Rules

1. **NEVER run destructive clean, care, heal, deploy, or node drain without `--dry-run` preview first:**
   - Preview first: `bloodserver clean --node all --dry-run`, `bloodserver care --dry-run`, `bloodserver heal --dry-run`, `bloodserver deploy --app <slug> --dry-run`.
   - Applying `clean` or `care` requires explicit `--apply --preview <HASH>` matching the exact dry-run preview hash.
   - `bloodserver mcp` keeps `node_drain` preview-only unless launched with `--allow-drain` and matching `node` + `confirm` IDs.
2. **Protected paths are immutable:** Never delete or weaken guards protecting `/srv/backups`, `/.ssh`, `/.config/bloodserver`, `/.git`, `*.db*`, `*.sqlite*`, `*.key`, `*.pem`, or `*.env`.
3. **Zero hardcoded IPs, paths, or secrets:** Always configure paths via `BLOODSERVER_CONFIG`, `BLOODSERVER_STATE_DIR`, `BLOODSERVER_REPOS_ROOT`, and XDG `$HOME` defaults. Pass `BLOODSERVER_VAULT_PASSPHRASE` and `BLOODSERVER_AUTH_TOKEN` via environment only.
4. **Unknown stays unknown:** Unreachable probes or missing sensors report `-1` or `"unknown"` — never fabricate `0` or `"healthy"`.
5. **Layer 2 boundary:** `packages/core` stays `caps: []`; `bloodserver` depends only on `std`, `clot.lib`, `bloodkit`, `bloodui`, and `bloodflows` — never import `spine` or commercial apps.

## Stdio MCP Server

Launch `bloodserver mcp` over stdin/stdout to expose typed tools (`fleet_status`, `app_deploy_plan`, `app_logs`, `clean_preview`, `heal_preview`, `uptime_summary`, `node_drain`, and cache stats) with clean JSON responses and strict exit codes (`0` ok, `1` domain failure, `2` usage error).

## Contributor Verification

```sh
blood check && blood test
blood build packages/cli -o /tmp/bloodserver && /tmp/bloodserver doctor --json && /tmp/bloodserver demo --json
```
