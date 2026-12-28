#!/usr/bin/env bash
# POO-492 — 发版门禁唯一入口（M9 测试门唯一入口）。
#
# ┌──────────────────────────────────────────────────────────────────┐
# │  发版只跑这个。收尾（git-flow-release-finish）前的门禁就是本脚本， │
# │  无参数执行，全部绿才算门禁过。不要自己另挑命令组合。             │
# └──────────────────────────────────────────────────────────────────┘
#
# 内容=现行已知正确的检查入口的组合（不发明新测试集）：
#
#   1. validate-ci   bun run validate:ci
#        CI（validate.yml）同款验证：typecheck:all + shared 测试 +
#        doc 工具冒烟 + guards + i18n parity/sorted/coverage。
#   2. test-lanes    bash scripts/run-test-lanes.sh
#        全量三层泳道（POO-344）：journeys 串行 isolate → 重集成文件
#        串行 60s 超时 → 其余分块快跑带重试。环境敏感集成族按
#        .agents/skills/polo-ai-client-test-gates/SKILL.md
#        不进门禁（bun run test:integration 单独在安静机器跑）。
#   3. isolated      bash scripts/run-isolated-tests.sh
#        *.isolated.ts / *.isolated.tsx 逐文件单独进程（POO-417 看门狗）。
#
# 本脚本不依赖 package.json 的 scripts 语义来跑测试门（test-lanes 与
# isolated 直接调脚本文件）；validate:ci 是 package.json 里唯一的键，
# 无遮蔽歧义。历史上 scripts.test 曾被顶层旧大并行值遮蔽（POO-344 之前的
# `bun test --isolate --parallel=4 ...`，已知在该配置下卡死），5b83971d3
# 已修正为单一键——门禁从这里跑，不再受该键影响。
#
# 用法：
#   bash scripts/release-gate.sh              # 完整门禁（发版用这个）
#   bash scripts/release-gate.sh --list       # 只打印将跑的步骤
#   bash scripts/release-gate.sh --dry-run    # 同 --list，别名
#   bash scripts/release-gate.sh --only <步骤> # 调试单步（不算门禁过）
#
# --only 只用于复跑单步定位问题；「门禁过」只能由无参数全量绿得出。
# --list 一旦出现就只列不跑（与参数顺序无关）；--only 结束时只报单步结果，
# 不打印「门禁过」。
#
# POO-579 U1 机器闸（macOS）：三步门禁整体跑在 sandbox-exec 沙箱里——拒绝
# 读写真实配置目录（`$HOME/.polo-ai` 的 realpath），门禁跑完后用 `log show`
# 审计沙箱 deny 条目，出现涉真实配置目录的访问即门禁失败（fail-closed）。
# 非 macOS（CI 的 linux runner）保持原路径直跑（沙箱是 macOS 专属）。
# `POLO_AI_ALLOW_REAL_CONFIG_DIR=1` 时守卫放行但门禁结论会醒目标出
# 「本次放行了真实目录写入」。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

IS_MACOS=0
[ "$(uname -s)" = "Darwin" ] && IS_MACOS=1

# 真实配置目录：用 pwd -P 解析符号链接（含 macOS /var→/private/var）；
# 目录不存在时退回字面路径（沙箱 deny 不存在的 subpath 无害，守卫语义不变）。
REAL_CONFIG_DIR="$HOME/.polo-ai"
if [ -d "$HOME/.polo-ai" ]; then
  REAL_CONFIG_DIR="$(cd "$HOME/.polo-ai" && pwd -P)"
fi

# 放行开关被设置时的醒目提示（list 与 run 模式都提示）。
allow_real_config_dir_notice() {
  if [ "${POLO_AI_ALLOW_REAL_CONFIG_DIR:-}" = "1" ]; then
    echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!" >&2
    echo "!! POLO_AI_ALLOW_REAL_CONFIG_DIR=1：本次放行了真实目录写入，" >&2
    echo "!! 守卫被有意绕过（放行留痕在 ~/.polo-ai/logs/config-guard-bypass.log）" >&2
    echo "!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!" >&2
  fi
}

step_command() {
  case "$1" in
    validate-ci) printf 'bun run validate:ci' ;;
    test-lanes)  printf 'bash scripts/run-test-lanes.sh' ;;
    isolated)    printf 'bash scripts/run-isolated-tests.sh' ;;
    *) return 1 ;;
  esac
}

ALL_STEPS=(validate-ci test-lanes isolated)

usage() {
  echo "usage: bash scripts/release-gate.sh [--list|--dry-run|--only <validate-ci|test-lanes|isolated>]" >&2
}

steps=()
mode="run"
listed=0
only_mode=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --list|--dry-run)
      listed=1
      ;;
    --only)
      [ $# -ge 2 ] || { usage; exit 2; }
      step_command "$2" >/dev/null || { echo "unknown step: $2" >&2; usage; exit 2; }
      steps+=("$2")
      only_mode=1
      shift
      ;;
    -h|--help)
      sed -n '2,40p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      usage
      exit 2
      ;;
  esac
  shift
done

# POO-492 review P1-9: --list wins regardless of argument order — once it
# appears, nothing runs.
if [ "$listed" -eq 1 ]; then
  mode="list"
fi

if [ "${#steps[@]}" -eq 0 ]; then
  steps=("${ALL_STEPS[@]}")
fi

echo "release gate (POO-492): repo root $ROOT"
echo "─" >&2
if [ "$mode" = "list" ]; then
  for step in "${steps[@]}"; do
    printf '%-12s %s\n' "$step" "$(step_command "$step")"
  done
  if [ "$IS_MACOS" -eq 1 ]; then
    echo "sandbox (POO-579 U1): sandbox-exec，deny file-read*/file-write* $REAL_CONFIG_DIR"
  else
    echo "sandbox (POO-579 U1): 跳过（非 macOS，沙箱是 macOS 专属；CI linux runner 直跑）"
  fi
  allow_real_config_dir_notice
  echo "release gate: list only (nothing executed)"
  exit 0
fi

# macOS 上给三步门禁套沙箱（POO-579 U1）：拒绝读写真实配置目录；/bin/ps 单独
# 放行（门禁里的进程/存活检查要用）。profile 里的路径不能含单引号（eval 单引号
# 包裹），提前拒绝这种环境而不是产出会破语的 profile。
SANDBOX_PROFILE=""
if [ "$IS_MACOS" -eq 1 ]; then
  if ! command -v sandbox-exec >/dev/null 2>&1; then
    echo "release gate ERROR: 本机是 macOS 但找不到 sandbox-exec（POO-579 U1 沙箱闸跑不了，fail-closed）" >&2
    exit 2
  fi
  case "$REAL_CONFIG_DIR" in
    *"'"*)
      echo "release gate ERROR: 真实配置目录路径含单引号，无法构造沙箱 profile：$REAL_CONFIG_DIR" >&2
      exit 2
      ;;
  esac
  SANDBOX_PROFILE="$(printf '(version 1)(allow default)(deny file-read* file-write* (subpath "%s"))(allow process-exec (with no-sandbox) (literal "/bin/ps"))' "$REAL_CONFIG_DIR")"
  echo "sandbox (POO-579 U1): sandbox-exec，deny file-read*/file-write* $REAL_CONFIG_DIR"
fi

GATE_START_TIME="$(date '+%Y-%m-%d %H:%M:%S')"
fail=0
for step in "${steps[@]}"; do
  command="$(step_command "$step")"
  echo "── gate step: $step"
  echo "    \$ $command"
  start="$(date +%s)"
  if [ "$IS_MACOS" -eq 1 ]; then
    # step_command 的命令是本脚本内的固定串（无引号），可以安全单引号包裹。
    if eval "sandbox-exec -p '$SANDBOX_PROFILE' bash -c '$command'"; then
      echo "── gate step: $step → ok ($(( $(date +%s) - start ))s)"
    else
      rc=$?
      echo "── gate step: $step → FAILED (exit $rc)"
      fail=1
      break
    fi
  else
    if eval "$command"; then
      echo "── gate step: $step → ok ($(( $(date +%s) - start ))s)"
    else
      rc=$?
      echo "── gate step: $step → FAILED (exit $rc)"
      fail=1
      break
    fi
  fi
done

# POO-579 U1：门禁跑完后审计沙箱 deny 日志——涉真实配置目录的访问（deny 且
# 路径含 .polo-ai）即门禁失败。log show 本身失败按失败处理（fail-closed：机器
# 闸不允许「无法核对」静默变绿）。非 macOS 无沙箱，跳过审计。
if [ "$IS_MACOS" -eq 1 ]; then
  SANDBOX_AUDIT_LOG="${TMPDIR:-/tmp}/release-gate-sandbox-deny.$$.log"
  echo "── sandbox audit: log show（deny 且路径含 .polo-ai 的条目）"
  if /usr/bin/log show --start "$GATE_START_TIME" --style compact --predicate 'eventMessage CONTAINS "Sandbox:"' >"$SANDBOX_AUDIT_LOG" 2>&1; then
    if grep -F 'deny(' "$SANDBOX_AUDIT_LOG" | grep -F '.polo-ai' >/dev/null; then
      echo "── sandbox audit → FAILED（沙箱内发生了对真实配置目录的访问，deny 日志见 $SANDBOX_AUDIT_LOG）"
      fail=1
    else
      echo "── sandbox audit → ok（无涉真实配置目录的 deny 条目）"
      rm -f "$SANDBOX_AUDIT_LOG"
    fi
  else
    echo "── sandbox audit → FAILED（log show 失败，无法核对沙箱 deny 条目，日志见 $SANDBOX_AUDIT_LOG）"
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "release gate: FAILED（发版门禁未过，不要收尾发车）"
  allow_real_config_dir_notice
  exit 1
fi
# POO-492 review P1-9: a --only rerun is a single-step debug run — it says
# which step is green and never claims the gate itself.
if [ "$only_mode" -eq 1 ]; then
  echo "release gate: ${steps[*]} green（单步复跑不算门禁过；门禁过只能由无参数全量绿得出）"
else
  echo "release gate: all green（门禁过）"
fi
allow_real_config_dir_notice
