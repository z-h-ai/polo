#!/usr/bin/env bash
# POO-628 — 平台守卫过滤（纯函数面，钉测对象：scripts/__tests__/test-lane-platform-guard.test.ts）。
#
# POO-621 r3/r3.1：CNB 升测试主力后，Linux/CNB 段从测试泳道与逐文件隔离段剔除
# darwin-only 文件（清单 scripts/test-lane-darwin-only.txt），产出干净红名单；
# darwin 平台零变化（守卫不生效）。本脚本只做「清单解析＋按平台过滤」这一件
# 纯事，供 run-test-lanes.sh 与 run-isolated-tests.sh 复用。
#
# 用法：
#   test-lane-platform-guard.sh entries <清单路径>            # stdout＝清单内的仓库相对路径（去注释/空行，逐行一条）
#   test-lane-platform-guard.sh filter <平台> <清单路径>      # stdin＝文件清单（逐行），stdout＝过滤后的清单
#
# 平台参数显式注入（钉测写明：GCD-01 平台注入＝参数注入，不用 uname 隐式判定）；
# 两个调用脚本传 "$(uname -s)"（仓内平台判定先例＝release-gate.sh 的 `uname -s`）。
# 平台值 darwin（大小写不敏感）→ 原样输出，stderr 零输出（darwin 零变化）。
#
# stderr/stdout 契约：标记行与说明一律走 stderr——调用方把 stdout 捕获进文件
# 清单变量、stderr 经 tee 2>&1 进泳道日志（POO-494 日志面），互不污染。
# 剔除数 N>0 时输出可见标记行：「── 已按平台守卫跳过 N 个 darwin-only 文件（清单 blob <哈希>）」；
# blob＝git rev-parse HEAD:<清单仓库相对路径>（POO-621 r3.2：轮次记录与构建日志互证），拿不到＝空串。
# 清单文件缺失/不可读 → 不剔除（fail-open 只限「清单不可用」这一种情况），
# stderr 说明行可见；清单在但零条目 → 剔除零条（正确结果，无标记行）。
set -uo pipefail

command="${1:-}"
case "$command" in
  entries)
    manifest="${2:-}"
    [ -n "$manifest" ] || { echo "用法: $0 entries <清单路径>" >&2; exit 2; }
    [ -f "$manifest" ] || { echo "── 平台守卫: 清单不可读（$manifest），返回零条目" >&2; exit 0; }
    # 逐行剥掉 # 起的归因注释（行中或行首）、去首尾空白；空行不输出。
    awk '{ sub(/#.*/, ""); gsub(/^[ \t]+|[ \t]+$/, ""); if ($0 != "") print }' "$manifest"
    ;;
  filter)
    platform="${2:-}"
    manifest="${3:-}"
    [ -n "$platform" ] || { echo "用法: $0 filter <平台> <清单路径>（文件清单走 stdin）" >&2; exit 2; }
    [ -n "$manifest" ] || { echo "用法: $0 filter <平台> <清单路径>" >&2; exit 2; }
    platform_lc="$(printf '%s' "$platform" | tr '[:upper:]' '[:lower:]')"
    # 直通路径也归一 ./ 前缀（评审 P3：find 喂 ./path、spawn 再补 ./ 会出
    # ././path 双前缀——三种直通出口统一归一，与过滤路径同形）。
    passthrough() { awk '{ sub(/^\.\//, ""); print }'; }
    if [ "$platform_lc" = "darwin" ]; then
      # darwin 零变化：不读清单、不打印任何标记；仅 ./ 前缀归一（原样语义）。
      passthrough
      exit 0
    fi
    if [ ! -f "$manifest" ]; then
      echo "── 平台守卫: 清单不可读（${manifest}），未剔除任何文件" >&2
      passthrough
      exit 0
    fi
    patterns="$(mktemp "${TMPDIR:-/tmp}/poo628-guard.XXXXXX")"
    tmp_in="$(mktemp "${TMPDIR:-/tmp}/poo628-guard-in.XXXXXX")"
    tmp_norm="$(mktemp "${TMPDIR:-/tmp}/poo628-guard-norm.XXXXXX")"
    # 三个临时文件都进 trap（评审 P3：tmp_in 此前只在 trap 外，异常退出会泄漏）。
    trap 'rm -f "$patterns" "$tmp_in" "$tmp_norm"' EXIT
    "$0" entries "$manifest" > "$patterns" 2>/dev/null
    if [ ! -s "$patterns" ]; then
      # 清单在但零条目：剔除零条也是正确结果，passthrough、无标记行。
      # （先判空再读 stdin——stdin 原样透传，不被消费。）
      passthrough
      exit 0
    fi
    cat > "$tmp_in"
    # stdin 规范化（评审 P1）：find 原样输出带 ./ 前缀而清单是仓库相对裸路径——
    # 整行精确匹配此前一条不滤，隔离段守卫静默空转；git ls-files 无前缀，
    # 去掉行首 ./ 对它零影响。写回另一临时文件再换名（不能重定向进读入文件）；
    # 过滤后的输出统一为归一化裸路径（sweep 面本就是裸路径；注意裸相对路径
    # 对 .isolated.ts 这类非 .test 文件名是 bun 1.3.x 的过滤器而非路径——
    # 1.3.14 darwin 同样复现，故 spawn 侧必须带 ./，见 run-isolated-tests.sh）。
    awk '{ sub(/^\.\//, ""); print }' "$tmp_in" > "$tmp_norm"
    tmp_in="$tmp_norm"
    # -F 固定串＋-x 整行精确匹配：清单条目就是仓库相对路径，不做通配语义
    # （POO-344 教训：bun/grep 的通配组合行为不一致，显式列表没有歧义）。
    kept="$(grep -v -F -x -f "$patterns" "$tmp_in" || true)"
    total="$(awk 'NF { n++ } END { print n + 0 }' "$tmp_in")"
    kept_n="$(printf '%s\n' "$kept" | awk 'NF { n++ } END { print n + 0 }')"
    skipped=$((total - kept_n))
    if [ "$skipped" -gt 0 ]; then
      # --verify 防回显：rev-parse 对解析不了的引用默认把参数原样打到 stdout
      # （清单未提交进 HEAD 时正是这种形态），--verify 让它报错走空串回落。
      blob="$(git rev-parse --verify "HEAD:${manifest}" 2>/dev/null || true)"
      echo "── 已按平台守卫跳过 ${skipped} 个 darwin-only 文件（清单 blob ${blob:-}）" >&2
    fi
    if [ "$kept_n" -gt 0 ]; then
      printf '%s\n' "$kept"
    fi
    ;;
  *)
    echo "用法: $0 entries <清单路径> | filter <平台> <清单路径>" >&2
    exit 2
    ;;
esac
