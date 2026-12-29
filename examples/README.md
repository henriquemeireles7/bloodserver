# `bloodserver` Examples

Runnable, 100% sanitized examples using RFC 5737 documentation addresses (`203.0.113.0/24`) and disposable state directories so you can test every subsystem safely without touching real machines.

| Example | Path | What It Demonstrates |
|---|---|---|
| **Quickstart (1-Node -> Multi-Node)** | [`quickstart/`](quickstart/README.md) | Offline `doctor --json` + `demo --json`, sanitized [`fleet.example.json`](quickstart/fleet.example.json), read-only `clean --dry-run`, worker token enrollment, and loopback Fleet Cockpit (`serve`) |

## Quick Run (Offline, Zero SSH)

From the repository root:

```sh
mkdir -p build && blood build packages/cli -o build/bloodserver
./build/bloodserver doctor --json --config examples/quickstart/fleet.example.json
./build/bloodserver demo --json
```

See [examples/quickstart/README.md](quickstart/README.md) for the full 1-node local to multi-node SSH + Apple Silicon walkthrough.
