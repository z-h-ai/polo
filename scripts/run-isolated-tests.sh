#!/usr/bin/env bash
# POO-417 (U1b) — isolated-variant runner with a per-file watchdog.
#
# Every *.isolated.ts / *.isolated.tsx (POO-417 U1: tsx 收编) runs in its own
# `bun test --isolate` process, one file at a time. Before this script a single
# hung file froze the whole gate forever AND a failing file stopped the run
# before the later files executed (set -e). Now:
#
#   - each file gets a timeout budget (ISOLATED_TEST_TIMEOUT_SECS, default 300)
#   - on timeout the file's whole PROCESS GROUP is signalled (TERM, then KILL
#     after a grace period) — bun spawns workers, so the group must die, not
#     just the launcher; the file is recorded as TIMEOUT and the run continues
#   - a failing file is recorded and the run continues
#   - a per-file summary prints at the end; any failure/timeout → exit 1
#
# The bun process is made its own process-group leader via perl setpgrp so the
# group kill is possible from the watchdog subshell.
set -uo pipefail

TIMEOUT_SECS="${ISOLATED_TEST_TIMEOUT_SECS:-300}"
MARK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/poo417-isolated-watchdog.XXXXXX")"
trap 'rm -rf "$MARK_DIR"' EXIT

total=0
failed_files=()
timeout_files=()

# run_one <file>: 0 = ok, non-zero = failed or timed out (already reported).
run_one() {
  local test_file="$1"
  perl -e 'setpgrp(0, 0); exec @ARGV' -- bun test --isolate "$test_file" &
  local pid=$!
  local mark="$MARK_DIR/t.$pid"
  (
    sleep "$TIMEOUT_SECS"
    : > "$mark"
    kill -TERM -"$pid" 2>/dev/null
    sleep 10
    kill -KILL -"$pid" 2>/dev/null
  ) &
  local wpid=$!
  wait "$pid"
  local rc=$?
  kill "$wpid" 2>/dev/null
  wait "$wpid" 2>/dev/null
  if [ "$rc" -eq 0 ]; then
    return 0
  fi
  if [ -f "$mark" ]; then
    rm -f "$mark"
    echo "── TIMEOUT after ${TIMEOUT_SECS}s (exit $rc): $test_file"
    timeout_files+=("$test_file")
  else
    echo "── FAILED (exit $rc): $test_file"
    failed_files+=("$test_file")
  fi
  return 1
}

while IFS= read -r -d '' test_file; do
  total=$((total + 1))
  echo "── [$total] bun test --isolate $test_file"
  run_one "$test_file" || true
done < <(
  find . \
    \( \
      -path './.git' \
      -o -path './.pipeline' \
      -o -path './node_modules' \
      -o -path '*/dist' \
      -o -path '*/generated' \
      -o -path '*/release' \
    \) -prune \
    -o -type f \( \
      -name '*.isolated.ts' \
      -o -name '*.isolated.tsx' \
    \) -print0
)

case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    windows_test="$PWD/apps/electron/resources/scripts/tests/windows-terminal-integration.test.ps1"
    windows_race_test="$PWD/apps/electron/resources/scripts/tests/windows-terminal-integration-race.test.ps1"
    if command -v cygpath >/dev/null 2>&1; then
      windows_test="$(cygpath -w "$windows_test")"
      windows_race_test="$(cygpath -w "$windows_race_test")"
    fi
    powershell.exe -NoLogo -NoProfile -NonInteractive \
      -ExecutionPolicy Bypass -File "$windows_test"
    powershell.exe -NoLogo -NoProfile -NonInteractive \
      -ExecutionPolicy Bypass -File "$windows_race_test"
    ;;
esac

echo
echo "════ isolated tests summary ($total file(s)) ════"
for f in "${timeout_files[@]:-}"; do
  [ -n "$f" ] && echo "  TIMEOUT: $f"
done
for f in "${failed_files[@]:-}"; do
  [ -n "$f" ] && echo "  FAILED:  $f"
done
if [ "${#timeout_files[@]}" -eq 0 ] && [ "${#failed_files[@]}" -eq 0 ]; then
  echo "isolated tests: all green"
  exit 0
fi
echo "isolated tests: FAILED (${#failed_files[@]} failed, ${#timeout_files[@]} timed out of $total)"
exit 1
