#!/usr/bin/env bash
# lint:tool-name-checks — parent task-tool name checks stay centralized
# (second step of the root `bun run lint` chain).
#
# Purpose: the Claude Agent SDK renamed the subagent launcher from 'Task' to
# 'Agent' (v0.2.72) once already. packages/shared/src/utils/toolNames.ts owns
# PARENT_TASK_TOOLS / isParentTaskTool exactly so future renames need ONE edit
# ("add future renames here instead of scattering checks across the
# codebase"), and the grouping regression test in packages/ui
# (turn-utils-grouping.test.ts) pins the behavior with "fix the callsite,
# don't loosen this test". This gate enforces the same invariant across the
# whole tree at lint time.
#
# Archaeology (2026-12, POO-417 U2): root package.json has referenced this
# script since the v0.9.5 bot squash import (96454c27), but the script body
# was never committed (`git log --all -S check-task-tool-checks` never shows a
# tree containing the file), so the original intent is unrecoverable. This
# check is derived from the repo's own documented tool-name invariant.
#
# Rules (product code only — tests and build output excluded):
#   1. No hardcoded parent-task-tool name checks: comparisons
#      (`===`/`!==`/`==`/`!=`), membership calls (`.includes(...)`/`.has(...)`)
#      and `case` labels over the literals 'Task' / 'Agent' must go through
#      isParentTaskTool / PARENT_TASK_TOOLS instead.
#      (Fixture data like `toolName: 'Task'` in playground registries is data,
#      not a check, and does not match these patterns. A future legitimate
#      non-tool 'Agent' literal comparison would need an explicit allowlist
#      entry here.)
#   2. PARENT_TASK_TOOLS in toolNames.ts must still recognize BOTH names —
#      'Task' and 'Agent'. Dropping either silently breaks the other side of
#      the rename in every consumer.
#
# Passes with one OK line; on violations lists file:line per rule and exits 1.
# Optional argument: the repo root to scan (defaults to this repo) — used to
# verify the check against a synthetic tree.

set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TARGET_DIR="${1:-$ROOT}"

TOOL_NAMES_REL="packages/shared/src/utils/toolNames.ts"
TOOL_NAMES_FILE="$TARGET_DIR/$TOOL_NAMES_REL"

if [ ! -f "$TOOL_NAMES_FILE" ]; then
  echo "lint:tool-name-checks: toolNames.ts missing: $TOOL_NAMES_FILE" >&2
  exit 1
fi

fail=0

# grep exits 1 on no hits — the expected pass path (eaten with || true).
report() {
  local label="$1" hits="$2"
  if [ -n "$hits" ]; then
    echo "lint:tool-name-checks: $label:" >&2
    printf '%s\n' "$hits" >&2
    fail=1
  fi
}

# Rule 1: scattered parent-task-tool name checks anywhere in product code.
scattered="$(grep -RInE \
  "((===|!==|==|!=)[[:space:]]*[\"'](Task|Agent)[\"'])|([\"'](Task|Agent)[\"'][[:space:]]*(===|!==|==|!=))|(\.(includes|has)\([\"'](Task|Agent)[\"'][[:space:]]*\))|(case[[:space:]]+[\"'](Task|Agent)[\"'][[:space:]]*:)" \
  --include='*.ts' --include='*.tsx' \
  "$TARGET_DIR/packages" "$TARGET_DIR/apps" 2>/dev/null \
  | grep -vF "$TOOL_NAMES_REL" \
  | grep -vE '__tests__|\.test\.|\.isolated\.|/dist/|/node_modules/|/generated/|/release/|/build/|/coverage/' \
  || true)"
report "hardcoded 'Task'/'Agent' tool-name check — use isParentTaskTool / PARENT_TASK_TOOLS from @polo-ai/shared/utils/toolNames" \
  "$scattered"

# Rule 2: the central set must recognize both rename generations.
for name in 'Task' 'Agent'; do
  if ! grep -qE "Set\(\[[^]]*[\"']$name[\"']" "$TOOL_NAMES_FILE"; then
    echo "lint:tool-name-checks: PARENT_TASK_TOOLS no longer recognizes '$name' — both rename generations (Task, Agent) must stay registered" >&2
    fail=1
  fi
done

if [ "$fail" -eq 0 ]; then
  echo 'lint:tool-name-checks: OK — parent task-tool checks go through toolNames.ts, both rename generations registered'
fi
exit "$fail"
