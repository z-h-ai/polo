#!/usr/bin/env bash
# POO-344 — the layered full-suite entry (`bun run test`).
#
# Why layers: one parallel-isolate sweep over everything wedges a worker when
# the live-admin journeys tests run alongside the rest (deterministic freeze,
# twice reproduced — see POO-344), and the integration-heavy suites
# (real Pi worker lifecycle, CLI runtime, SDK publish, host transport,
# app-decision routing) flake under parallel resource pressure while passing
# standalone. Three lanes, each green on its own:
#
#   lane 1 — live-admin journeys, sequential isolate (they spawn subprocesses)
#   lane 2 — integration-heavy files, sequential with a 30s per-test timeout
#   lane 3 — fast unit sweep, parallel isolate (journeys + heavy files excluded)
#
# Any lane failing fails the whole run. A watchdog per lane kills a wedged
# lane with SIGKILL after its budget, so a hang fails loudly instead of
# silently freezing the entry (POO-344's original symptom).
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

# The integration-heavy files that flake under parallel pressure (POO-247's
# Pi-worker lifecycle suite among them). Kept here so lane 1 can exclude them
# and lane 2 can run them.
HEAVY_FILES=(
  packages/server-core/src/sessions/__tests__/app-decision.test.ts
  apps/electron/src/main/__tests__/app-sdk-publish.test.ts
  apps/cli/src/runtime-global-skills.integration.test.ts
  apps/cli/src/runtime-lifecycle.integration.test.ts
  packages/pi-agent-server/src/__tests__/host-transport-bundle.test.ts
)

LANE1_IGNORES=(
  --path-ignore-patterns='**/release/**'
  --path-ignore-patterns='**/dist/**'
  --path-ignore-patterns='**/generated/**'
  --path-ignore-patterns='**/e2e/live-admin/journeys/**'
)
for f in "${HEAVY_FILES[@]}"; do
  LANE1_IGNORES+=(--path-ignore-patterns="**/${f##*/}")
done

run_lane() {
  local name="$1" watchdog="$2"
  shift 2
  echo "── lane: $name"
  "$@" &
  local pid=$!
  ( sleep "$watchdog"; kill -9 "$pid" 2>/dev/null; ) &
  local wpid=$!
  wait "$pid"; local rc=$?
  kill "$wpid" 2>/dev/null
  wait "$wpid" 2>/dev/null
  echo "── lane: $name ${rc:-0} → $([ "$rc" -eq 0 ] && echo ok || echo "FAILED (exit $rc)")"
  return "$rc"
}

fail=0

run_lane "journeys (sequential isolate)" 600 \
  bun test --isolate --timeout=15000 apps/electron/e2e/live-admin/journeys/ || fail=1

for f in "${HEAVY_FILES[@]}"; do
  [ -f "$f" ] || { echo "heavy file missing: $f"; fail=1; }
done
if [ "$fail" -eq 0 ]; then
  run_lane "heavy integration (sequential, 30s per test)" 900 \
    bun test --timeout=30000 "${HEAVY_FILES[@]}" || fail=1
fi

run_lane "fast unit sweep (parallel isolate)" 1500 \
  bun test --isolate --parallel=4 --max-concurrency=8 --timeout=15000 \
    "${LANE1_IGNORES[@]}" || fail=1

if [ "$fail" -ne 0 ]; then
  echo "test lanes: FAILED"
  exit 1
fi
echo "test lanes: all green"
