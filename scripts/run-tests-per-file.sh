#!/usr/bin/env bash
# POO-595 — per-file test runner: every test file in its own process.
#
# Replaces the chunked sweep (50 files per `bun test` process, chunk watchdog,
# chunk retries — POO-344) with: one process per file, per-file timing, a
# per-file watchdog and a single serial retry for first-attempt failures. A
# wedged file now costs only its own timeout; timeouts and failures are
# reported as honest per-file lists.
#
# Process-group recipe (WATCHDOG_SH, perl setpgrp, start barrier, mark file,
# normal-path watchdog teardown, unconditional group KILL on timeout) is
# copied verbatim from scripts/run-isolated-tests.sh (POO-417 precedent);
# PFR-08 asserts the two copies stay textually identical. Under concurrency
# the group registry is a directory of pgid files (worker publishes bun's pgid
# the moment it is spawned; INT/TERM/HUP and every exit path sweep that
# registry) — never pkill by process name.
#
# Usage:
#   bash scripts/run-tests-per-file.sh --list <file>|-
#        [--worktree <dir>] [--log-dir <dir>]
#
#   --list      required; one repo-relative test path per line; `-` reads
#               stdin; blank lines skipped; duplicates keep first occurrence
#   --worktree  cwd for the test interpreter; default: this script's repo root
#               (the directed entry must always pass it explicitly)
#   --log-dir   directory for results.tsv and files/; created if missing;
#               default: a fresh mktemp dir (printed in the summary block)
#
# Environment (no other knobs):
#   POO_LANE_TEST_BIN      test interpreter, absolute path, may carry args;
#                          default `bun`; relative names exit 2 (same rule as
#                          the other lane entries; no banner is printed here)
#   FAST_TEST_JOBS         worker count, default 3
#   FAST_TEST_TIMEOUT_SECS per-file watchdog budget, default 180
#   FAST_TEST_BUDGET_SECS  wall budget covering first attempts + retry,
#                          default 5400; on breach partial results are written
#                          and the run exits 1
#   FAST_TEST_PER_TEST_TIMEOUT_MS  per-test assertion timeout handed to bun as
#                          --timeout, default 30000 = the pre-POO-629 constant
#                          verbatim (zero change when unset). Slow machines set
#                          e.g. 90000 for the slow cases that carry NO explicit
#                          timeout of their own and future slow-machine cases —
#                          an in-test `{ timeout: ... }` overrides this CLI
#                          flag (reviewer-verified), so gate-cache GATE-09 is
#                          NOT governed by it: that test sets its own
#                          `{ timeout: 90_000 }` (wow2 90 s single-test
#                          evidence, 2026-12-30, POO-629).
#
# Per-file command (single variable = process boundary; with the knob unset
# the line is byte-identical to the pre-POO-629 constant):
#   <test-bin> test --isolate --timeout=${FAST_TEST_PER_TEST_TIMEOUT_MS:-30000} <path>
#
# Exit codes: 0 all green (after retry) | 1 some file still red / fewer files
# executed than listed / empty manifest / budget breached | 2 usage or config
# error | 130/143/129 interrupted by INT/TERM/HUP.
#
# Timing uses $EPOCHREALTIME (macOS `date +%N` is not usable), hence the
# bash>=5 startup guard below.
set -uo pipefail

if [ -z "${BASH_VERSINFO+x}" ] || [ "${BASH_VERSINFO[0]}" -lt 5 ]; then
  echo "!! run-tests-per-file.sh 需要 bash >= 5（计时用 \$EPOCHREALTIME）；当前 bash: ${BASH_VERSION:-未知}" >&2
  exit 2
fi

# ── 参数解析（--list 必填）────────────────────────────────────────────────────
LIST_SRC=""
WORKTREE_ARG=""
LOGDIR_ARG=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --list)
      [ "$#" -ge 2 ] || { echo "!! --list 需要一个值（文件路径或 -）" >&2; exit 2; }
      LIST_SRC="$2"; shift 2 ;;
    --worktree)
      [ "$#" -ge 2 ] || { echo "!! --worktree 需要一个值" >&2; exit 2; }
      WORKTREE_ARG="$2"; shift 2 ;;
    --log-dir)
      [ "$#" -ge 2 ] || { echo "!! --log-dir 需要一个值" >&2; exit 2; }
      LOGDIR_ARG="$2"; shift 2 ;;
    *)
      echo "!! 未知参数：$1。用法：run-tests-per-file.sh --list <file>|- [--worktree <dir>] [--log-dir <dir>]" >&2
      exit 2 ;;
  esac
done
[ -n "$LIST_SRC" ] || { echo "!! 缺 --list。用法：run-tests-per-file.sh --list <file>|- [--worktree <dir>] [--log-dir <dir>]" >&2; exit 2; }

# ── 环境变量校验（只此五个：POO_LANE_TEST_BIN 走绝对路径规则，其余四个正整数
#    否则回落并 warning）──────────────────────────────────────────────────────
# POO_LANE_TEST_BIN：未设置=默认 bun（不校验）；显式设置必须是绝对路径（相对名
# exit 2——会走 PATH 解析，可能跑进别人的假解释器；与两处既有泳道入口同规）。
TEST_BIN="bun"
if [ -n "${POO_LANE_TEST_BIN:-}" ]; then
  TEST_BIN="$POO_LANE_TEST_BIN"
  case "$TEST_BIN" in
    /*) ;;
    *)
      echo "!! POO_LANE_TEST_BIN 必须是绝对路径，收到：$TEST_BIN" >&2
      echo "!! 拒绝相对名（会走 PATH 解析，可能跑进别人的假解释器）。请传绝对路径或 unset。" >&2
      exit 2 ;;
  esac
fi
read -r -a TEST_BIN_CMD <<< "$TEST_BIN"

# 0[0-9]*：前导零形态（00/000）四个旋钮一并拒绝——`00` 是全数字，会穿过旧的
# `0` 分支，且各有静默失效形态（POO-629 终轮复核实证，2026-12-30）：JOBS=00
# 在 `[ -lt ]` 里当 0 → 零 worker，第一处 $((block % JOBS)) 即除零，脚本当场
# 死亡（exit 1、无汇总无结果，预算看门狗成孤儿）；TIMEOUT_SECS/BUDGET_SECS=00
# 落到 `sleep 00`＝sleep 0 → 看门狗/预算立刻开火＝每个文件都 timeout / 预算
# 秒破；PER_TEST_TIMEOUT_MS 的 00 经 bun 把 --timeout=0 当无上限＝静默关掉单
# 测试超时。
JOBS="${FAST_TEST_JOBS:-3}"
case "$JOBS" in
  ''|*[!0-9]*|0|0[0-9]*)
    echo "── warning: FAST_TEST_JOBS='$JOBS' 不是正整数，回落 3" >&2
    JOBS=3 ;;
esac
TIMEOUT_SECS="${FAST_TEST_TIMEOUT_SECS:-180}"
case "$TIMEOUT_SECS" in
  ''|*[!0-9]*|0|0[0-9]*)
    echo "── warning: FAST_TEST_TIMEOUT_SECS='$TIMEOUT_SECS' 不是正整数，回落 180" >&2
    TIMEOUT_SECS=180 ;;
esac
BUDGET_SECS="${FAST_TEST_BUDGET_SECS:-5400}"
case "$BUDGET_SECS" in
  ''|*[!0-9]*|0|0[0-9]*)
    echo "── warning: FAST_TEST_BUDGET_SECS='$BUDGET_SECS' 不是正整数，回落 5400" >&2
    BUDGET_SECS=5400 ;;
esac
PER_TEST_TIMEOUT_MS="${FAST_TEST_PER_TEST_TIMEOUT_MS:-30000}"
case "$PER_TEST_TIMEOUT_MS" in
  ''|*[!0-9]*|0|0[0-9]*)
    echo "── warning: FAST_TEST_PER_TEST_TIMEOUT_MS='$PER_TEST_TIMEOUT_MS' 不是正整数，回落 30000" >&2
    PER_TEST_TIMEOUT_MS=30000 ;;
esac

# ── 路径解析：--worktree/--log-dir 相对路径按调用方 cwd 转绝对（R4）；必须在
#    任何 cd 之前做，清单文件同样按调用方 cwd 解释。────────────────────────────
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORKTREE="$ROOT"
if [ -n "$WORKTREE_ARG" ]; then
  case "$WORKTREE_ARG" in
    /*) WORKTREE="$WORKTREE_ARG" ;;
    *) WORKTREE="$PWD/$WORKTREE_ARG" ;;
  esac
fi
if [ ! -d "$WORKTREE" ]; then
  echo "!! --worktree 目录不存在：$WORKTREE" >&2
  exit 2
fi
if [ -n "$LOGDIR_ARG" ]; then
  case "$LOGDIR_ARG" in
    /*) LOG_DIR="$LOGDIR_ARG" ;;
    *) LOG_DIR="$PWD/$LOGDIR_ARG" ;;
  esac
  mkdir -p "$LOG_DIR" 2>/dev/null || { echo "!! --log-dir 无法创建：$LOG_DIR" >&2; exit 2; }
else
  LOG_DIR="$(mktemp -d "${TMPDIR:-/tmp}/poo595-perfile.XXXXXX" 2>/dev/null)" \
    || LOG_DIR="$(mktemp -d /tmp/poo595-perfile.XXXXXX)" \
    || { echo "!! 无法创建日志目录（TMPDIR 与 /tmp 均不可写）" >&2; exit 2; }
fi

# ── 清单读取与校验：空行跳过、./ 前缀剥掉、绝对路径或含 .. 拒绝（exit 2）、
#    重复保留首次出现；空清单=红（失效显性，exit 1，R1）。──────────────────────
declare -A SEEN=()
FILES=()
if [ "$LIST_SRC" = "-" ]; then
  MANIFEST_PATH="$LOG_DIR/manifest.txt"
  cat > "$MANIFEST_PATH"
else
  case "$LIST_SRC" in
    /*) MANIFEST_PATH="$LIST_SRC" ;;
    *) MANIFEST_PATH="$PWD/$LIST_SRC" ;;
  esac
  if [ ! -f "$MANIFEST_PATH" ]; then
    echo "!! --list 文件不存在：$MANIFEST_PATH" >&2
    exit 2
  fi
fi
while IFS= read -r entry || [ -n "$entry" ]; do
  entry="${entry%$'\r'}"
  [ -n "$entry" ] || continue
  case "$entry" in
    ./*) entry="${entry#./}" ;;
  esac
  case "$entry" in
    /*|*..*)
      echo "!! 清单条目必须是仓库相对路径（不得以 / 开头或含 ..）：$entry" >&2
      exit 2 ;;
  esac
  if [ -n "${SEEN[$entry]+x}" ]; then continue; fi
  SEEN[$entry]=1
  FILES+=("$entry")
done < "$MANIFEST_PATH"

TOTAL="${#FILES[@]}"
echo "── per-file: $TOTAL 文件 | jobs=$JOBS | timeout=${TIMEOUT_SECS}s | budget=${BUDGET_SECS}s | per-test-timeout=${PER_TEST_TIMEOUT_MS}ms | test-bin=$TEST_BIN"
if [ "$TOTAL" -eq 0 ]; then
  echo "!! 清单为空——空清单是红（失效显性），不按绿处理（POO-595 R1）" >&2
  exit 1
fi

T0="$EPOCHREALTIME"
PGID_DIR="$LOG_DIR/pgid"
MARK_DIR="$LOG_DIR/marks"
RAW_DIR="$LOG_DIR/results.raw"
FILES_DIR="$LOG_DIR/files"
BUDGET_HIT="$LOG_DIR/budget.hit"
mkdir -p "$PGID_DIR" "$MARK_DIR" "$RAW_DIR" "$FILES_DIR"
# 同一 --log-dir 复用（指纹桶内固定路径）时清掉上一轮的逐文件结果：旧 raw/.retry
# 残留会把本轮已转绿的文件按旧 retry 记录标回 failed（2026-12-29 GATE-13 实证）。
# 每次调用都是一轮全新运行，没有断点续跑语义。
rm -f "$RAW_DIR"/* "$LOG_DIR/results.tsv" "$LOG_DIR/results.tsv.partial" "$LOG_DIR/residual.txt" 2>/dev/null || true
cd "$WORKTREE" || { echo "!! 无法进入 worktree：$WORKTREE" >&2; exit 2; }

# 进程组看门狗正文——与 scripts/run-isolated-tests.sh 逐字一致（PFR-08 防漂移）。
WATCHDOG_SH='sleep "$1"
: > "$2"
kill -TERM "-$3" 2>/dev/null
sleep 10
kill -KILL "-$3" 2>/dev/null'

current_pid=
current_wpid=
budget_wpid=
budget_hit=0
WORKER_PIDS=()

# 组杀唯一入口：pid 必须是纯数字且 >1，否则拒绝并告警。kill -1 = 向本用户全部进程
# 发信号（2026-12-29 事故），所有 kill -SIG -"$var" 一律经此函数，不许裸写。
kill_group() {
  local sig="$1" pgid="$2"
  case "$pgid" in
    ''|*[!0-9]*) echo "── kill_group: 非法 pgid [$pgid]，拒绝" >&2; return 1 ;;
  esac
  if [ "$pgid" -le 1 ]; then
    echo "── kill_group: pgid=$pgid ≤1，拒绝（防全域信号）" >&2
    return 1
  fi
  kill -"$sig" -"$pgid" 2>/dev/null
}

# 按登记表清组：只杀登记过的 pgid，任何地方不许 pkill bun / pkill sleep（交接清单）。
# 登记表文件名是 seq（1,2,3…），pgid 写在文件【内容】里——必须读内容，绝不能把文件名
# 当 pgid：seq=1 时 kill -TERM -1 会向本用户全部进程发信号（2026-12-29 事故根因）。
# kill 前再校验：纯数字且 >1，否则跳过并告警，任何情况下都不许出现 kill -1。
registry_pgids() {
  local f g
  for f in "$PGID_DIR"/*; do
    [ -f "$f" ] || continue
    g="$(head -n 1 "$f" 2>/dev/null | tr -d '[:space:]')"
    case "$g" in
      ''|*[!0-9]*) echo "── sweep_registry: 登记表 $(basename "$f") 内容非法 [$g]，跳过" >&2; continue ;;
    esac
    if [ "$g" -le 1 ]; then
      echo "── sweep_registry: 登记表 $(basename "$f") pgid=$g ≤1，拒绝 kill（防全域信号）" >&2
      continue
    fi
    printf '%s\n' "$g"
  done
}

sweep_registry() {
  local g
  for g in $(registry_pgids); do
    kill_group TERM "$g" || true
  done
  sleep 1
  for g in $(registry_pgids); do
    kill_group KILL "$g" || true
  done
  rm -rf "$PGID_DIR" "$MARK_DIR"
}

write_results_tsv() {
  local out="$LOG_DIR/results.tsv.partial"
  {
    printf '# seq\tpath\tfinal\tattempts\tfirst\tlast\n'
    local s=0 f st ex secs first last final attempts
    for f in "${FILES[@]:-}"; do
      s=$((s + 1))
      final="notrun"; attempts=0; first="notrun/-/-"; last="notrun/-/-"
      if [ -s "$RAW_DIR/$s" ]; then
        IFS=$'\t' read -r st ex secs < "$RAW_DIR/$s"
        first="$st/$ex/$secs"
        final="$st"; attempts=1; last="$first"
      fi
      if [ -s "$RAW_DIR/$s.retry" ]; then
        IFS=$'\t' read -r st ex secs < "$RAW_DIR/$s.retry"
        last="$st/$ex/$secs"
        final="$st"; attempts=2
      fi
      printf '%s\t%s\t%s\t%s\t%s\t%s\n' "$s" "$f" "$final" "$attempts" "$first" "$last"
    done
  } > "$out"
  mv -f "$out" "$LOG_DIR/results.tsv"
}

print_summary_block() {
  SUM_OK=0; SUM_RETRY_OK=0; SUM_FAILED=0; SUM_TIMEOUT=0; SUM_NOTRUN=0
  local line_seq line_path line_final line_attempts line_first line_last
  while IFS=$'\t' read -r line_seq line_path line_final line_attempts line_first line_last; do
    case "$line_seq" in '#'*) continue ;; esac
    [ -n "$line_seq" ] || continue
    case "$line_final" in
      ok)
        if [ "$line_attempts" -eq 2 ]; then SUM_RETRY_OK=$((SUM_RETRY_OK + 1)); else SUM_OK=$((SUM_OK + 1)); fi ;;
      failed) SUM_FAILED=$((SUM_FAILED + 1)) ;;
      timeout) SUM_TIMEOUT=$((SUM_TIMEOUT + 1)) ;;
      *) SUM_NOTRUN=$((SUM_NOTRUN + 1)) ;;
    esac
  done < "$LOG_DIR/results.tsv"
  local wall
  wall="$(awk -v s="$T0" -v e="$EPOCHREALTIME" 'BEGIN { printf "%.2f", e - s }')"
  local summary
  summary="── per-file summary: $TOTAL 文件 | ok $SUM_OK | 重试后通过 $SUM_RETRY_OK | FAILED $SUM_FAILED | TIMEOUT $SUM_TIMEOUT | 未执行 $SUM_NOTRUN | jobs=$JOBS | wall=${wall}s"
  [ "$budget_hit" -eq 1 ] && summary="$summary | 预算超限 ${BUDGET_SECS}s"
  echo "$summary"
  if [ "$SUM_RETRY_OK" -gt 0 ]; then
    echo "── 重试后通过:"
    awk -F'\t' '$1 !~ /^#/ && $3 == "ok" && $4 == 2 { print "  " $2 " first=" $5 " last=" $6 }' "$LOG_DIR/results.tsv"
  fi
  if [ "$SUM_FAILED" -gt 0 ]; then
    echo "── FAILED:"
    awk -F'\t' '$1 !~ /^#/ && $3 == "failed" { print "  " $2 " first=" $5 " last=" $6 }' "$LOG_DIR/results.tsv"
  fi
  if [ "$SUM_TIMEOUT" -gt 0 ]; then
    echo "── TIMEOUT:"
    awk -F'\t' '$1 !~ /^#/ && $3 == "timeout" { print "  " $2 " first=" $5 " last=" $6 }' "$LOG_DIR/results.tsv"
  fi
  if [ "$SUM_NOTRUN" -gt 0 ]; then
    echo "── 未执行:"
    awk -F'\t' '$1 !~ /^#/ && $3 == "notrun" { print "  " $2 }' "$LOG_DIR/results.tsv"
  fi
  if [ -f "$LOG_DIR/residual.txt" ]; then
    echo "── RESIDUAL:"
    while IFS= read -r r; do echo "  $r"; done < "$LOG_DIR/residual.txt"
  fi
  echo "── slowest:"
  awk -F'\t' '$1 !~ /^#/ && $3 != "notrun" { split($6, b, "/"); print b[3], $2 }' "$LOG_DIR/results.tsv" \
    | sort -gr | head -n 5 | while IFS= read -r row; do
      echo "  $(printf '%s' "$row" | cut -d' ' -f1)s $(printf '%s' "$row" | cut -d' ' -f2-)"
    done
  echo "── per-file logs: $LOG_DIR"
}

print_red_tails() {
  local printed=0 line_seq line_path line_final line_attempts line_first line_last
  while IFS=$'\t' read -r line_seq line_path line_final line_attempts line_first line_last; do
    case "$line_seq" in '#'*) continue ;; esac
    case "$line_final" in
      failed|timeout) ;;
      *) continue ;;
    esac
    [ "$printed" -lt 10 ] || break
    echo "──── 红文件末尾 200 行：$line_path ────"
    tail -n 200 "$FILES_DIR/$line_seq-$(basename "$line_path").log" 2>/dev/null || true
    printed=$((printed + 1))
  done < "$LOG_DIR/results.tsv"
}

# 中断共同收尾：清预算看门狗、TERM worker 子 shell、按登记表清组、写已有部分结果。
interrupt_cleanup() {
  if [ -n "$budget_wpid" ]; then
    kill_group TERM "$budget_wpid" || true
    wait "$budget_wpid" 2>/dev/null || true
  fi
  local w
  for w in "${WORKER_PIDS[@]:-}"; do
    [ -n "$w" ] && kill -TERM "$w" 2>/dev/null
  done
  sweep_registry
  write_results_tsv
}

on_signal() {
  local code="$1"
  if [ -f "$BUDGET_HIT" ]; then
    budget_hit=1
    interrupt_cleanup
    print_summary_block
    exit 1
  fi
  interrupt_cleanup
  echo "── per-file: 收到信号中断（exit ${code}），已有部分结果已写 $LOG_DIR/results.tsv" >&2
  exit "$code"
}
trap 'on_signal 130' INT
trap 'on_signal 143' TERM
trap 'on_signal 129' HUP

# 预算看门狗（R2）：sleep 到期 → 落 budget.hit → TERM 主进程；TERM trap 查
# budget.hit 定退出码（预算→1，外部信号→130/143/129）。独立进程组，正常路径
# 与两条中断路径都整组 TERM 收走，不留孤儿 sleep。
perl -e 'setpgrp(0, 0); exec @ARGV' -- \
  bash -c 'sleep "$1"; : > "$2"; kill -TERM "$3"' \
  budget-watchdog "$BUDGET_SECS" "$BUDGET_HIT" "$$" &
budget_wpid=$!

# run_one <file> <seq> [retry]：单文件一轮。全局输出 RUN_STATUS/RUN_EXIT/
# RUN_SECS/RUN_ACROSS。worker 子 shell 与 owner 重试共用（owner 用 current_pid
# 模型，trap 经由它处理重试阶段在跑的 bun）。
run_one() {
  local test_file="$1" seq="$2" is_retry="${3:-}"
  local logf="$FILES_DIR/$seq-$(basename "$test_file").log"
  if [ -n "$is_retry" ]; then
    printf '\n──── retry（POO-595 串行重跑一次）────\n' >> "$logf"
  fi
  local t0="$EPOCHREALTIME"
  # stdin 一律 /dev/null：worker 自己的 stdin 是配对清单流（herestring），测试
  # 子进程若继承并读取（CLI/驱动交互类测试会读），会把 worker 还没消费的配对行
  # 吃掉——被吃文件的循环静默跳过、整段「未执行」（2026-12-29 GT-RN-05 实证：
  # 1187 文件被啃走 393 个）。测试永不读真实 stdin。
  perl -e 'setpgrp(0, 0); exec @ARGV' -- \
    "${TEST_BIN_CMD[@]}" test --isolate --timeout="$PER_TEST_TIMEOUT_MS" "$test_file" < /dev/null >> "$logf" 2>&1 &
  local pid=$!
  # 登记表：pgid 启动后立刻登记、结束后立刻注销（交接清单）。perl setpgrp 后
  # exec，pgid == pid。
  printf '%s\n' "$pid" > "$PGID_DIR/$seq"
  current_pid="$pid"
  local mark="$MARK_DIR/t.$pid"
  perl -e 'setpgrp(0, 0); exec @ARGV' -- sh -c "$WATCHDOG_SH" \
    watchdog "$TIMEOUT_SECS" "$mark" "$pid" &
  local wpid=$!
  printf '%s\n' "$wpid" > "$PGID_DIR/$seq.wd"
  current_wpid="$wpid"
  # Barrier（照抄先例）：组杀绝不在看门狗成为组长前发出；有界，perl 挂了也不卡。
  local n=0
  until kill -0 -"$wpid" 2>/dev/null || ! kill -0 "$wpid" 2>/dev/null || [ "$n" -ge 100000 ]; do
    n=$((n + 1))
  done
  wait "$pid"
  local rc=$?
  current_pid=
  current_wpid=
  # 正常路径：TERM 看门狗整组——sleeper 随 monitor 一起走，不留孤儿 sleep。
  kill_group TERM "$wpid"
  wait "$wpid" 2>/dev/null
  rm -f "$PGID_DIR/$seq" "$PGID_DIR/$seq.wd"
  local t1="$EPOCHREALTIME"
  RUN_SECS="$(awk -v s="$t0" -v e="$t1" 'BEGIN { printf "%.2f", e - s }')"
  RUN_ACROSS=""
  RUN_EXIT="$rc"
  RUN_STATUS="failed"
  if [ "$rc" -eq 0 ]; then
    RUN_STATUS="ok"
  elif [ -f "$mark" ]; then
    rm -f "$mark"
    sleep 1
    # 看门狗已开火：bun 组里还活着的（TERM 不理的孙进程）无条件组 KILL；
    # 残留核对按精确 PID——KILL 前 pgrep -g 快照，KILL 后等 2s 逐个 kill -0，
    # 仍存活打一行 RESIDUAL（只记录，不跨组杀，§4.3）。
    local pids_before p psline
    pids_before="$(pgrep -g "$pid" 2>/dev/null || true)"
    kill_group KILL "$pid"
    sleep 2
    for p in $pids_before; do
      if kill -0 "$p" 2>/dev/null; then
        psline="$(ps -o command= -p "$p" 2>/dev/null | cut -c1-160)"
        echo "── RESIDUAL: pgid=$pid pid=$p $psline"
        printf 'pgid=%s pid=%s %s\n' "$pid" "$p" "$psline" >> "$LOG_DIR/residual.txt"
      fi
    done
    RUN_STATUS="timeout"
  fi
  if [ "$RUN_STATUS" != "timeout" ]; then
    # 守恒检查：bun 对单条清单路径报 across N file(s) 且 N≠1 → 条目被当过滤器
    # 跑了多个文件，该文件记 failed 加注（§4.5）。
    local across_n
    across_n="$(grep -oE 'across [0-9]+ files?' "$logf" 2>/dev/null | tail -n 1 | grep -oE '[0-9]+' || true)"
    if [ -n "$across_n" ] && [ "$across_n" -ne 1 ]; then
      RUN_STATUS="failed"
      RUN_ACROSS="$across_n"
      echo "── across=${across_n}：bun 对单条清单路径跑了 $across_n 个文件（条目被当过滤器），按 failed 记录" >> "$logf"
    fi
  fi
  local retry_tag="" across_note=""
  [ -n "$is_retry" ] && retry_tag="retry "
  [ -n "$RUN_ACROSS" ] && across_note="（across=${RUN_ACROSS}）"
  echo "── [$seq/$TOTAL] ${retry_tag}${RUN_STATUS} ${RUN_SECS}s $test_file$across_note"
  [ "$RUN_STATUS" = "ok" ] && return 0
  return 1
}

# run_worker <w> <"seq|file"多行串>：worker 子 shell。数组改动传不回 owner——
# 结果一律落文件（交接清单）。
run_worker() {
  local w="$1" chunk="$2"
  local pair seq file
  while IFS= read -r pair; do
    [ -n "$pair" ] || continue
    seq="${pair%%|*}"
    file="${pair#*|}"
    run_one "$file" "$seq" || true
    printf '%s\t%s\t%s\n' "$RUN_STATUS" "$RUN_EXIT" "$RUN_SECS" > "$RAW_DIR/$seq"
  done <<< "$chunk"
}

# ── 静态分片（§4.2）：清单按行号 1 起，每 10 个文件一块，第 k 块归 worker
#    k mod JOBS。同目录相邻文件仍在同一 worker 串行；轮转平衡尾部慢文件。──────
SHARDS=()
w=0
while [ "$w" -lt "$JOBS" ]; do SHARDS+=(""); w=$((w + 1)); done
block=0
seq=0
for file in "${FILES[@]}"; do
  seq=$((seq + 1))
  if [ $((seq % 10)) -eq 1 ]; then block=$((block + 1)); fi
  w=$((block % JOBS))
  SHARDS[$w]="${SHARDS[$w]}${seq}|${file}"$'\n'
done

w=0
while [ "$w" -lt "$JOBS" ]; do
  run_worker "$w" "${SHARDS[$w]}" &
  WORKER_PIDS+=("$!")
  w=$((w + 1))
done

i=0
for wpid in "${WORKER_PIDS[@]}"; do
  wait "$wpid"
  wrc=$?
  if [ "$wrc" -ne 0 ]; then
    echo "── worker $i 异常退出（exit ${wrc}）——该分片未跑完的文件按未执行记录（失效显性）" >&2
  fi
  i=$((i + 1))
done

# ── 串行重试（§4.4）：首跑非 ok（failed/timeout）的文件由 owner 串行重跑一次，
#    超时相同；最终状态以最后一次为准；notrun 不重试。──────────────────────────
seq=0
for file in "${FILES[@]}"; do
  seq=$((seq + 1))
  [ -f "$RAW_DIR/$seq" ] || continue
  IFS=$'\t' read -r st exit_code secs < "$RAW_DIR/$seq"
  [ "$st" = "ok" ] && continue
  run_one "$file" "$seq" retry || true
  printf '%s\t%s\t%s\n' "$RUN_STATUS" "$RUN_EXIT" "$RUN_SECS" > "$RAW_DIR/$seq.retry"
done


# 汇总块：统计行 + 各分类块（无内容不打印）；计数值落全局供退出码判定。
SUM_OK=0; SUM_RETRY_OK=0; SUM_FAILED=0; SUM_TIMEOUT=0; SUM_NOTRUN=0

# 红文件尾巴（R8）：只附失败清单前 10 条的末尾 200 行，在汇总块前输出。

write_results_tsv

# 正常路径收尾：清预算看门狗（R2）、登记表残余清一遍（§4.3）、汇总、退出码。
if [ -n "$budget_wpid" ]; then
  kill_group TERM "$budget_wpid"
  wait "$budget_wpid" 2>/dev/null
fi
if [ -f "$BUDGET_HIT" ]; then
  budget_hit=1
fi
sweep_registry
print_red_tails
print_summary_block
rm -f "$BUDGET_HIT"

# 退出码：0=重试后全绿；1=有文件仍红/执行数不足/预算超限/清单为空。
if [ "$budget_hit" -eq 1 ] || [ "$SUM_FAILED" -gt 0 ] || [ "$SUM_TIMEOUT" -gt 0 ] || [ "$SUM_NOTRUN" -gt 0 ]; then
  exit 1
fi
exit 0
