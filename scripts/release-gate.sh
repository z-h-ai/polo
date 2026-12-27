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
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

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
  echo "release gate: list only (nothing executed)"
  exit 0
fi

fail=0
for step in "${steps[@]}"; do
  command="$(step_command "$step")"
  echo "── gate step: $step"
  echo "    \$ $command"
  start="$(date +%s)"
  if eval "$command"; then
    echo "── gate step: $step → ok ($(( $(date +%s) - start ))s)"
  else
    rc=$?
    echo "── gate step: $step → FAILED (exit $rc)"
    fail=1
    break
  fi
done

if [ "$fail" -ne 0 ]; then
  echo "release gate: FAILED（发版门禁未过，不要收尾发车）"
  exit 1
fi
# POO-492 review P1-9: a --only rerun is a single-step debug run — it says
# which step is green and never claims the gate itself.
if [ "$only_mode" -eq 1 ]; then
  echo "release gate: ${steps[*]} green（单步复跑不算门禁过；门禁过只能由无参数全量绿得出）"
else
  echo "release gate: all green（门禁过）"
fi
