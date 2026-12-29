#!/bin/sh
# Isolated verification script for the MIT parameterized blood-route v7.1 router.
# Runs unit tests and verifies a freshly compiled single-file bundle in a temp HOME.
set -eu
SCRIPT_DIR=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
TMP_HOME=$(mktemp -d)
trap 'rm -rf "$TMP_HOME"' EXIT

HOME="$TMP_HOME" bun --no-env-file "$SCRIPT_DIR/blood-route.test.ts"

BUNDLE="$TMP_HOME/blood-route.min.js"
bun build "$SCRIPT_DIR/blood-route.ts" --target=bun --minify --outfile="$BUNDLE" >/dev/null
test -s "$BUNDLE"

# Verify the compiled bundle exports and executes cleanly with zero hardcoded host paths.
HOME="$TMP_HOME" bun --no-env-file -e '
import assert from "node:assert/strict";
const { buildCloudExecCmd, buildMacJobPayload, collapseScopePrefixes } = await import(process.argv[1]!);
const cmd = buildCloudExecCmd({
  remoteDir: "/srv/ci/blood-work/warm/demo-slot-0",
  wsRel: ".",
  bloodJobs: "4",
  finalArgs: ["test", "packages/cli"],
  env: { BLOOD_NO_VERDICT_CACHE: "1" },
});
assert.ok(cmd.includes("BLOOD_NO_VERDICT_CACHE='\''1'\''"));
const mac = buildMacJobPayload({
  id: "smoke",
  project: "demo",
  subDir: ".",
  args: ["test", "packages/cli"],
  tarGzBase64: "H4sI",
  timeoutMs: 180000,
  env: { BLOOD_NO_VERDICT_CACHE: "1" },
});
assert.deepEqual(mac.env, { BLOOD_NO_VERDICT_CACHE: "1" });
assert.deepEqual(collapseScopePrefixes(["packages/a/b", "packages/a", "registry/"]), ["packages/a", "registry"]);
console.log("PASS: compiled blood-route.min.js bundle smoke check");
' "$BUNDLE"
