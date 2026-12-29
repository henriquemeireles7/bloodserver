#!/bin/sh
# Exercise the staged router without touching live locks, credentials or workers.
set -eu
src=${1:?pass the staged router directory}
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
export HOME=$tmp
cp "$src/blood-route.ts" "$tmp/router.ts"
cd "$tmp"
cat > check.ts <<'TS'
import assert from "node:assert/strict";
import { mkdirSync, existsSync as present } from "node:fs";
import { spawnSync } from "node:child_process";
import { executeCloudWithRecovery } from "./router.ts";

function recover(dir: string, cmd: string, inline = false) {
  let resyncs = 0, calls = 0;
  const result = executeCloudWithRecovery({
    host: "fixture", remoteDir: dir, baseExecCmd: cmd, remoteCmd: cmd,
    initialSshArgs: [], freshSshArgs: [], syncSkipped: !inline,
    inlineTarBuf: inline ? Buffer.from("invalid") : null, syncMode: inline ? "inline" : "skip",
    execSsh: (_, script, input) => {
      calls++;
      return spawnSync("sh", ["-c", script], {encoding:"utf8", input:input ?? ""});
    },
    mkdirRemote: () => { mkdirSync(dir); return {status:0,stdout:"",stderr:"",signal:null}; },
    fullRsync: () => { resyncs++; return {ok:true,status:0,ms:1}; },
    onClearSlot: () => {},
  });
  return [result.run.status, calls, resyncs];
}
for (const inline of [false,true]) {
  const absent = "missing ' " + String(inline);
  assert.deepEqual(recover(absent, "test -d \""+absent+"\"", inline), [0,2,1]);
  assert.deepEqual(recover(".", "echo 'No such file or directory' >&2; exit 1", inline), [1,1,0]);
  assert.deepEqual(recover(".", "echo BS_SLOT_MISSING_invalid >&2; exit 75", inline), [75,1,0]);
}

function inlineCommand(remoteDir: string, baseExecCmd: string) {
  const inlineTarBuf = true;
TS
sed -n '/const remoteCmd = inlineTarBuf/,/: baseExecCmd;/p' router.ts >> check.ts
cat >> check.ts <<'TS'
  return remoteCmd;
}
assert.deepEqual(recover(".", inlineCommand(".", "umask 022; touch ran"), true), [74,1,0]);
assert.equal(present("ran"), false);

let now = 0, scans = 0, ready = false, edited = false, subcmd = "test";
const performance = {now:()=>now}, Bun = {sleep:async (ms:number)=>{now+=ms;}};
let queued = true, availableAt = Infinity;
const startMs = 0, isLocalGateBusy = () => queued;
const tryAcquireSlotOrder = () => now >= availableAt ? 0 : null;
const ws = {root:"."}, BUILD_CACHE_DIR = "builds", VERDICT_DIR = "verdicts";
const existsSync = () => ready, join = (...p:string[]) => p.join("/");
const canOffload = () => ({ok:true}), pickReadyMac = () => null;
const computeContentHashes = () => {
  scans++;
  return {contentHash:edited ? "new" : "old", pairedCheckHash:null};
};
const tryVerdictCacheHit = (key:string) => subcmd !== "build" && ready && key === "old";
const tryBuildArtifactCacheHit = (key:string) => subcmd === "build" && ready && key === "old";
TS
sed -n '/^function warmSlotOrder(/,/^}/p; /^async function acquireSlotWithWait(/,/^}/p; /^function finalCloudWaitMs(/,/^}/p; /^function hasQueuedCandidate(/,/^}/p; /^async function backoffRetryRemote(/,/^}/p' router.ts >> check.ts
cat >> check.ts <<'TS'
delete process.env.BLOOD_LONG_WAIT;
const slot = await acquireSlotWithWait("fixture", 1, null, 0, 60000, () => now >= 2000);
assert.equal(slot, null);
assert.ok(now >= 2000 && now <= 2720);
for (subcmd of ["test","check","build"]) {
  for (const [available, changed] of [[true,true],[true,false],[false,false]]) {
    ready = available;
    edited = changed;
    scans = 0;
    const plan = {allowCloud:false,allowMac:true};
    const out = await backoffRetryRemote("old",null,undefined,plan,5000);
    assert.equal(out.handled, available && !changed);
    if (!available) assert.equal(scans, 0);
  }
}
now = 105000;
availableAt = 130000;
assert.equal(finalCloudWaitMs(), 60000);
assert.equal(await acquireSlotWithWait("fixture",1,null,0,finalCloudWaitMs()), 0);
now = 150000;
assert.equal(finalCloudWaitMs(), 15000);
queued = false;
assert.equal(finalCloudWaitMs(), 5000);
queued = true;
process.env.BLOOD_LONG_WAIT = "0";
assert.equal(finalCloudWaitMs(), 5000);
console.log("Slot recovery, failed test, invalid tar, OFF and queued cache checks passed");
TS
bun --no-install --no-env-file check.ts
