<!-- standalone-oss-split: henriquemeireles7/bloodserver (Apache-2.0) from getzenyOS -->
<div align="center">

<img src="assets/bloodserver-logo.svg" alt="bloodserver" width="320">

<p><strong>Self-hosted pure-Blood fleet control plane: distributed compute offload, Coolify-lite SSH deploy, safe storage cleaner, and native macOS live cockpit in one binary.</strong></p>

<p>
  <a href="LICENSE"><img alt="License: Apache-2.0" src="https://img.shields.io/badge/license-Apache--2.0-18191b"></a>
  <a href="https://blood-lang.org"><img alt="Blood 0.0.23" src="https://img.shields.io/badge/blood-0.0.23-dc1f3a"></a>
  <img alt="Layer 2 Infra" src="https://img.shields.io/badge/layer-2%20infra-18191b">
  <img alt="Zero Telemetry" src="https://img.shields.io/badge/telemetry-zero-18191b">
</p>

<p>
  <a href="#quickstart">Quickstart</a> ·
  <a href="#examples">Examples</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="docs/INTEGRATIONS.md">Integrations</a> ·
  <a href="#agent-skill">Agent Skill</a> ·
  <a href="#contributing">Contributing</a>
</p>

<img src="assets/demo-animated.svg" alt="bloodserver animated demo: fleet control plane routing jobs across nodes and safe dry-run storage cleaner" width="820">

</div>

> [!NOTE]
> **Status & Trust:** Pre-1.0 (`v0.1.0`, `Apache-2.0`) with zero telemetry and zero hidden background daemons. Every destructive cleaner, self-healer, and SSH deploy defaults strictly to `--dry-run` preview with immutable protected-path guards (`/srv/backups`, `.ssh`, `.git`, SQLite WAL files).

## Quickstart

Build the single native binary (Blood `0.0.23`) and run read-only diagnostics, an offline synthetic demo, and the loopback cockpit in a disposable directory — zero SSH calls, zero writes to your real config:

```sh
# 1. Build from source (requires Blood 0.0.23)
mkdir -p build && blood build packages/cli -o build/bloodserver

# 2. Verify all 6 subsystems against the sanitized quickstart fleet (pure JSON)
./build/bloodserver doctor --json --config examples/quickstart/fleet.example.json

# 3. Render an offline synthetic fleet snapshot (zero SSH, zero disk writes)
./build/bloodserver demo
./build/bloodserver demo --json

# 4. Boot the loopback Fleet Cockpit with an isolated temp state directory
BLOODSERVER_CONFIG="$PWD/examples/quickstart/fleet.example.json" \
BLOODSERVER_STATE_DIR="$(mktemp -d)" \
  ./build/bloodserver serve --host 127.0.0.1 --port 7750
# Open http://127.0.0.1:7750 (menubar: /menubar, probes: /healthz, /readyz)
```

### AI Agent Paste Prompt (Read-Only First)

```text
Read skills/bloodserver/SKILL.md first. Build ./build/bloodserver, run `./build/bloodserver doctor --json --config examples/quickstart/fleet.example.json` and `./build/bloodserver demo --json`, summarize node health and subsystem readiness, and stop before running any `--apply` clean, heal, or SSH deploy until I confirm.
```

### Sample Offline Output (`doctor --json` & `demo --json`)

`doctor --json` validates all pure guards, backends, and active fleet config in milliseconds:

```json
{
  "version": "0.1.0",
  "nodes": 3,
  "config_source": "examples/quickstart/fleet.example.json",
  "backups_guarded": true,
  "slug": true,
  "join": true,
  "heal": true,
  "ui": "Healthy",
  "sh_clean": true,
  "http": "OK",
  "mcp": "bloodserver@bloodkit.mcp",
  "vault": "bloodkit.vault"
}
```

`demo --json` returns a complete synthetic `CockpitSnapshot` (zero SSH, zero disk writes) matching the live UI and MCP contract:

```json
{
  "selected_node": "all",
  "theme_mode": "dark",
  "active_tab": "status",
  "health_score": 96,
  "health_label": "Excellent",
  "nodes": ["... 3 synthetic nodes (control, linux-ssh, mac-arm64) ..."],
  "quota": { "used_mb": 94617, "limit_mb": 153600, "free_mb": 58983, "used_pct": 61, "level": "healthy", "summary": "92.4 / 150.0 GB (61%)" },
  "apps": ["... 4 deployed apps with /healthz + /readyz + WAL backup status ..."],
  "clean_candidates": ["... 6 dry-run reclaimable cache targets ..."],
  "repos": ["... 14 fleet repo health entries ..."]
}
```

## Architecture

`bloodserver` replaces separate cloud runners, ad-hoc deploy scripts, manual disk cleanup cron jobs, and heavy Electron server monitors with one compiled native binary built on Layer 0–2 Blood primitives:

```mermaid
flowchart LR
    OP["Human / Agent / MCP"] --> CLI["bloodserver CLI & Loopback Cockpit (packages/cli + ui)"]
    CLI --> CORE["bloodserver.core (caps: [], pure guards & quota math)"]
    CLI --> BAL["balancer (Linux SSH + Apple Silicon bridge + Metal GPU)"]
    CLI --> DEP["deploy (atomic symlink swap, Caddy HTTPS, WAL backups)"]
    CLI --> CLN["cleaner (dry-run preview hash + /srv/backups denylist)"]
    CLI --> HL["healer & join (14-repo monitor, signed single-use tokens)"]
    BAL --> LINUX["Linux SSH Workers (x86_64 / arm64)"]
    BAL --> MAC["macOS Apple Silicon Workers (active/turbo core & battery caps)"]
    DEP --> VPS["Production VPS (systemd + Caddy + SQLite WAL)"]
```

### Packages

| Package | Path | Capabilities / Role |
|---|---|---|
| `bloodserver.core` | `packages/core` | **`caps: []`** — fleet node schema, load/quota math, safe path/command guards, health scoring |
| `bloodserver.balancer` | `packages/balancer` | Active-active compute router across Linux SSH workers, Apple Silicon Macs, Metal GPU shards, and local control nodes |
| `bloodserver.deploy` | `packages/deploy` | Coolify-lite SSH deployer: atomic symlink releases, Caddy HTTPS, systemd units, WAL SQLite backups, and auto-rollback |
| `bloodserver.cleaner` | `packages/cleaner` | Multi-machine cache/worktree/temp scanner & safe cleaner with dry-run preview hashes and `/srv/backups` protection |
| `bloodserver.join` | `packages/join` | Signed single-use enrollment tokens, revocation, and LaunchAgent / systemd worker script generators |
| `bloodserver.healer` | `packages/healer` | Fleet repository health monitor, uptime alerts, and deterministic `$0` self-healer |
| `bloodserver.ui` | `packages/ui` | Pure-Blood HTTP Fleet Cockpit & native macOS menu-bar helper (`BloodServer.app`, built on `bloodui`) |
| `bloodserver.cli` | `packages/cli` | Unified `bloodserver` binary, loopback cockpit server, and 9-tool stdio MCP server |

## Examples

### 1-Node to Multi-Node Config (`examples/quickstart/fleet.example.json`)

Start with `local-control` alone, then add Linux SSH workers and Apple Silicon Macs via `BLOODSERVER_CONFIG` (default `~/.config/bloodserver/fleet.json`):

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
      "capabilities": ["darwin-arm64", "metal-rt", "gpu-metal"]
    }
  ]
}
```

- **Full walkthrough:** See [examples/README.md](examples/README.md) and [examples/quickstart/README.md](examples/quickstart/README.md).
- **Signed worker enrollment:** Set `BLOODSERVER_VAULT_PASSPHRASE` from your secret manager, mint a short-lived token (`bloodserver join token --ttl 5m --ephemeral`), redeem it on the worker (`BLOODSERVER_JOIN_TOKEN=... bloodserver join enroll --id worker-1`), and revoke anytime with `bloodserver node revoke worker-1`.
- **Authenticated cockpit access:** Binds to `127.0.0.1` by default. For private HTTPS tunnels, pass `serve --auth` with a 32+ char `BLOODSERVER_AUTH_TOKEN` (or `serve --tailscale` with `BLOODSERVER_TAILSCALE_HOST`).
- **Safe maintenance:** Always run `bloodserver clean --node all --dry-run` or `bloodserver care --dry-run` first; `--apply` requires the exact preview hash from the dry run.

## Agent Skill

`bloodserver` ships a dedicated AI agent skill at **[`skills/bloodserver/SKILL.md`](skills/bloodserver/SKILL.md)** alongside the contributor contract in **[`AGENTS.md`](AGENTS.md)** (auto-loaded by Claude Code via [`CLAUDE.md`](CLAUDE.md)).

- **Machine-readable JSON & Schemas:** `doctor --json`, `demo --json`, `status --json`, `pulse --json`, `balance --explain --json`, `node list --json`, and `gpu status --json` emit a single valid JSON document on stdout (diagnostics go to stderr). Checked-in JSON Schemas live in [`schemas/doctor.schema.json`](schemas/doctor.schema.json) and [`schemas/fleet.schema.json`](schemas/fleet.schema.json).
- **Shell Completions & `NO_COLOR=1`:** Generate completions with `bloodserver completions <bash|zsh|fish>`. Honors [`NO_COLOR`](https://no-color.org/) for plain CI/agent logs. See [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) for Claude Code, Codex, Cursor, GitHub Actions, and sibling Blood repo wiring.
- **Exit codes:** `0` success, `1` domain/runtime failure, `2` usage/argument error.
- **Stdio MCP Server (`bloodserver mcp`):** Exposes `fleet_status`, `app_deploy_plan`, `app_logs`, `clean_preview`, `heal_preview`, `uptime_summary`, `node_drain`, and cache stats. `node_drain` stays preview-only unless launched with `--allow-drain` and matching `node` + `confirm` IDs.

## Platform & Prerequisites

| Platform | Status | Requirements |
|---|---|---|
| Linux x86-64 | Supported (control + SSH worker) | Blood `0.0.23`, Clang 16+, OpenSSH client (`known_hosts` pinned) |
| macOS Apple Silicon (`arm64`) | Supported (worker + `BloodServer.app`) | Blood `0.0.23`, macOS 15+, Xcode Command Line Tools |
| Linux ARM64 (`aarch64`) | Supported (source build) | Blood `0.0.23`, Clang 16+ |
| Windows | Supported via WSL2 | WSL2 Linux with Blood `0.0.23` |

## Troubleshooting & FAQ

- **SSH worker fails host verification?** `bloodserver` enforces `StrictHostKeyChecking=yes` — add your worker host key to `~/.ssh/known_hosts` (`ssh-keyscan`) before running live probes.
- **`clean --apply` refused with preview hash mismatch?** Re-run `bloodserver clean --node <id> --dry-run` and pass the exact printed `--preview <HASH>` so disk changes match what you inspected.
- **Unknown CPU/battery metrics show `-1` or `"unknown"`?** By design. Unreachable sensors never fabricate `0` or `"healthy"`.
- **Where are config and state stored?** Override via `BLOODSERVER_CONFIG` (default `~/.config/bloodserver/fleet.json`) and `BLOODSERVER_STATE_DIR` (default `~/.local/state/bloodserver`).

## Repository Map

| Path | Purpose |
|---|---|
| [`packages/`](packages/) | 8 Blood workspace crates (`core`, `balancer`, `deploy`, `cleaner`, `join`, `healer`, `ui`, `cli`) |
| [`examples/`](examples/README.md) | Sanitized quickstart guide and [`fleet.example.json`](examples/quickstart/fleet.example.json) |
| [`docs/INTEGRATIONS.md`](docs/INTEGRATIONS.md) | Copy-paste setup for Claude Code, Codex, Cursor, GitHub Actions, shell completions, and sibling repos |
| [`schemas/`](schemas/fleet.schema.json) | Checked-in JSON Schemas ([`fleet.schema.json`](schemas/fleet.schema.json), [`doctor.schema.json`](schemas/doctor.schema.json)) |
| [`skills/bloodserver/SKILL.md`](skills/bloodserver/SKILL.md) | Portable AI agent skill for operating and extending `bloodserver` |
| [`ops/linux/`](ops/linux/README.md) | Optional Linux compute-routing scripts, CPU guards, and wrapper tests |
| [`RELEASES.md`](RELEASES.md) | App deployment, WAL backup, and rollback runbook |
| [`OBSERVABILITY.md`](OBSERVABILITY.md) | Metrics history, uptime alerts, and managed app journals |
| [`workspace.blood`](workspace.blood) | Blood `0.0.23` workspace manifest and capability grants |

## Blood Ecosystem (`Apache-2.0`)

| Layer | Repository | Role |
|---|---|---|
| Layer 0 | [`clot`](https://github.com/henriquemeireles7/clot) | Sub-100 ms local gate, AI anti-cheat linter, secret scanner, issue board, and merge queue |
| Layer 1 | [`bloodkit`](https://github.com/henriquemeireles7/bloodkit) | Core runtime primitives: HTTP, SQLite WAL, MCP, Vault, Resilience, OTel, Proc, Browser, Visual |
| Layer 2 | [`bloodbot`](https://github.com/henriquemeireles7/bloodbot) | Subscription-native internal agent cockpit and Kanban board for autonomous fleets |
| Layer 2 | [`freewill`](https://github.com/henriquemeireles7/freewill) | Headless decision ledger, ranking, CRM, Four-Stops money locks, and telemetry |
| Layer 2 | [`openvein`](https://github.com/henriquemeireles7/openvein) | Pure-Blood LLM router and minimalist Pi agent loop for commercial apps and local models |
| Layer 2 | [`hollyblood`](https://github.com/henriquemeireles7/hollyblood) | 100% headless video editing, BYO-key AI media generation, and 3D motion graphics |
| Layer 2 | [`bloodui`](https://github.com/henriquemeireles7/bloodui) | Headless & styled UI primitives, WCAG 2.2 AA themes, and static Website/Blog/Docs kit |
| Layer 2 | [`bloodflows`](https://github.com/henriquemeireles7/bloodflows) | Headless transactional workflow engine, 30 reusable business blueprints, and adapters |
| Layer 2 | **[`bloodserver`](https://github.com/henriquemeireles7/bloodserver)** | **Self-hosted fleet control plane: compute balancer, SSH deployer, cleaner, and macOS cockpit (this repo)** |
| Layer 3 | [`spine`](https://github.com/henriquemeireles7/spine) | Opinionated single-binary full-stack Blood framework composing Layers 0–2 |

## Contributing

Contributions from outside forks are welcome! Start with [CONTRIBUTING.md](CONTRIBUTING.md), [AGENTS.md](AGENTS.md), and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). Report vulnerabilities via [SECURITY.md](SECURITY.md) and review release notes in [CHANGELOG.md](CHANGELOG.md).

Licensed under the **Apache License 2.0** — see [LICENSE](LICENSE).
