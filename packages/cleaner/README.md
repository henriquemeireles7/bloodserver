# Fleet cleanup

Use **Clean** to scan the fleet or one node. The scan lists storage it can inspect, including remote build and Docker caches. Only stale workspace cache entries with a matching review can be removed by a fleet clean. The `reviewed_bytes` field gives that smaller total. An SSH worker needs `bloodserver` on its path for reviews and changes. A Mac with only a bridge heartbeat can report free space. It needs SSH for folder inspection.

```sh
bloodserver clean --node all --dry-run --json
bloodserver clean --node openbot-main --dry-run
bloodserver care --dry-run --json
```

To apply a review, keep the same node selector and age, replace `--dry-run` with `--apply --preview HASH`, and use the exact `preview` value from the review. Smart Care uses `clean.preview` in JSON. It also checks for repairable issues and verifies recent backup checksums and SQLite integrity. Its receipt records the stages. Backup files under `/srv/backups` are protected.

**Analyze** opens a cache root relative to the selected worker's home folder. Use the breadcrumbs to navigate, then stage individual entries and review the Collector Tray. Preview checks each worker again. The confirmation applies each worker separately. If a worker fails, previous changes remain in effect. Rescan before retrying.

A listing can return up to 128 children. A review covers up to 32 entries per worker. The scanner refuses links, live databases, active locks, Git worktrees and recently modified entries, including their descendants. It skips trees that exceed the inspection budget. A workspace sweep keeps at least six hours locally and 24 hours over SSH. A stale or changed review requires a new preview.

## Optional automatic cleanup

Automatic cleanup is off by default. Preview the local rule with `bloodserver clean --auto-prune --dry-run --json`. A missing or malformed rule stays off. The following example in `~/.config/bloodserver/auto-prune.json` keeps the rule disabled until you set `enabled` to true.

```json
{"enabled":false,"min_disk_pct":75,"ws_age_min":360}
```

Enabling the rule authorizes the background cockpit refresh loop in the default state directory to preview and remove eligible local workspace entries when usage reaches the threshold. It records the latest decision in `auto-prune-last.json`. Set `enabled` to false to stop future cleanups.

Disk history lives in `disk-history.tsv` in the state directory. Each node contributes at most one sample every 30 minutes. The Clean badge estimates the time to the quota threshold from the last seven days of samples. Missing measurements stay unknown.
