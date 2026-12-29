## Summary

<!-- Briefly describe what this PR changes and why. -->

## Type of Change

- [ ] Bug fix (`fix:`)
- [ ] Feature (`feat:`)
- [ ] Performance improvement (`perf:`)
- [ ] Documentation / DevEx (`docs:`)
- [ ] Refactor / Tests (`refactor:` / `test:`)

## Verification

- [ ] `blood check` passes with zero errors
- [ ] `blood test` passes with zero skipped or weakened tests
- [ ] `blood build packages/cli -o /tmp/bloodserver && /tmp/bloodserver doctor --json && /tmp/bloodserver demo --json` succeeds
- [ ] `clot check . --strict && clot secrets .` passes (if `clot` is installed)

## Layer & Safety Invariants

- [ ] `packages/core` remains `caps: []` (zero I/O)
- [ ] Protected-path guards (`/srv/backups`, `.ssh`, `.config/bloodserver`, `.git`, `*.db*`, `*.key`, `*.pem`, `*.env`) are intact
- [ ] Destructive/mutating commands (`clean`, `care`, `heal`, `deploy`, `node_drain`) default to `--dry-run` / preview
- [ ] Zero hardcoded personal paths, private IPs, SSH keys, or secrets (RFC 5737 IPs only in tests/examples)
- [ ] Layer 2 boundary respected (no imports from `spine` or commercial apps)
