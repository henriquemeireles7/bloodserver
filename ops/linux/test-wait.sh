#!/bin/sh
# Exercise the staged shim's real retry loop with simulated slots and time.
set -eu
src=${1:?pass the directory containing the patched router}
file=$(mktemp --suffix=.ts)
trap 'rm -f "$file"' EXIT
cat > "$file" <<'TS'
let now = 0, releaseAt = Infinity, calls = 0;
const clock = () => now;
const advance = async (ms: number) => { now += ms; };
function tryAcquireSlotOrder(prefix: string, order: number[]) {
  calls++;
  if (calls > 120) throw Error("excessive scans");
  if (order.join(",") !== "2,3,0,1") throw Error("lost warm slot preference");
  return now >= releaseAt ? order[0] : null;
}
TS
sed -n '/^function warmSlotOrder(/,/^}/p; /^async function acquireSlotWithWait(/,/^}/p' "$src/blood-route.ts" |
  sed 's/performance.now()/clock()/g;s/await Bun.sleep(/await advance(/g' >> "$file"
cat >> "$file" <<'TS'
for (const [budget, ready, want] of [[0, 0, 2], [0, 1, null], [20000, 30000, null], [60000, 30000, 2], [60000, Infinity, null]]) {
  now = calls = 0;
  releaseAt = ready;
  const slot = await acquireSlotWithWait("fixture", 4, 2, 3, budget);
  if (slot !== want || now > budget) throw Error("incorrect deadline or result");
  if (slot === null && now !== budget) throw Error("premature fallback");
  if (slot !== null && now > ready + 720) throw Error("slow recovery");
  console.log({budget, ready, slot, calls});
}
TS
bun --no-install --no-env-file "$file"
