#!/usr/bin/env bash
# POO-417 (U1b) — isolated-variant runner with a per-file watchdog.
#
# Every *.isolated.ts / *.isolated.tsx (POO-417 U1: tsx 收编) runs in its own
# `bun test --isolate` process, one file at a time. Before this script a single
# hung file froze the whole gate forever AND a failing file stopped the run
# before the later files executed (set -e). Now:
#
#   - each file gets a timeout budget (ISOLATED_TEST_TIMEOUT_SECS, default 300;
#     a non-numeric/zero/negative value falls back to 300 with one warning)
#   - on timeout the file's whole PROCESS GROUP is signalled (TERM, then KILL)
#     — bun spawns workers, so the group must die, not just the launcher; the
#     file is recorded as TIMEOUT and the run continues. When the watchdog's
#     TERM already took bun down, the runner escalates to a group KILL itself,
#     so TERM-ignoring grandchildren cannot outlive the watchdog either
#   - a failing file is recorded and the run continues
#   - the watchdog sleeps in its own process group and the runner kills that
#     group in the normal path too — no orphaned `sleep` left behind per
#     completed file (a 362-file run used to leave ~152 of them)
#   - INT/TERM/HUP take down the current bun group: setpgrp takes bun out of
#     the foreground group, so Ctrl-C alone would kill the script and leave
#     bun running
#   - a per-file summary prints at the end; any failure/timeout (bun OR the
#     Windows powershell steps) → exit 1
#
# The bun process and the watchdog are each made their own process-group
# leader via perl setpgrp so the group kills are possible.
#
# POO-628 平台守卫（POO-621 r3.1 第 4 条）：非 darwin 平台从 find 循环剔除
# scripts/test-lane-darwin-only.txt 清单内的 darwin-only 文件（过滤本体＝
# scripts/test-lane-platform-guard.sh 纯函数面，与 run-test-lanes.sh 同一份清单
# 同款标记行），否则 CNB 首轮隔离段一红即整轮红；darwin 平台零变化。
# 双轨口径（GCD-02）：isolated 段首次 Linux 实跑归因完成前，该段轮次不计入
# 切云判据的连续 3 轮（与 gate-dual-track.ts judge 的清单口径过滤互补——
# 归因以 CNB 首轮 isolated 段实跑清单为准，在那之前 isolate 段证据不闭环）。
# Windows 的 PowerShell MINGW 守卫保持不动（darwin/Linux 均不执行该分支）。
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT" || exit 1

TIMEOUT_SECS="${ISOLATED_TEST_TIMEOUT_SECS:-300}"
case "$TIMEOUT_SECS" in
  ''|*[!0-9]*|0)
    echo "── warning: ISOLATED_TEST_TIMEOUT_SECS='$TIMEOUT_SECS' is not a positive integer; falling back to 300" >&2
    TIMEOUT_SECS=300
    ;;
esac
MARK_DIR="$(mktemp -d "${TMPDIR:-/tmp}/poo417-isolated-watchdog.XXXXXX")"
trap 'rm -rf "$MARK_DIR"' EXIT

# Ctrl-C / TERM / SIGHUP: bun runs in its own process group (setpgrp), so a
# signal to the script's foreground group does not reach it — take the current
# groups down here before exiting (TERM, brief grace, then KILL for the bun
# group so TERM-ignoring grandchildren do not survive either). Guarded: empty
# outside a running file.
current_pid=
current_wpid=
on_signal() {
  if [ -n "$current_pid" ]; then
    kill -TERM -"$current_pid" 2>/dev/null
    sleep 1
    kill -KILL -"$current_pid" 2>/dev/null
  fi
  [ -n "$current_wpid" ] && kill -TERM -"$current_wpid" 2>/dev/null
  exit "$1"
}
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

total=0
failed_files=()
timeout_files=()
failed_logs=()
timeout_logs=()

# Watchdog body: runs as its own process-group leader (see run_one) so the
# normal-path cleanup can take the sleeper down together with the monitor.
WATCHDOG_SH='sleep "$1"
: > "$2"
kill -TERM "-$3" 2>/dev/null
sleep 10
kill -KILL "-$3" 2>/dev/null'

# run_one <file>: 0 = ok, non-zero = failed or timed out (already reported).
run_one() {
  local test_file="$1"
  # bun 1.3.10 把不含 .test/.spec 的裸相对路径当「过滤器」（.isolated.ts 零匹配
# → exit 1 "filters did not match any test files"，CNB run cnb-0vb 实录 561/561；
# bun 自身提示：加 ./ 前缀按路径处理）。守卫剥掉的 ./ 在 spawn 点补回。
# POO-678 triage：输出先落临时文件、wait 后原样 cat（逐文件输出与此前一致）；
# 失败文件的全文留存，段末汇总后再打印首尾（CI 平台把长日志中部截断——
# cnb-a6g/cnb-pf7 两轮实录失败文件详情恰好落在被截掉的中部，只能看到 FAILED
# 清单看不到报错本体），保证失败详情总能出现在日志尾部。
  local out_file="$MARK_DIR/out.$total.log"
  perl -e 'setpgrp(0, 0); exec @ARGV' -- bun test --isolate "./$test_file" > "$out_file" 2>&1 &
  local pid=$!
  # Publish the pids to the signal handlers immediately: assigning them only
  # after the barrier below leaves a ~ms window in which INT/TERM/HUP takes
  # the script down while the handlers still see empty variables — bun (and
  # the watchdog) would be left running, orphaned.
  current_pid=$pid
  local mark="$MARK_DIR/t.$pid"
  perl -e 'setpgrp(0, 0); exec @ARGV' -- sh -c "$WATCHDOG_SH" \
    watchdog "$TIMEOUT_SECS" "$mark" "$pid" &
  local wpid=$!
  current_wpid=$wpid
  # Barrier: the group kill below must never fire before the watchdog has
  # become its own group leader (a kill against a not-yet-existing group is
  # silently lost and the sleeper orphans). Busy-wait until the group exists
  # or the watchdog process is gone; bounded so a perl failure cannot hang.
  local n=0
  until kill -0 -"$wpid" 2>/dev/null || ! kill -0 "$wpid" 2>/dev/null || [ "$n" -ge 100000 ]; do
    n=$((n + 1))
  done
  wait "$pid"
  local rc=$?
  current_pid=
  current_wpid=
  # Normal path: TERM the watchdog's whole group — sleeper dies with its
  # monitor, so no orphaned `sleep $TIMEOUT_SECS` per completed file.
  kill -TERM -"$wpid" 2>/dev/null
  wait "$wpid" 2>/dev/null
  cat "$out_file"
  if [ "$rc" -eq 0 ]; then
    return 0
  fi
  if [ -f "$mark" ]; then
    rm -f "$mark"
    # The watchdog fired: either bun already died on its TERM (the watchdog
    # was killed mid-grace above, before its own KILL could run) or bun is
    # ignoring TERM. Either way, whatever is still in bun's group — e.g. a
    # TERM-ignoring grandchild — gets an unconditional group KILL.
    sleep 1
    kill -KILL -"$pid" 2>/dev/null
    echo "── TIMEOUT after ${TIMEOUT_SECS}s (exit $rc): $test_file"
    timeout_files+=("$test_file")
    timeout_logs+=("$out_file")
  else
    echo "── FAILED (exit $rc): $test_file"
    failed_files+=("$test_file")
    failed_logs+=("$out_file")
  fi
  return 1
}

while IFS= read -r test_file; do
  total=$((total + 1))
  echo "── [$total] bun test --isolate ./$test_file"
  run_one "$test_file" || true
done < <(
  # POO-628 平台守卫：find 结果经守卫脚本按平台过滤（非 darwin 剔除清单内
  # 文件＋同款标记行；darwin 原样零变化）。改用 -print 行分隔（原 -print0）：
  # 过滤面是行式的（清单条目＝仓库相对路径，grep/awk 面语义一致）。行式的
  # 已知边界＝文件名带换行会被拆行——仓内现实里不存在这类文件名（CI
  # 「Reject Windows-illegal filenames」拦非法字符；换行符本身不在其拦截面，
  # 评审 P3 注记：这是「现实里没有」而非「机器把守」）。守卫脚本在匹配前
  # 统一剥行首 ./（评审 P1：原实现整行精确匹配一条不滤，静默空转）。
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
    \) -print \
    | bash "$ROOT/scripts/test-lane-platform-guard.sh" filter "$(uname -s)" "scripts/test-lane-darwin-only.txt"
)

# An empty sweep is a broken gate, not a green one — fail loudly instead of
# printing "all green (0 file(s))".
if [ "$total" -eq 0 ]; then
  echo "isolated tests: ERROR — no *.isolated.ts / *.isolated.tsx files found under $ROOT" >&2
  exit 1
fi

ps_fail=0
case "$(uname -s)" in
  MINGW*|MSYS*|CYGWIN*)
    windows_test="$PWD/apps/electron/resources/scripts/tests/windows-terminal-integration.test.ps1"
    windows_race_test="$PWD/apps/electron/resources/scripts/tests/windows-terminal-integration-race.test.ps1"
    if command -v cygpath >/dev/null 2>&1; then
      windows_test="$(cygpath -w "$windows_test")"
      windows_race_test="$(cygpath -w "$windows_race_test")"
    fi
    powershell.exe -NoLogo -NoProfile -NonInteractive \
      -ExecutionPolicy Bypass -File "$windows_test" || ps_fail=1
    powershell.exe -NoLogo -NoProfile -NonInteractive \
      -ExecutionPolicy Bypass -File "$windows_race_test" || ps_fail=1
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
[ "$ps_fail" -ne 0 ] && echo "  FAILED:  windows powershell steps (see output above)"
# POO-628（GCD-02）：双轨口径写进输出行——isolated 段在首次 Linux 实跑归因前
# 不计入切云判据的连续 3 轮（口径细则见文件头注与发版技能门禁节）。
guard_note=""
[ "$(uname -s)" != "Darwin" ] && guard_note="（isolated 段首次 Linux 实跑归因前，本段轮次不计入双轨 3 轮）"
ps_suffix=""
[ "$ps_fail" -ne 0 ] && ps_suffix=", windows powershell step failed"
# 汇总行拼接带条件空格（评审 P3：darwin 上 guard_note 为空串时不再留尾随空格）。
green_line="isolated tests: all green${guard_note:+ ${guard_note}}"
failed_line="isolated tests: FAILED (${#failed_files[@]} failed, ${#timeout_files[@]} timed out of $total$ps_suffix)${guard_note:+ ${guard_note}}"
if [ "${#timeout_files[@]}" -eq 0 ] && [ "${#failed_files[@]}" -eq 0 ] && [ "$ps_fail" -eq 0 ]; then
  echo "$green_line"
  exit 0
fi
echo "$failed_line"
# POO-678 triage：失败文件详情在段内是逐文件内联打印的，长日志平台（CNB content
# 102400 截断保头尾弃中部）恰好把它截掉——两轮实录只能看到 FAILED 清单看不到
# 报错本体。这里把每个失败/超时文件的输出首尾再打印一遍：落在日志尾部，截断
# 保得住。首 120 行（import 绑定崩溃类报错在头部）＋尾 200 行（断言报错/汇总在
# 尾部），中部省略（全文仍在上文内联段）。
if [ "${#failed_files[@]}" -gt 0 ] || [ "${#timeout_files[@]}" -gt 0 ]; then
  echo
  echo "════ failed-file output tails (triage; full text in the inline sections above) ════"
  local_i=0
  for f in "${failed_files[@]:-}"; do
    [ -n "$f" ] || continue
    echo "── head+tail of FAILED $f"
    head -n 120 "${failed_logs[$local_i]}"
    line_count=$(wc -l < "${failed_logs[$local_i]}")
    if [ "$line_count" -gt 320 ]; then
      echo "……(middle elided; $line_count lines total, full text above)……"
    fi
    tail -n 200 "${failed_logs[$local_i]}"
    local_i=$((local_i + 1))
  done
  local_i=0
  for f in "${timeout_files[@]:-}"; do
    [ -n "$f" ] || continue
    echo "── head+tail of TIMEOUT $f"
    head -n 120 "${timeout_logs[$local_i]}"
    line_count=$(wc -l < "${timeout_logs[$local_i]}")
    if [ "$line_count" -gt 320 ]; then
      echo "……(middle elided; $line_count lines total, full text above)……"
    fi
    tail -n 200 "${timeout_logs[$local_i]}"
    local_i=$((local_i + 1))
  done
fi
exit 1
