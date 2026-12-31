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
#   lane 3 — fast unit sweep, one process per file (POO-595; journeys + heavy
#            files excluded)
#
# The heavy-file list lives in scripts/test-lane-heavy.txt (one repo path per
# line); lane 3 excludes each entry via a SHORT glob (`**/<basename>*` — bun's
# path-ignore-patterns do not match full-filename globs, verified in
# POO-344). Any lane failing fails the whole run. A watchdog per lane kills a
# wedged lane with SIGKILL after its budget, so a hang fails loudly instead of
# silently freezing the entry (POO-344's original symptom).
#
# POO-494 — 门禁分层与结果复用：泳道结果与全量日志缓存进
# <worktree>/.gate-cache/<指纹>/（指纹 = 被测树内容寻址：临时索引 add -A 后
# write-tree 的内容树哈希 + bun.lock 内容；同内容同指纹，HEAD 变化不换指纹，
# 见 scripts/gate-cache.ts）。默认语义不变：新指纹三个泳道各跑一次全量（下面的
# 泳道命令、看门狗、分块重试零改动）；同指纹重跑时绿泳道跳过、红泳道重跑
# （只补红）；指纹变化全重跑。指纹不可用或缓存目录不可写时缓存层整体禁用——
# 三泳道全跑、日志落 mktemp，绝不退化成「全跳」。每泳道完整日志落盘
# lane-<name>.log，三个泳道日志串接成一次运行的完整日志 lanes-run-*.log，末行
# 回传四字段汇总（总结论 / 泳道绿数 / 失败清单 / 日志路径），全文日志不进上下文。
# .gate-cache 只保留最近 $GATE_CACHE_KEEP 份指纹桶。POO_LANE_TEST_BIN 仅供测试
# 替换泳道 `bun test` 解释器（必须绝对路径），正常使用不要设置。
#
# POO-628 平台守卫（POO-621 r3/r3.1）：CNB 升测试主力后，非 darwin 平台（Linux）
# 从 LANE3_FILES 与 heavy 清单剔除 scripts/test-lane-darwin-only.txt 清单内的
# darwin-only 文件（逐文件归因见清单头注），剔除时打印可见标记行（含清单 blob，
# 轮次记录与构建日志互证）；darwin 平台零变化（守卫路径整个不生效）。
# journeys 泳道不进守卫（首跑绿；日后红了在测试层加平台 skip）。
# 过滤逻辑本体＝scripts/test-lane-platform-guard.sh（纯函数面，钉测见
# scripts/__tests__/test-lane-platform-guard.test.ts）。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

HEAVY_MANIFEST="scripts/test-lane-heavy.txt"
INTEGRATION_MANIFEST="scripts/test-lane-integration.txt"
DARWIN_ONLY_MANIFEST="scripts/test-lane-darwin-only.txt"
GUARD_SCRIPT="scripts/test-lane-platform-guard.sh"

# 平台判定（仓内先例＝release-gate.sh 的 `uname -s`＝Darwin）：只有 darwin 不过滤。
IS_DARWIN=0
[ "$(uname -s)" = "Darwin" ] && IS_DARWIN=1
# 清单 blob（POO-621 r3.2）：被测树内清单对象哈希，进标记行与双轨轮次记录；
# --verify 防回显（清单未提交进 HEAD 时拿不到＝空串，与守卫脚本同口径）。
GUARD_BLOB=""
if git rev-parse --verify "HEAD:${DARWIN_ONLY_MANIFEST}" >/dev/null 2>&1; then
  GUARD_BLOB="$(git rev-parse --verify "HEAD:${DARWIN_ONLY_MANIFEST}")"
fi
# 非 darwin 平台解析一次守卫清单条目（heavy 两处循环与 LANE3 过滤共用；darwin 平台不解析）。
DARWIN_ENTRIES=""
if [ "$IS_DARWIN" -ne 1 ] && [ -f "$DARWIN_ONLY_MANIFEST" ]; then
  DARWIN_ENTRIES="$(bash "$GUARD_SCRIPT" entries "$DARWIN_ONLY_MANIFEST" 2>/dev/null || true)"
fi

# POO-494 指纹缓存层：缓存目录按被测树内容指纹隔离（同内容同指纹，见
# scripts/gate-cache.ts）。指纹不可用（git 失败/空/非法格式）或缓存目录不可写时，
# 缓存层整体禁用（fail-open）：三泳道全跑、日志落 mktemp 临时目录、不读写缓存桶——
# 缓存层任何故障必须退化为「全跑」，绝不退化成「全跳」，也不落共享桶。
CACHE_ENABLED=1
FINGERPRINT="$(bun "$ROOT/scripts/gate-cache.ts" fingerprint --worktree "$ROOT" 2>/dev/null)" || true
case "$FINGERPRINT" in
  [0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]) ;;
  *) CACHE_ENABLED=0 ;;
esac
if [ "$CACHE_ENABLED" -eq 1 ]; then
  CACHE_DIR="$ROOT/.gate-cache/$FINGERPRINT"
  if ! mkdir -p "$CACHE_DIR" 2>/dev/null; then
    CACHE_ENABLED=0
    CACHE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/poo494-lanes.XXXXXX" 2>/dev/null)" \
      || CACHE_DIR="$(mktemp -d /tmp/poo494-lanes.XXXXXX 2>/dev/null)" \
      || CACHE_DIR=""
    echo "── gate-cache: 缓存目录不可写，缓存层禁用（三泳道全跑），日志落 ${CACHE_DIR:-（不可落盘，仅回显）}"
  fi
else
  CACHE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/poo494-lanes.XXXXXX" 2>/dev/null)" \
    || CACHE_DIR="$(mktemp -d /tmp/poo494-lanes.XXXXXX 2>/dev/null)" \
    || CACHE_DIR=""
  echo "── gate-cache: 指纹不可用（git 失败或空/非法指纹），缓存层禁用（三泳道全跑），日志落 ${CACHE_DIR:-（不可落盘，仅回显）}"
fi
# 禁用分支的日志目录是 mktemp 一次性目录：登记清扫历史残留，防临时目录无界
# 堆积。只清 24h 前的同模板目录（mtime 保护——绝不动本次与并发运行中的目录），
# 本次目录照常保留：汇总行的「日志=<路径>」承诺必须真实存在。缓存桶目录（指纹
# 形状名）不匹配本模板，不受影响。
if [ "$CACHE_ENABLED" -eq 0 ]; then
  # POO-634：扫描根必须先解析成物理路径。mktemp 落盘跟随符号链接（/tmp→/private/tmp
  # 下照常落盘），而 BSD find 对符号链接根不遍历——2026-12-30 wow2 实证：以 /tmp 为根
  # `-maxdepth 1` 只回根自身、不下降到子项（加了 -name 过滤后输出为空），`pwd -P`
  # 后同名目录可见，红门禁窗口的 poo494-lanes 泄漏桶因此永不清扫。mktemp 与 find
  # 两侧必须统一到同一物理路径；cd 失败回退原值（清扫本来就有 `|| true` 容错，
  # 回退不比现状更差）。
  TMP_SCAN="${TMPDIR:-/tmp}"
  if [ -L "$TMP_SCAN" ]; then
    TMP_SCAN="$(cd "$TMP_SCAN" 2>/dev/null && pwd -P)" || TMP_SCAN="${TMPDIR:-/tmp}"
  fi
  find "$TMP_SCAN" -maxdepth 1 -name 'poo494-lanes.*' -type d -mtime +0 \
    -exec rm -rf {} + 2>/dev/null || true
fi

# 泳道 bun 解释器（默认 bun；POO_LANE_TEST_BIN 仅供测试驱动替换，必须绝对路径，
# 拒绝相对名——裸名会走 PATH 解析，谁都能往 PATH 里塞一个假 bun 劫持泳道结果）。
LANE_BUN=(bun)
if [ -n "${POO_LANE_TEST_BIN:-}" ]; then
  case "$POO_LANE_TEST_BIN" in
    /*)
      read -r -a LANE_BUN <<< "$POO_LANE_TEST_BIN"
      echo "── POO_LANE_TEST_BIN 已覆盖泳道解释器：${POO_LANE_TEST_BIN}（仅供测试驱动，正常使用不要设置）"
      ;;
    *)
      echo "!! POO_LANE_TEST_BIN 必须是绝对路径，收到：$POO_LANE_TEST_BIN" >&2
      echo "!! 拒绝相对名（会走 PATH 解析，可能跑进别人的假解释器）。请传绝对路径或unset。" >&2
      exit 2
      ;;
  esac
fi

# gate_decide <lane>：设置 gate_decision=skip|run 与 gate_cached_log（skip 时
# 指向缓存绿泳道的完整日志）。缓存层禁用/故障一律按 run 处理。
gate_decision="run"
gate_cached_log=""
gate_decide() {
  gate_decision="run"
  gate_cached_log=""
  [ "$CACHE_ENABLED" -eq 1 ] || return 0
  local out
  out="$(bun "$ROOT/scripts/gate-cache.ts" decide --lane "$1" \
    --fingerprint "$FINGERPRINT" --worktree "$ROOT" 2>/dev/null || true)"
  if [ "${out#skip }" != "$out" ]; then
    gate_decision="skip"
    gate_cached_log="${out#skip }"
  fi
}

# gate_record <lane> <green|red> <logPath>：写泳道结果 JSON（失败不阻断运行）。
# 缓存层禁用时 no-op（临时目录里的记录没有复用意义）。
gate_record() {
  [ "$CACHE_ENABLED" -eq 1 ] || return 0
  bun "$ROOT/scripts/gate-cache.ts" record --lane "$1" --status "$2" --log "$3" \
    --fingerprint "$FINGERPRINT" --worktree "$ROOT" >/dev/null 2>&1 || true
}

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
    # POO-628 平台守卫：非 darwin 平台剔除清单内文件（darwin 零变化——整段不进）。
    if [ -n "$DARWIN_ENTRIES" ] && printf '%s\n' "$DARWIN_ENTRIES" | grep -qxF "$f"; then
      continue
    fi
    HEAVY_BASENAMES+=("$(basename "$f")*")
    [ -f "$f" ] || echo "  note: heavy file not on disk: $f"
  done < "$HEAVY_MANIFEST"
fi

# Lane 3 的排除不依赖 bun 的 ignore 通配（全文件名 glob 不可靠、多模式组合行为
# 不一致，均经 POO-344 实测）：改用 git ls-files 显式文件清单——从跟踪的 *.test.ts
# 与 *.test.tsx（POO-417：渲染层用例收编进标准门禁）里剔除 journeys 目录、
# 重集成清单与 sdk（示例测试另有前置构建），显式列表没有通配语义问题。
# ignore 通配保留作 belt-and-braces（生成物目录）。
LANE3_FILES="$(git ls-files '*.test.ts' '*.test.tsx' \
  | grep -v -F -f <(printf '%s\n' \
      'apps/electron/e2e/live-admin/journeys/' \
      $(grep -v '^#' "$HEAVY_MANIFEST") \
      $(grep -v '^#' "$INTEGRATION_MANIFEST")) \
  | grep -v '^packages/sdk/')"

# POO-628 平台守卫（sweep 面）：非 darwin 平台从 LANE3_FILES 剔除 darwin-only
# 清单内文件；darwin 平台零变化。过滤用守卫脚本的纯函数面（-F -x 精确整行，
# 无通配语义）。可见标记行（跳过数＋清单 blob）由守卫脚本走 stderr 打印
# （评审 P3：本脚本不再重复打一条）；顶层 stderr 由调用方（release-gate /
# GHA step 的 `2>&1 | tee`）捕获进泳道日志，stdout 捕获进 LANE3_FILES 互不污染。
if [ -n "$DARWIN_ENTRIES" ]; then
  LANE3_FILES="$(printf '%s\n' "$LANE3_FILES" \
    | bash "$GUARD_SCRIPT" filter "$(uname -s)" "$DARWIN_ONLY_MANIFEST" || true)"
fi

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
green_lanes=0
failed_lanes=()
lane_state_journeys=notrun
lane_state_heavy=notrun
lane_state_sweep=notrun

# ── lane 1: journeys ────────────────────────────────────────────────────────
T_L1="$(date +%s)"
gate_decide journeys
if [ "$gate_decision" = "skip" ]; then
  echo "── lane: journeys (sequential isolate) → SKIPPED (cached green, log: $gate_cached_log)"
  lane_state_journeys="skipped(cached green)"
  green_lanes=$((green_lanes+1))
else
  if run_lane "journeys (sequential isolate)" 600 \
      "${LANE_BUN[@]}" test --isolate --timeout=15000 apps/electron/e2e/live-admin/journeys/ \
      > >(tee "$CACHE_DIR/lane-journeys.log") 2>&1; then
    gate_record journeys green "$CACHE_DIR/lane-journeys.log"
    lane_state_journeys=green
    green_lanes=$((green_lanes+1))
  else
    gate_record journeys red "$CACHE_DIR/lane-journeys.log"
    lane_state_journeys=red
    failed_lanes+=("journeys")
    fail=1
  fi
fi
JOURNEYS_SECS=$(( $(date +%s) - T_L1 ))

# ── lane 2: heavy integration ──────────────────────────────────────────────
T_L2="$(date +%s)"
if [ "$fail" -eq 0 ] && [ "${#HEAVY_BASENAMES[@]}" -gt 0 ]; then
  gate_decide heavy
  if [ "$gate_decision" = "skip" ]; then
    echo "── lane: heavy integration (sequential, 60s per test; ${#HEAVY_BASENAMES[@]} files) → SKIPPED (cached green, log: $gate_cached_log)"
    lane_state_heavy="skipped(cached green)"
    green_lanes=$((green_lanes+1))
  else
    {
      echo "── lane: heavy integration (sequential, 60s per test; ${#HEAVY_BASENAMES[@]} files)"
      heavy_failed=0
      heavy_skipped=0
      while IFS= read -r f; do
        [ -n "$f" ] || continue
        case "$f" in \#*) continue ;; esac
        [ -f "$f" ] || continue
        # POO-628 平台守卫（heavy 面）：非 darwin 平台剔除清单内文件并计数。
        if [ -n "$DARWIN_ENTRIES" ] && printf '%s\n' "$DARWIN_ENTRIES" | grep -qxF "$f"; then
          heavy_skipped=$((heavy_skipped + 1))
          echo "── heavy: 已按平台守卫跳过（darwin-only）: $f"
          continue
        fi
        run_lane "  $f" 300 "${LANE_BUN[@]}" test --timeout=60000 "$f" || heavy_failed=1
      done < "$HEAVY_MANIFEST"
      if [ "$heavy_skipped" -gt 0 ]; then
        echo "── 已按平台守卫跳过 ${heavy_skipped} 个 darwin-only 文件（heavy 清单；清单 blob ${GUARD_BLOB}）"
      fi
    } > >(tee "$CACHE_DIR/lane-heavy.log") 2>&1
    if [ "${heavy_failed:-0}" -eq 0 ]; then
      gate_record heavy green "$CACHE_DIR/lane-heavy.log"
      lane_state_heavy=green
      green_lanes=$((green_lanes+1))
    else
      gate_record heavy red "$CACHE_DIR/lane-heavy.log"
      lane_state_heavy=red
      failed_lanes+=("heavy")
      fail=1
    fi
  fi
fi
HEAVY_SECS=$(( $(date +%s) - T_L2 ))

# 每文件独立 sweep（POO-595）：50 文件同进程分块（POO-344）在负载下随机崩溃、块内
# 互相污染（12-25~28 日志 33 次块级被杀；同块三连各 45 分钟被杀、同日 8 秒通过的
# 实录）→ 每文件独立进程，配单文件计时（FAST_TEST_TIMEOUT_SECS，默认 180s）、固定
# 并发 3 与串行重试一次；超时/失败清单如实落 results.tsv。解释器靠环境继承
# POO_LANE_TEST_BIN（相对名由执行器拒绝；不得把 LANE_BUN 缺省值显式传下去）。
# 空清单=红（失效显性，POO-595 R1）：git ls-files 失败不再是偶然的假绿。
SWEEP_EXECUTOR_RC=0
T_L3="$(date +%s)"
gate_decide sweep
if [ "$gate_decision" = "skip" ]; then
  echo "── lane: fast unit sweep → SKIPPED (cached green, log: $gate_cached_log)"
  lane_state_sweep="skipped(cached green)"
  green_lanes=$((green_lanes+1))
else
  {
    # POO-621 评审采纳项（POO-622 落地）：sweep 前置断言——清单非空＋bash≥4。
    # 空清单（git ls-files 零命中）是门禁坏而非绿：per-file 执行器对空输入零跑静默绿。
    # bash≥4：执行器 run-tests-per-file.sh 用 declare -A，bash 3.2（macOS 系统 bash）
    # 不支持——显式前置拒绝，错误信息行可读，泳道红 fail loud，绝不静默记绿。
    sweep_precondition=0
    if [ -z "$LANE3_FILES" ]; then
      echo "── fast unit sweep ERROR: 文件清单为空（git ls-files 零命中，门禁坏而非绿）"
      sweep_precondition=1
    fi
    if [ "${BASH_VERSINFO[0]:-0}" -lt 4 ]; then
      echo "── fast unit sweep ERROR: bash ${BASH_VERSINFO[0]:-未知} < 4，per-file 执行器的 declare -A 不可用（要求 bash≥4）"
      sweep_precondition=1
    fi
    if [ "$sweep_precondition" -ne 0 ]; then
      false  # 块 rc 非 0 → SWEEP_EXECUTOR_RC 非 0 → 泳道红（走 results.tsv 缺失回落）
    else
      printf '%s\n' "$LANE3_FILES" \
        | bash "$ROOT/scripts/run-tests-per-file.sh" --list - --log-dir "$CACHE_DIR/sweep"
    fi
  } > >(tee "$CACHE_DIR/lane-sweep.log") 2>&1
  SWEEP_EXECUTOR_RC=$?
  if [ "$SWEEP_EXECUTOR_RC" -ne 0 ]; then
    gate_record sweep red "$CACHE_DIR/lane-sweep.log"
    lane_state_sweep=red
    fail=1
    # 失败清单优先取 results.tsv（failed/timeout 前 10 条，分号分隔——不破坏
    # gate-summary 的逗号切分）；tsv 缺失回落「执行器 exit rc」。
    sweep_fail_entry="sweep[执行器 exit $SWEEP_EXECUTOR_RC]"
    if [ -f "$CACHE_DIR/sweep/results.tsv" ]; then
      sweep_detail="$(awk -F'\t' '$1 !~ /^#/ && ($3=="failed" || $3=="timeout") { printf "%s%s", sep, ($3=="timeout" ? $2 "(timeout)" : $2); sep="; " }' "$CACHE_DIR/sweep/results.tsv")"
      if [ -n "$sweep_detail" ]; then
        sweep_n="$(printf '%s' "$sweep_detail" | tr ';' '\n' | grep -c .)"
        sweep_short="$(printf '%s' "$sweep_detail" | cut -d';' -f1-10)"
        sweep_fail_entry="sweep[$sweep_short]"
        [ "$sweep_n" -gt 10 ] && sweep_fail_entry="$sweep_fail_entry …等 $((sweep_n - 10)) 条未列"
      fi
    fi
    failed_lanes+=("$sweep_fail_entry")
  else
    gate_record sweep green "$CACHE_DIR/lane-sweep.log"
    lane_state_sweep=green
    green_lanes=$((green_lanes+1))
  fi
fi
SWEEP_SECS=$(( $(date +%s) - T_L3 ))

# ── POO-494：全量日志落盘 + 四字段汇总 ─────────────────────────────────────
# tee 的管道尾部可能有极短延迟，落盘串接前稍作沉淀再读。
sleep 0.3
if [ -n "$CACHE_DIR" ]; then
  RUN_LOG="$CACHE_DIR/lanes-run-$(date +%Y%m%d-%H%M%S)-$$.log"
  cat "$CACHE_DIR/lane-journeys.log" "$CACHE_DIR/lane-heavy.log" \
    "$CACHE_DIR/lane-sweep.log" > "$RUN_LOG" 2>/dev/null || true
  printf 'lanes: journeys=%s heavy=%s sweep=%s\n' \
    "$lane_state_journeys" "$lane_state_heavy" "$lane_state_sweep" >> "$RUN_LOG"
  LOG_FIELD="$RUN_LOG"
else
  # mktemp 双重回退都失败（TMPDIR 与 /tmp 均不可写）：泳道照跑，汇总行明示日志未落盘。
  RUN_LOG=""
  LOG_FIELD="(日志未落盘：缓存目录与临时目录均不可写)"
fi

if [ "$fail" -ne 0 ]; then
  echo "test lanes: FAILED"
  verdict=red
else
  echo "test lanes: all green (integration lane excluded; run it separately: bun run test:integration)"
  verdict=green
fi
# 耗时行（POO-595）：紧挨四字段行之前；空闲机器全量比旧分块慢超过 300s 时按
# D4 口径回报用户（判据由编排者按两次运行的「耗时」行对比）。
sweep_retry_ok=0
[ -f "$CACHE_DIR/sweep/results.tsv" ] && sweep_retry_ok="$(awk -F'\t' '$1 !~ /^#/ && $3=="ok" && $4==2 { n++ } END { print n+0 }' "$CACHE_DIR/sweep/results.tsv")"
echo "── 耗时: journeys=${JOURNEYS_SECS}s heavy=${HEAVY_SECS}s sweep=${SWEEP_SECS}s 合计=$((JOURNEYS_SECS + HEAVY_SECS + SWEEP_SECS))s | sweep 重试后通过=${sweep_retry_ok}"
SUMMARY_LINE="$(bun "$ROOT/scripts/gate-summary.ts" --verdict "$verdict" \
  --counts "${green_lanes}/3 绿" --counts-key "泳道" \
  --failures "$(IFS=,; echo "${failed_lanes[*]:-}")" --failures-key "失败" \
  --log "$LOG_FIELD")"
echo "$SUMMARY_LINE"
# 缓存目录与临时目录都不可写时 RUN_LOG 为空：不做 `>> ""` 追加（bash 会报
# 「No such file or directory」，汇总行已由 LOG_FIELD 明示日志未落盘）。
[ -n "$RUN_LOG" ] && echo "$SUMMARY_LINE" >> "$RUN_LOG"

# .gate-cache 只保留最近 N 份指纹桶（含本次），淘汰更旧的，防无界增长。
# 只匹配指纹形状的目录名；'directed' 等非指纹条目不动。
# GATE_CACHE_KEEP 钳制 ≥1：0/负数/非数字一律不采纳——0 与非数字（算术展开当 0）
# 都会算出 `tail -n +1` 输出全部桶名 → 全部指纹桶被清空（含本次刚落的桶）；
# 非数字回落默认 10，0/负数钳到 1。
if [ "$CACHE_ENABLED" -eq 1 ]; then
  KEEP="${GATE_CACHE_KEEP:-10}"
  case "$KEEP" in
    ''|*[!0-9]*) KEEP=10 ;;
  esac
  [ "$KEEP" -ge 1 ] || KEEP=1
  ls -1t "$ROOT/.gate-cache" 2>/dev/null \
    | grep -E '^[0-9a-f]{24}$' \
    | tail -n +$((KEEP + 1)) \
    | while IFS= read -r old; do rm -rf "$ROOT/.gate-cache/$old"; done || true
fi

if [ "$fail" -ne 0 ]; then
  exit 1
fi
exit 0
