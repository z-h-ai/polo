#!/usr/bin/env bash
# lint:ipc-sends — Electron IPC boundary hygiene (first step of the root
# `bun run lint` chain).
#
# Purpose: raw ipcRenderer send primitives are privileged operations. Their
# call sites are sanctioned ONLY in the preload whitelist layer
# (apps/electron/src/preload/**, the contextBridge surface) — renderer code
# must go through the APIs that layer exposes on window, and must not touch
# electron directly at all. This mirrors the enforced eslint rule
# craft-links/no-direct-file-open and the POO-300 preload-shell-boundary
# source guard.
#
# Archaeology (2026-12, POO-417 U2): root package.json has referenced this
# script since the v0.7.0 bot squash import (24ab7850), but the script body
# was never committed (`git log --all` on this path is empty), so a clean
# checkout failed with "command not found". This is a fresh equivalent check
# derived from the current tree, where all 40 raw-send call sites live under
# src/preload.
#
# Rules (scoped to apps/electron/src, i.e. product code — e2e fixtures and
# build output are out of scope):
#   1. `ipcRenderer.send|invoke|sendSync|sendToHost(...)` call sites may exist
#      ONLY under src/preload/.
#   2. src/renderer/ must not reference `ipcRenderer` in any form.
#   3. src/renderer/ must not import/require the electron module (its only
#      sanctioned entry is the preload bridge).
#
# Passes with one OK line; on violations lists file:line per rule and exits 1.
# Optional argument: the src directory to scan (defaults to the repo's
# apps/electron/src) — used to verify the check against a synthetic tree.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${1:-$ROOT/apps/electron/src}"

if [ ! -d "$TARGET_DIR" ]; then
  echo "lint:ipc-sends: scan target missing: $TARGET_DIR" >&2
  exit 1
fi

fail=0

# grep exits 1 on no hits — the expected pass path (eaten with || true).
report() {
  local label="$1" hits="$2"
  if [ -n "$hits" ]; then
    echo "lint:ipc-sends: $label:" >&2
    printf '%s\n' "$hits" >&2
    fail=1
  fi
}

rel="$(cd "$TARGET_DIR" && pwd)"

# Rule 1: raw send call sites outside the preload whitelist.
if [ -d "$rel/preload" ]; then
  non_preload="$(grep -RInE 'ipcRenderer\.(send|invoke|sendSync|sendToHost)\(' \
    --include='*.ts' --include='*.tsx' --include='*.js' --include='*.jsx' --include='*.html' \
    "$rel" 2>/dev/null | grep -v "^$rel/preload/" || true)"
  report "raw ipcRenderer send/invoke/sendSync/sendToHost outside the preload whitelist ($rel/preload) — add the capability to the whitelist API instead" \
    "$non_preload"
else
  echo "lint:ipc-sends: preload whitelist directory missing: $rel/preload" >&2
  fail=1
fi

# Rule 2: renderer must not reference ipcRenderer in any form.
if [ -d "$rel/renderer" ]; then
  renderer_ipc="$(grep -RIn 'ipcRenderer' \
    --include='*.ts' --include='*.tsx' --include='*.js' --include='*.jsx' --include='*.html' \
    "$rel/renderer" 2>/dev/null || true)"
  report "renderer references ipcRenderer directly — go through the preload whitelist bridge" \
    "$renderer_ipc"

  # Rule 3: renderer must not import the electron module.
  renderer_electron="$(grep -RInE "(^|[^[:alnum:]_])(from[[:space:]]+[\"']electron([\"']|/)|require\([\"']electron[\"']\))" \
    --include='*.ts' --include='*.tsx' --include='*.js' --include='*.jsx' \
    "$rel/renderer" 2>/dev/null || true)"
  report "renderer imports the electron module — its sanctioned entry is the preload bridge on window" \
    "$renderer_electron"
fi

if [ "$fail" -eq 0 ]; then
  echo 'lint:ipc-sends: OK — raw ipc sends live only in the preload whitelist, renderer clean'
fi
exit "$fail"
