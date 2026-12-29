# Metrics, alerts and journals

## Start the cockpit

`bloodserver serve` starts the web interface on loopback and launches its own sampler. Set `BLOODSERVER_CONFIG` and `BLOODSERVER_STATE_DIR` before launch to isolate a different fleet. Use the same `--control-db PATH` on all commands if the registry is outside the default location.

- The sampler refreshes local Linux CPU, memory and occupied slots each second. It refreshes the full probe set, including cached remote readings, every 15 seconds. Remote freshness also depends on the worker heartbeat.
- Each of up to 32 nodes gets a 900-sample ring. The cockpit marks large changes in CPU, disk growth and recent job duration after at least ten baseline samples. Slow and fast jobs on the same node share a baseline.
- `GET /api/stream` sends one event burst per connection. EventSource reconnects after a second with the latest cursor. A sampler older than ten seconds produces a status event.
- `GET /api/history?node=openbot-main&window=24h` reads completed buckets. Windows of 1h and 24h use one-minute summaries. A 7d window uses five-minute summaries, retained for 30 days. History starts after the first bucket closes.
- The state directory contains `metrics_live.json`, `timeseries.db` and rotating metric records in `otel/metrics.jsonl`. For a standalone check, use `bloodserver metrics-sample --ticks 2` with a separate state directory.

## Start uptime checks

Run one monitor process per registry. The examples below use the default paths.

```sh
bloodserver alerts run --registry --loop --interval 30
bloodserver alerts list --json
```

Each tick reads registered apps and node heartbeats. App probes check both `/healthz` and `/readyz`. Domain certificates require 14 days of validity. Revoked nodes are skipped. A heartbeat older than 120 seconds counts as a failure. You can also supply individual checks, for example `--target http:demo=http://127.0.0.1:8080`. Omit `--loop` for one pass, or use `--ticks 3` for a bounded run.

To send alerts, supply `BLOODSERVER_ALERTS_PASSPHRASE` from your secret manager to both the setup command and the monitor process. During setup, load an HTTPS webhook URL into a separate environment variable named `OPS_WEBHOOK`. The command stores the URL in `alerts.vault`. The monitor keeps check results and delivery history in `monitors.db`.

```sh
bloodserver alerts add --kind generic --label ops --url-env OPS_WEBHOOK
bloodserver alerts test --label ops
```

The test sends a real notification. Supported kinds are generic JSON, Slack, Discord, Telegram and ntfy, all lowercase on the command line. For Telegram include the chat ID in the stored URL query. After two failed ticks, the monitor sends one down alert. A subsequent success sends a recovery alert. The default 600-second cooldown suppresses repeat incidents. A failed delivery is recorded and does not retry automatically.

Status and Apps show 60 recent checks and the fraction of successful probes in the last day and 30 days. Missing samples appear grey. Use `GET /api/uptime` for JSON.

## Inspect a registered service

```sh
bloodserver logs demo -n 20
bloodserver logs demo -f --since 1h --level err
```

The CLI resolves the active service unit from the registry and fleet configuration. Remote access uses batch SSH with strict host-key checking. The operator needs journal access on the destination. Follow mode reads bounded snapshots every 450 ms. Very fast output exceeding the requested line count between snapshots can be missed. Redaction hides common credential patterns. Keep secrets out of application logs.

In Apps, select Logs to search, pause or copy the latest 200 lines. The drawer uses `GET /api/apps/demo/logs/stream`. For one snapshot use `GET /api/apps/demo/logs`. Status reads the scoped unit. Restart, reload and stop require confirmation and write an audit entry. The cockpit cannot run arbitrary commands.
