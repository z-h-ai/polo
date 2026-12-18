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
#   1. No hardcoded parent-task-tool name checks. Detected shapes:
#      - comparisons with a tool-name subject: `tool === 'Task'`,
#        `msg.toolName !== 'Agent'`, `part.name == 'Task'` (either operand
#        order, newlines between operand and operator tolerated). The subject
#        must end in a `tool` / `toolName` / `name` field — comparisons over
#        other subjects (e.g. `message.role === 'Agent'`) are not tool-name
#        checks and are not flagged.
#      - membership over the literal: `x.includes('Task')`, `set?.has('Agent')`
#      - membership over a collection literal containing the names:
#        `['Task', 'Agent'].includes(tool)`, `new Set(['Task', 'Agent']).has(x)`
#        (arrays spanning multiple lines included)
#      - indexOf probes: `tool.indexOf('Task') !== -1`, `-1 !== x.indexOf('Agent')`
#      - regex literals testing the alternation: `/^(Task|Agent)$/.test(tool)`
#        (single-line literals)
#      - `case 'Task':` labels
#      Fixture data like `toolName: 'Task'` in playground registries is data,
#      not a check, and does not match these patterns. A future legitimate
#      non-tool comparison that still trips a pattern gets an explicit entry
#      in the ALLOWLIST below (path substring + reason), so the exemption is
#      reviewed in one place instead of hidden at the callsite.
#   2. The PARENT_TASK_TOOLS declaration in toolNames.ts must still recognize
#      BOTH names — 'Task' and 'Agent'. Dropping either silently breaks the
#      other side of the rename in every consumer. The check is anchored to
#      the declaration form (`const|let|var` + the PARENT_TASK_TOOLS
#      identifier, up to the `=` on its declaration line — a comment mention
#      or a `*_PARENT_TASK_TOOLS` sibling cannot satisfy it) and asserts both
#      literals inside the parenthesized declaration block, so
#      whitespace/newlines inside `new Set([...])` do not matter while an
#      edit that drops a literal — or removes/rename the identifier — fails.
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

# Rule 1 allowlist: reviewed exemptions (path substrings, matched against the
# scanned file paths). One entry per array element; keep the reason next to it.
# Example: ALLOWLIST+=("apps/x/src/roles.ts # 'Agent' is a chat speaker here")
ALLOWLIST=()

# Rule 1: scattered parent-task-tool name checks anywhere in product code.
# The file list mirrors the old grep sweep (ts/tsx under packages+apps,
# toolNames.ts itself and test/build trees excluded); the perl scanner then
# matches the shapes above over the whole file content, so comparisons and
# collection literals spanning lines are seen too.
files="$(find "$TARGET_DIR/packages" "$TARGET_DIR/apps" -type f \( -name '*.ts' -o -name '*.tsx' \) 2>/dev/null \
  | grep -vF "$TOOL_NAMES_REL" \
  | grep -vE '__tests__|\.test\.|\.isolated\.|/dist/|/node_modules/|/generated/|/release/|/build/|/coverage/' \
  || true)"

if [ "${#ALLOWLIST[@]}" -gt 0 ] && [ -n "$files" ]; then
  allowlist_file="$(mktemp "${TMPDIR:-/tmp}/poo417-toolnames-allowlist.XXXXXX")"
  allowlist_patterns=0
  : > "$allowlist_file"
  for entry in "${ALLOWLIST[@]}"; do
    # Strip the trailing " # reason" comment, then trim whitespace: the
    # documented format puts a space before '#', and keeping it makes the
    # pattern never match. An entry that is only a comment must be skipped —
    # an empty pattern in `grep -vF -f` matches EVERY line, which would
    # exclude all files and silently disable rule 1.
    pattern="${entry%%#*}"
    pattern="${pattern#"${pattern%%[![:space:]]*}"}"
    pattern="${pattern%"${pattern##*[![:space:]]}"}"
    [ -n "$pattern" ] || continue
    printf '%s\n' "$pattern" >> "$allowlist_file"
    allowlist_patterns=$((allowlist_patterns + 1))
  done
  # With no valid patterns left, skip the exclusion step entirely (a `-f`
  # file without patterns would error; without it rule 1 would still run,
  # so only descend when there is something to exclude).
  if [ "$allowlist_patterns" -gt 0 ]; then
    files="$(printf '%s\n' "$files" | grep -vF -f "$allowlist_file" || true)"
  fi
  rm -f "$allowlist_file"
fi

if [ -n "$files" ]; then
  # The scanner exits 0 when it finds hits (and when it finds none) — a
  # nonzero exit can only be a crash. Do not swallow it: a broken scanner
  # printing nothing must fail the gate, not print OK.
  scattered="$(printf '%s\n' "$files" | perl -e '
    my $Q = "[\x27\x22]";
    my @pats = (
      [ "comparison against the Task/Agent literal",
        qr{$Q(?:Task|Agent)$Q\s*(?:===|!==|==|!=)\s*[\w$()\[\].]*\b(?:toolName|tool|name)\b} ],
      [ "comparison against the Task/Agent literal",
        qr{[\w$()\[\].]*\b(?:toolName|tool|name)\b\s*(?:===|!==|==|!=)\s*$Q(?:Task|Agent)$Q} ],
      [ "membership check over the Task/Agent literal",
        qr{\.\s*(?:includes|has)\s*\(\s*$Q(?:Task|Agent)$Q} ],
      [ "collection literal containing Task/Agent probed with includes/has/indexOf/some/find",
        qr{\[[^][]*$Q(?:Task|Agent)$Q[^][]*\]\s*\.\s*(?:includes|has|indexOf|some|find)\b} ],
      [ "new Set of Task/Agent probed with includes/has",
        qr{new\s+Set\s*\(\s*\[[^][]*$Q(?:Task|Agent)$Q[^][]*\]\s*\)\s*\.\s*(?:includes|has)\b} ],
      [ "indexOf probe for the Task/Agent literal",
        qr{\.\s*indexOf\s*\(\s*$Q(?:Task|Agent)$Q\s*\)\s*(?:===|!==|==|!=|>)\s*-\s*1\b} ],
      [ "indexOf probe for the Task/Agent literal",
        qr{-\s*1\b\s*(?:===|!==|==|!=)\s*[\w$()\[\].]*\.\s*indexOf\s*\(\s*$Q(?:Task|Agent)$Q} ],
      [ "regex literal over the Task/Agent alternation used with test/exec/match",
        qr{/(?=[^/\n]*\bTask\b)(?=[^/\n]*\bAgent\b)(?=[^/\n]*\|)[^/\n]*/\s*\.\s*(?:test|exec|match)\b} ],
      [ "case label over the Task/Agent literal",
        qr{\bcase\s*$Q(?:Task|Agent)$Q\s*:} ],
    );
    while (my $file = <STDIN>) {
      chomp $file;
      next unless length $file;
      open my $fh, "<", $file or next;
      local $/;
      my $src = <$fh>;
      close $fh;
      next unless defined $src;
      for my $p (@pats) {
        while ($src =~ /$p->[1]/g) {
          my $line = 1 + (substr($src, 0, $-[0]) =~ tr/\n//);
          print "$file:$line: $p->[0]\n";
        }
      }
    }
  ')"
  scanner_rc=$?
  if [ "$scanner_rc" -ne 0 ]; then
    echo "lint:tool-name-checks: rule-1 scanner crashed (exit $scanner_rc) — failing the gate instead of silently passing" >&2
    fail=1
  fi
  report "hardcoded 'Task'/'Agent' tool-name check — use isParentTaskTool / PARENT_TASK_TOOLS from @polo-ai/shared/utils/toolNames (or add a reviewed ALLOWLIST entry here)" \
    "$scattered"
fi

# Rule 2: the central set must recognize both rename generations. Anchored to
# the declaration form (`const|let|var` + PARENT_TASK_TOOLS): everything
# between the identifier and the `=` on its declaration line anchors the
# block; the parenthesized declaration is then extracted with balanced-paren
# counting (whitespace/newline tolerant) and must contain both literals
# verbatim. Without the keyword anchor, a same-line mention in a comment or a
# `LEGACY_PARENT_TASK_TOOLS = ...` sibling would be anchored instead.
perl -e '
  my $src = do { open my $fh, "<", $ARGV[0] or die "cannot open: $!\n"; local $/; <$fh> };
  unless ($src =~ /\b(?:const|let|var)\s+PARENT_TASK_TOOLS\b[^\n=]*=/) {
    print "PARENT_TASK_TOOLS declaration not found — the central parent task-tool registry is gone or was renamed\n";
    exit 1;
  }
  my $i = $+[0];
  my $depth = 0;
  my $block = "";
  while ($i < length($src) && length($block) < 4000) {
    my $c = substr($src, $i, 1);
    $block .= $c;
    if ($c eq "(") { $depth++; }
    elsif ($c eq ")") { $depth--; last if $depth <= 0; }
    $i++;
  }
  my $bad = 0;
  for my $name ("Task", "Agent") {
    if ($block !~ /[\x27\x22]$name[\x27\x22]/) {
      print "PARENT_TASK_TOOLS no longer recognizes $name — both rename generations (Task, Agent) must stay registered\n";
      $bad = 1;
    }
  }
  exit $bad;
' "$TOOL_NAMES_FILE" >&2 || fail=1

if [ "$fail" -eq 0 ]; then
  echo 'lint:tool-name-checks: OK — parent task-tool checks go through toolNames.ts, both rename generations registered'
fi
exit "$fail"
