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
#   lane 2 — integration-heavy files, sequential with a 60s per-test timeout
#   lane 3 — fast unit sweep, parallel isolate (journeys + heavy files excluded)
#
# The heavy-file list lives in scripts/test-lane-heavy.txt (one repo path per
# line); lane 3 excludes each entry via a SHORT glob (`**/<basename>*` — bun's
# path-ignore-patterns do not match full-filename globs, verified in
# POO-344). Any lane failing fails the whole run. A watchdog per lane kills a
# wedged lane with SIGKILL after its budget, so a hang fails loudly instead of
# silently freezing the entry (POO-344's original symptom).
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

HEAVY_MANIFEST="scripts/test-lane-heavy.txt"
INTEGRATION_MANIFEST="scripts/test-lane-integration.txt"

# The SDK examples build against packages/sdk/dist; make sure it exists so the
# example tests measure the code, not a missing build artifact.
if [ -d packages/sdk ] && [ ! -f packages/sdk/dist/index.js ]; then
  echo "── preflight: building packages/sdk (example tests need dist)"
  bun run --cwd packages/sdk build > /dev/null 2>&1 || echo "  sdk build failed; example tests may fail"
fi

# Heavy basenames for lane 3's exclusions (short glob form — see header).
HEAVY_BASENAMES=()
if [ -f "$HEAVY_MANIFEST" ]; then
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in \#*) continue ;; esac
    HEAVY_BASENAMES+=("$(basename "$f" .test.ts)*")
    [ -f "$f" ] || echo "  note: heavy file not on disk: $f"
  done < "$HEAVY_MANIFEST"
fi

# Lane 3 的排除不依赖 bun 的 ignore 通配（全文件名 glob 不可靠、多模式组合行为
# 不一致，均经 POO-344 实测）：改用 git ls-files 显式文件清单——从跟踪的 *.test.ts
# 里剔除 journeys 目录、重集成清单与 sdk（示例测试另有前置构建），显式列表没有
# 通配语义问题。ignore 通配保留作 belt-and-braces（生成物目录）。
LANE3_FILES="$(git ls-files '*.test.ts' \
  | grep -v -F -f <(printf '%s\n' \
      'apps/electron/e2e/live-admin/journeys/' \
      $(grep -v '^#' "$HEAVY_MANIFEST") \
      $(grep -v '^#' "$INTEGRATION_MANIFEST")) \
  | grep -v '^packages/sdk/')"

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
  echo "── lane: $name → $([ "$rc" -eq 0 ] && echo ok || echo "FAILED (exit $rc)")"
  return "$rc"
}

fail=0

run_lane "journeys (sequential isolate)" 600 \
  bun test --isolate --timeout=15000 apps/electron/e2e/live-admin/journeys/ || fail=1

if [ "$fail" -eq 0 ] && [ "${#HEAVY_BASENAMES[@]}" -gt 0 ]; then
  echo "── lane: heavy integration (sequential, 60s per test; ${#HEAVY_BASENAMES[@]} files)"
  heavy_failed=0
  while IFS= read -r f; do
    [ -n "$f" ] || continue
    case "$f" in \#*) continue ;; esac
    [ -f "$f" ] || continue
    run_lane "  $f" 300 bun test --timeout=60000 "$f" || heavy_failed=1
  done < "$HEAVY_MANIFEST"
  [ "$heavy_failed" -eq 1 ] && fail=1
fi

run_lane "fast unit sweep (parallel isolate, explicit file list)" 3600 \
  bun test --isolate --parallel=2 --max-concurrency=4 --timeout=30000 \
    $LANE3_FILES || fail=1

if [ "$fail" -ne 0 ]; then
  echo "test lanes: FAILED"
  exit 1
fi
echo "test lanes: all green (integration lane excluded; run it separately: bun run test:integration)"
