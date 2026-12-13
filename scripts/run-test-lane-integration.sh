#!/usr/bin/env bash
# POO-344 — the environment-sensitive integration lane (NOT part of the
# default `bun run test` entry). These suites spawn real CLI/service
# subprocess chains and are machine-load sensitive: they need a quiet
# machine (see scripts/test-lane-integration.txt). Sequential, 60s per test,
# per-file watchdog.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"
MANIFEST="scripts/test-lane-integration.txt"
fail=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in \#*) continue ;; esac
  [ -f "$f" ] || { echo "  missing: $f"; continue; }
  echo "── $f"
  bun test --timeout=60000 "$f" &
  pid=$!
  ( sleep 600; kill -9 "$pid" 2>/dev/null; ) &
  wpid=$!
  wait "$pid"; rc=$?
  kill "$wpid" 2>/dev/null; wait "$wpid" 2>/dev/null
  echo "── $f → $([ "$rc" -eq 0 ] && echo ok || echo "FAILED (exit $rc)")"
  [ "$rc" -ne 0 ] && fail=1
done < "$MANIFEST"
[ "$fail" -ne 0 ] && exit 1
echo "integration lane: all green"
