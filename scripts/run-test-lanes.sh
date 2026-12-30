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
#   lane 3 — fast unit sweep, sequential isolate (journeys + heavy files excluded)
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
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

HEAVY_MANIFEST="scripts/test-lane-heavy.txt"
INTEGRATION_MANIFEST="scripts/test-lane-integration.txt"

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
  find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'poo494-lanes.*' -type d -mtime +0 \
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

# ── lane 2: heavy integration ──────────────────────────────────────────────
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
      while IFS= read -r f; do
        [ -n "$f" ] || continue
        case "$f" in \#*) continue ;; esac
        [ -f "$f" ] || continue
        run_lane "  $f" 300 "${LANE_BUN[@]}" test --timeout=60000 "$f" || heavy_failed=1
      done < "$HEAVY_MANIFEST"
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

# 分块 sweep + 每块重试（POO-344）：整包 sweep 在多租机器上随机 worker 崩溃
# （bun 1.3.14 summary 只报「N error」不落文件名，且崩溃文件逐轮漂移）。切块后
# 崩溃只影响单块；该块重试 2 次。确定性失败两轮重试后仍败照常红——断言语义零改动。
chunk_fail=0
gate_decide sweep
if [ "$gate_decision" = "skip" ]; then
  echo "── lane: fast unit sweep → SKIPPED (cached green, log: $gate_cached_log)"
  lane_state_sweep="skipped(cached green)"
  green_lanes=$((green_lanes+1))
else
  {
    # POO-621 评审采纳项（POO-622 落地）：sweep 前置断言——清单非空＋bash≥4。
    # bash 3.2（macOS 系统 bash）没有 readarray，且空数组展开 ${arr[@]} 在
    # set -u 下是 unbound variable 错误、脚本直接退出 1（bash 3.2 实测）——
    # 失败是 loud 的，但退出因（unbound variable）读不出是门禁坏了。前置断言
    # 把它变成明确的错误信息行：泳道红（fail loud），绝不静默记绿。
    sweep_precondition=0
    if [ -z "$LANE3_FILES" ]; then
      echo "── fast unit sweep ERROR: 文件清单为空（git ls-files 零命中，门禁坏而非绿）"
      sweep_precondition=1
    fi
    if [ "${BASH_VERSINFO[0]:-0}" -lt 4 ]; then
      echo "── fast unit sweep ERROR: bash ${BASH_VERSINFO[0]:-未知} < 4，readarray/空数组分块不可用（bash 3.2 下是 unbound variable 退出 1，要求 bash≥4）"
      sweep_precondition=1
    fi
    if [ "$sweep_precondition" -ne 0 ]; then
      chunk_fail=1
    else
      readarray -t SWEEP_FILES <<< "$LANE3_FILES"
      CHUNK=50
      total=${#SWEEP_FILES[@]}
      chunk_no=0
      for ((start=0; start<total; start+=CHUNK)); do
        chunk_no=$((chunk_no+1))
        chunk=("${SWEEP_FILES[@]:start:CHUNK}")
        ok=0
        for attempt in 1 2 3; do
          if run_lane "sweep chunk $chunk_no ($(( ${#chunk[@]} )) files, attempt $attempt)" 900 \
              "${LANE_BUN[@]}" test --isolate --timeout=30000 "${chunk[@]}"; then
            ok=1; break
          fi
          echo "  chunk $chunk_no attempt $attempt failed → retry"
        done
        [ "$ok" -eq 1 ] || { echo "── chunk $chunk_no FAILED after 3 attempts"; chunk_fail=1; }
      done
    fi
    if [ "$chunk_fail" -ne 0 ]; then
      echo "── fast unit sweep FAILED (precondition or chunks red after retries)"
    fi
  } > >(tee "$CACHE_DIR/lane-sweep.log") 2>&1
  if [ "$chunk_fail" -ne 0 ]; then
    gate_record sweep red "$CACHE_DIR/lane-sweep.log"
    lane_state_sweep=red
    failed_lanes+=("sweep")
    fail=1
  else
    gate_record sweep green "$CACHE_DIR/lane-sweep.log"
    lane_state_sweep=green
    green_lanes=$((green_lanes+1))
  fi
fi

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
