#!/usr/bin/env bash
# lint:legacy-safe-mode — POO-565 storage-boundary guard (Plan §6: "grep 脚本" option).
#
# The runtime PermissionMode type is narrowed to 'ask' | 'allow-all'; the
# legacy 'safe' spelling may only appear at the STORAGE BOUNDARY:
#   - sessions/permission-state-codec.ts (the encode/decode owner)
#   - legacy-accepting protocol enums (spawn_session / CLI / automations)
#   - tests pinning legacy decode behavior
#   - comments (never code)
#
# This script fails on the anti-patterns that indicate a MISSED migration
# point (a live ===/!== comparison or a type-union member outside the
# allowlist). The compiler already fails on typed comparisons — this catches
# string-typed boundary values (ctx.permissionMode-style plain strings) that
# the compiler cannot see.
#
# Allowlist (file-level, one grep-rooted reason each):
#   permission-state-codec.ts          — the codec itself
#   contract.ts                        — pinDelegateCapabilityToMode keeps the
#                                        legacy-string compat branch
#   execution-parser.ts, cli-execution.ts, tool-defs.ts, spawn-session-tool.ts,
#   schemas.ts, runtime-authority.ts   — legacy protocol enums (kept for old
#                                        clients/stored records, decoded on read)
#   file-edit-grant.ts, file-edit/grants.ts, write-pipeline.ts — the deferred
#                                        file-edit pipeline keeps the legacy
#                                        local union on its context (decoded at
#                                        the retry check via sessionPlanMode)
#   word-lists.ts                      — unrelated English word
#   __tests__/, *.test.ts, *.isolated.ts, e2e/ — fixtures pinning legacy values
#   config-defaults-schema.ts          — doc comment only
#   mode-types.ts                      — parsePermissionMode's legacy-alias branch

set -uo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

violations=$(grep -rn --include='*.ts' --include='*.tsx' -E "=== ?'safe'|!== ?'safe'" \
  "$ROOT/packages" "$ROOT/apps" \
  --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=coverage 2>/dev/null \
  | grep -vE "^[^:]+:[0-9]+:\s*//" \
  | grep -v '/e2e/' \
  | grep -v '__tests__/' \
  | grep -v '\.test\.ts' \
  | grep -v '\.isolated\.ts' \
  | grep -v 'permission-state-codec\.ts' \
  | grep -v '/agent/delegate/contract\.ts' \
  | grep -v 'execution-parser\.ts' \
  | grep -v 'cli-execution\.ts' \
  | grep -v 'tool-defs\.ts' \
  | grep -v 'spawn-session-tool\.ts' \
  | grep -v 'automations/schemas\.ts' \
  | grep -v 'runtime-authority\.ts' \
  | grep -v 'word-lists\.ts' \
  | grep -v 'mode-types\.ts' \
  | grep -v 'config-defaults-schema\.ts' \
  | grep -v 'sessions/file-edit-grant\.ts' \
  | grep -v 'file-edit/grants\.ts' \
  | grep -v 'file-edit/write-pipeline\.ts' \
  || true)

if [ -n "$violations" ]; then
  echo "lint:legacy-safe-mode — live 'safe' comparisons outside the storage boundary:"
  echo "$violations"
  echo "Decode the legacy value through packages/shared/src/sessions/permission-state-codec.ts instead."
  exit 1
fi

# Second rule: no NEW type-union members ('safe' | …) outside the allowlist.
union_violations=$(grep -rn --include='*.ts' --include='*.tsx' -E "'safe' ?\||\| ?'safe'" \
  "$ROOT/packages" "$ROOT/apps" \
  --exclude-dir=node_modules --exclude-dir=dist --exclude-dir=coverage 2>/dev/null \
  | grep -v '/e2e/' \
  | grep -v '__tests__/' \
  | grep -v '\.test\.ts' \
  | grep -v '\.isolated\.ts' \
  | grep -v 'permission-state-codec\.ts' \
  | grep -v 'execution-parser\.ts' \
  | grep -v 'tool-defs\.ts' \
  | grep -v 'spawn-session-tool\.ts' \
  | grep -v 'automations/schemas\.ts' \
  | grep -v 'runtime-authority\.ts' \
  | grep -v 'mode-types\.ts' \
  | grep -v '/sessions/types\.ts' \
  | grep -v 'word-lists\.ts' \
  | grep -v 'sessions/file-edit-grant\.ts' \
  | grep -v 'file-edit/grants\.ts' \
  | grep -v 'file-edit/write-pipeline\.ts' \
  | grep -vE "^[^:]+:[0-9]+:\s*//"   || true)

if [ -n "$union_violations" ]; then
  echo "lint:legacy-safe-mode — 'safe' re-entering a type union outside the storage boundary:"
  echo "$union_violations"
  exit 1
fi

exit 0
