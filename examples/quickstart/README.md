# `bloodserver` Quickstart Example

This directory contains a 100% sanitized example fleet configuration (`fleet.example.json`) using RFC 5737 documentation addresses (`203.0.113.10`) so you can test `bloodserver` safely in under 60 seconds.

## 1. Offline Trial (Zero SSH, Zero Writes)

From the repository root:

```sh
mkdir -p build && blood build packages/cli -o build/bloodserver

# Verify subsystems against the example fleet
./build/bloodserver doctor --json --config examples/quickstart/fleet.example.json

# Render an offline synthetic fleet snapshot
./build/bloodserver demo
./build/bloodserver demo --json
```

## 2. Single-Node Local Start

Copy `fleet.example.json` to `~/.config/bloodserver/fleet.json` (or keep it isolated via `BLOODSERVER_CONFIG`) and start with only `local-control`:

```sh
STATE_DIR="$(mktemp -d)"
BLOODSERVER_CONFIG="$PWD/examples/quickstart/fleet.example.json" \
BLOODSERVER_STATE_DIR="$STATE_DIR" \
  ./build/bloodserver status --json

# Preview local cache cleanup (strictly read-only)
BLOODSERVER_CONFIG="$PWD/examples/quickstart/fleet.example.json" \
BLOODSERVER_STATE_DIR="$STATE_DIR" \
  ./build/bloodserver clean --node local-control --dry-run
```

## 3. Expand to Multi-Node (SSH Linux Worker + Apple Silicon Mac)

1. Replace `worker@203.0.113.10` and `~/.ssh/bloodserver-worker-ed25519` with your own Linux worker host and SSH key (ensure the host key is already in `~/.ssh/known_hosts`; `bloodserver` enforces `StrictHostKeyChecking=yes`).
2. To enroll a new worker with a signed single-use token:
   ```sh
   BLOODSERVER_VAULT_PASSPHRASE="$(openssl rand -hex 24)" \
     ./build/bloodserver join token --ttl 5m --ephemeral
   ```
3. Boot the loopback cockpit:
   ```sh
   BLOODSERVER_CONFIG="$PWD/examples/quickstart/fleet.example.json" \
   BLOODSERVER_STATE_DIR="$STATE_DIR" \
     ./build/bloodserver serve --host 127.0.0.1 --port 7750
   ```
   Open `http://127.0.0.1:7750` in your browser.
