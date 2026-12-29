# `bloodserver` Integrations Guide

Copy-paste setup snippets for AI coding agents, CI pipelines, shell completions, and sibling Blood ecosystem repos.

---

## Claude Code (`CLAUDE.md` / `SKILL.md`)

Add this block to your project's `CLAUDE.md` (or symlink `skills/bloodserver/SKILL.md` into `.claude/skills/bloodserver/SKILL.md`):

```markdown
## Fleet Control Plane (`bloodserver`)
- Load `skills/bloodserver/SKILL.md` before routing compute jobs, planning deploys, or running storage cleanups.
- Start read-only: `bloodserver doctor --json --config examples/quickstart/fleet.example.json` and `bloodserver demo --json`.
- Always run `--dry-run` first for `clean`, `care`, `heal`, and `deploy`; never weaken `/srv/backups`, `.ssh`, `.git`, or SQLite WAL protection guards.
- Validate fleet configs against `schemas/fleet.schema.json` and doctor output against `schemas/doctor.schema.json`.
```

---

## OpenAI Codex (`AGENTS.md`)

Add this section to your repository `AGENTS.md`:

```markdown
## `bloodserver` Contract
1. Run offline read-only inspection (`bloodserver doctor --json`, `bloodserver demo --json`, `bloodserver balance --explain --json blood test`) before touching live nodes.
2. Never pass `--apply` to `clean` or `care` without inspecting the dry-run preview hash first.
3. Keep `packages/core` at `caps: []` and use RFC 5737 documentation IPs (`203.0.113.0/24`) in examples and tests.
4. Verify with `blood check && blood test`.
```

---

## Cursor (`.cursor/rules/bloodserver.mdc`)

Save as `.cursor/rules/bloodserver.mdc`:

```markdown
---
description: Enforce bloodserver dry-run defaults, protected path guards, and zero-secret configs
globs: ["**/*.blood", "**/fleet*.json"]
---

- Default every destructive action (`clean`, `care`, `heal`, `deploy`, `node_drain`) to `--dry-run` / preview-only.
- Keep `backups_guarded: true` and never commit live hostnames, private IPs, SSH keys, or vault passphrases.
- Validate `fleet.json` against `schemas/fleet.schema.json`.
```

---

## GitHub Actions

Save as `.github/workflows/bloodserver-ci.yml`:

```yaml
name: bloodserver CI
on:
  push:
    branches: [main]
  pull_request:

jobs:
  verify:
    runs-on: ubuntu-latest
    env:
      NO_COLOR: "1"
    steps:
      - uses: actions/checkout@v4
      - name: Check & test all bloodserver packages
        run: |
          blood check
          blood test
      - name: Verify CLI offline doctor & synthetic demo contracts
        run: |
          mkdir -p build
          blood build packages/cli -o build/bloodserver
          ./build/bloodserver doctor --json --config examples/quickstart/fleet.example.json
          ./build/bloodserver demo --json
```

---

## Sibling Blood Repos (`clot`, `bloodbot`, `spine`)

### With `clot` (Layer 0 Gate)

Combine `clot` secret scanning and anti-cheat checks with `bloodserver` offload:

```sh
clot check . --strict
bloodserver balance --explain --json blood test
```

### With `bloodbot` (Autonomous Fleet & MCP)

Register `bloodserver mcp` as a stdio MCP server for fleet workers (read-only + preview-only by default):

```json
{
  "mcpServers": {
    "bloodserver": {
      "command": "bloodserver",
      "args": ["mcp"],
      "env": {
        "NO_COLOR": "1"
      }
    }
  }
}
```

### With `spine` (Layer 3 Full-Stack Framework)

Every stateful `spine` profile (`tool`, `desktop`, `saas`, `ai`, `media`) generates `bloodserver`-compatible deploy plans (`spine deploy --dry-run --json`):

```sh
spine deploy --dir /tmp/acme-app --target bloodserver --dry-run --json
bloodserver deploy --app acme-app --dry-run
```

---

## Shell Completions & `NO_COLOR=1`

Generate tab completions for your shell:

```sh
# Bash
bloodserver completions bash > ~/.local/share/bash-completion/completions/bloodserver

# Zsh
bloodserver completions zsh > ~/.zfunc/_bloodserver

# Fish
bloodserver completions fish > ~/.config/fish/completions/bloodserver.fish
```

- **`NO_COLOR=1`:** `bloodserver` honors [`NO_COLOR`](https://no-color.org/) and strips ANSI color escapes from CLI output.
- **JSON Schemas:** Validate configs and diagnostics with [`schemas/fleet.schema.json`](../schemas/fleet.schema.json) and [`schemas/doctor.schema.json`](../schemas/doctor.schema.json).
