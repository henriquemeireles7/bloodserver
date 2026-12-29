# Release operations

## First deploy

Run the CLI as the operator who owns the fleet config and the control database. Keep one controller and one private control database per fleet. Other controllers cannot see this controller's per-app locks. Create the database's parent directory and restrict it to the operator. Provision the Linux target with the service account, a writable data directory, systemd, curl, rsync, SQLite and an existing Caddy HTTP server. The SSH identity must have deployment permissions and the host key must already be known. Keep Caddy admin on loopback. Reserve the app port and the next port for its two slots.

Example operator-owned manifest in /etc/bloodserver/shop.json

```json
{
  "app": "shop",
  "domain": "shop.example.org",
  "port": 8100,
  "binary": "/opt/build/shop",
  "node": "cloud-vps",
  "db_path": "/var/lib/shop/app.db",
  "migrate_check": true
}
```

Omit `db_path` on first install if the file does not exist. Use `migrate_check` only for apps supporting `migrate --check`. The app must honor APP_PORT, answer /healthz and /readyz on loopback, and support doctor checks. The binary and its doctor and migration commands are trusted code. Keep the two releases compatible with the same database throughout the handover.

```sh
bloodserver deploy --manifest /etc/bloodserver/shop.json
bloodserver deploy --manifest /etc/bloodserver/shop.json --apply
bloodserver apps list
bloodserver apps info shop
bloodserver ps shop
bloodserver restart shop --apply
bloodserver rollback shop --apply
bloodserver rollback shop RELEASE_ID --apply
```

Without `--apply`, manifest deploys print a plan. The CLI stages and verifies the binary, runs preflight, checks a WAL snapshot when configured, starts the inactive slot, checks health, switches Caddy, publishes the state and drains the old slot. Inspect the receipt's `ok`, `audit_warning`, `rolled_back` and per-step timings. Use `deploy --manifest /etc/bloodserver/shop.json --rollback --apply` if the controller ledger is unavailable after recovering the controller. Rollback changes the binary, never the live database. Failed releases and old slot data remain on disk. Investigate interrupted attempts before clearing a stale app lock.

`apps create shop --node cloud-vps` reserves a pending registration. `apps destroy shop --apply --confirm shop` removes only an empty pending registration. Neither command provisions a server.

## Configuration and snapshots

Store a high-entropy key in a private, regular 0600 file, outside the app repo. Keep an independent recovery copy. Supply values through stdin. The config commands return labels only. The optional key file on deploy explicitly publishes the entire config to the service's environment file. Provision the parent directory first. Values must be single-line UTF-8 without apostrophes. Reserve APP_HOST, APP_PORT and APP_SLOT for the runtime.

```sh
bloodserver config set shop MODE --stdin --vault-key-file /secure/shop.key < /secure/mode
bloodserver config list shop --vault-key-file /secure/shop.key
bloodserver deploy --manifest /etc/bloodserver/shop.json --vault-key-file /secure/shop.key --apply
bloodserver snapshot --app shop --db /var/lib/shop/app.db --out /var/backups/bloodserver/shop --apply
bloodserver offsite --app shop --file /absolute/snapshot.sqlite --remote store --bucket snapshots --vault-key-file /secure/backup.key --apply
bloodserver offsite unpack --app shop --file /absolute/snapshot.sqlite.bkv --out /recovery/shop.db --vault-key-file /secure/backup.key --apply
```

The off-site command requires an existing rclone remote. It verifies SQLite integrity and the SHA-256 sidecar, encrypts snapshots up to 64 MiB with app-bound authentication, and requests an immutable upload. Configure retention with the bucket's lifecycle policy. The local snapshot stays in place. Retrieve an encrypted object before unpacking it to a new path. Schedule uploads separately from deploys.

The Apps tab exports six service definitions. Check executable paths, accounts, data directories, permissions and memory limits before installing. The SQLite service and timer export together. A successful scheduled snapshot reports to the loopback cockpit. Other jobs can report by POST to `/api/heartbeat/nightly?interval=86400&grace=300` (seconds). Check `GET /api/heartbeats` for overdue jobs.

Backups in the Apps tab are tied to recorded releases. Only local systemd apps with loopback probes support interactive restore. The cockpit verifies the selected backup and presents the digest for confirmation. It checks the digest again, preserves the existing database and WAL files in a private recovery directory, starts the restored service and checks health. A failed health check triggers an attempt to reinstate the original files. Keep the recovery directory until data and service health are confirmed.

## Trusted Git delivery

Use one of these entry points for an app. Both require the Blood toolchain, trusted source, an operator-owned manifest outside the checkout, and a release entry matching the project. Enforce protected branches. The host's configured Blood wrapper selects the build worker.

* For a local bare repo, inspect the generated hook with `bloodserver deploy init-git shop --repo /srv/git/shop.git --entry shop.main --manifest /etc/bloodserver/shop.json`. Add `--apply` to install it. Existing hooks stay intact. The hook uses flock and builds only main.
* For a webhook, provision a separate per-app signing key at `<control-db>.shop.hook-key` with private 0600 permissions. Forward only POST /api/webhooks/git/shop through an authenticated TLS endpoint. Preserve the exact request body. Keep all other cockpit routes private. GitHub's X-Hub-Signature-256 and Gitea's X-Gitea-Signature use HMAC-SHA256. Other providers need an adapter that verifies the provider event and signs an equivalent payload. Each accepted body queues once. HTTP 202 means queued.

Run the worker periodically from a trusted operator scheduler. Each tick checks expired previews and processes at most one job. Monitor exit codes and audit results. Failed jobs need inspection. An idle worker never deploys.

```sh
bloodserver git-worker --repo /srv/git/shop.git --entry shop.main --manifest /etc/bloodserver/shop.json --fetch-origin --preview-port 31000 --ttl-hours 24 --apply
```

Without `--fetch-origin`, synchronize the bare repository separately before delivery. Only the exact trusted main tip can reach production. Previews require explicitly protected `preview-N` branches pointing to the signed PR head. Never allow arbitrary fork code to update these branches. Reserve two consecutive ports per PR starting at the configured port plus twice (N minus one). Provision wildcard DNS and TLS for pr-N.preview.shop.example.org. Preview units use systemd DynamicUser, private state directories and APP_DB_PATH. They inherit no production vault or database path. Apps must honor the configured data path. PR close, explicit retirement and expiry stop the slots and remove the preview Caddy route on a worker tick. Existing data remains for recovery. No worker means no automated cleanup.
