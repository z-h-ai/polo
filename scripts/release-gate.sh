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
#   1. content-guard bun scripts/release-content-guard.ts check
#        POO-593 发车前守卫（读索引树＝只看已暂存内容）：冲突标记／
#        JSON 重复键／验证档（能力表）／出口表静态条。未设
#        GIT_FLOW_RELEASE_BRANCH 时为静态阶段（只做上述四查）；任一
#        命中＝1，门禁不过。--only 支持 content-guard（单步复跑不算
#        门禁过）。
#   2. validate-ci   bun run validate:ci
#        CI（validate.yml）同款验证：typecheck:all + shared 测试 +
#        doc 工具冒烟 + guards + i18n parity/sorted/coverage。
#   3. test-lanes    bash scripts/run-test-lanes.sh
#        全量三层泳道（POO-344）：journeys 串行 isolate → 重集成文件
#        串行 60s 超时 → 其余分块快跑带重试。环境敏感集成族按
#        .agents/skills/polo-ai-client-test-gates/SKILL.md
#        不进门禁（bun run test:integration 单独在安静机器跑）。
#   4. isolated      bash scripts/run-isolated-tests.sh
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
# POO-579 U1 机器闸（macOS）：四步门禁整体跑在 sandbox-exec 沙箱里——拒绝
# 读写真实配置目录（`$HOME/.polo-ai` 的 realpath），门禁跑完后用 `log show`
# 审计沙箱 deny 条目。审计按卡 WSID-08 的原意「真实配置目录零写入」分三类：
#   1. 写触碰：deny 为 file-write* 且路径在真实配置目录内 → 门禁失败；
#   2. legacy 读触碰：deny 为 file-read* 且路径属于 POO-551 有意保留的旧凭据
#      位置（secure-storage 的 DEFAULT_CREDENTIALS_DIR 本身，与其下的
#      credentials.enc*）→ 豁免，结论里列出条目数；
#   3. 其余读触碰：除 2 之外的 file-read*（尤其 config.json 本体）→ 门禁失败。
# log show 本身失败也按失败处理（fail-closed：机器闸不允许「无法核对」静默
# 变绿）。
# 沙箱起跑前先用同一 profile 故意 deny 读一次真实目录（金丝雀）：读被拦才算
# 沙箱真的在工作；审计时要求金丝雀的 deny 条目能在 log show 里找到，找不到
# 即门禁失败——防「成功但看不见」的 fail-open。
# 放行开关 POLO_AI_ALLOW_REAL_CONFIG_DIR 只在门禁之外生效：沙箱是更强的闸，
# 本脚本不读它，沙箱内一律拒绝读写真实配置目录。
# 非 macOS（CI 的 linux runner）保持原路径直跑（沙箱是 macOS 专属），结论行
# 会标注「沙箱证明仅 macOS」。
set -uo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT" || exit 1

# POO-634 门禁树自钉 TMPDIR：ssh/CI 会话可能不带 TMPDIR（2026-12-30 wow2 实证——
# 未设时 lanes 的 mktemp 泄漏桶落 /tmp（红门禁窗口实证），find 扫符号链接根不遍历
# ＝stale 清理断言红；bun tmpdir() 回落 /tmp 而 colima VM 无 /tmp 视图＝
# PoloCaddyfile 挂载空红。未设时钉到 confstr 原生目录（/var/folders 形态，
# POO-535 依赖的非规范形态语义不变）；已设值零变化。getconf 空串输出也回退 /tmp。
if [ -z "${TMPDIR:-}" ]; then
  TMPDIR_CANDIDATE="$(getconf DARWIN_USER_TEMP_DIR 2>/dev/null || printf '/tmp')"
  [ -n "$TMPDIR_CANDIDATE" ] || TMPDIR_CANDIDATE=/tmp
  TMPDIR="$TMPDIR_CANDIDATE"
  export TMPDIR
fi

IS_MACOS=0
[ "$(uname -s)" = "Darwin" ] && IS_MACOS=1

# 真实配置目录：用 pwd -P 解析符号链接（含 macOS /var→/private/var）；
# 目录不存在时退回字面路径（沙箱 deny 不存在的 subpath 无害，守卫语义不变）。
REAL_CONFIG_DIR="$HOME/.polo-ai"
if [ -d "$HOME/.polo-ai" ]; then
  REAL_CONFIG_DIR="$(cd "$HOME/.polo-ai" && pwd -P)"
fi

# 固定口径说明（list 与 run 模式都输出）：放行开关与沙箱的关系。
allow_switch_note() {
  echo "note (POO-579 U1): 放行开关 POLO_AI_ALLOW_REAL_CONFIG_DIR 只在门禁之外生效；门禁沙箱内一律拒绝读写真实配置目录"
}

step_command() {
  case "$1" in
    content-guard) printf 'bun scripts/release-content-guard.ts check' ;;
    validate-ci)   printf 'bun run validate:ci' ;;
    test-lanes)    printf 'bash scripts/run-test-lanes.sh' ;;
    isolated)      printf 'bash scripts/run-isolated-tests.sh' ;;
    *) return 1 ;;
  esac
}

ALL_STEPS=(content-guard validate-ci test-lanes isolated)

usage() {
  echo "usage: bash scripts/release-gate.sh [--list|--dry-run|--only <content-guard|validate-ci|test-lanes|isolated>]" >&2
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
      # 头部说明打印到 set 行为止（动态范围，段落加长不再被行数截断）。
      sed -n '2,/^set -uo pipefail$/p' "$0" | sed '$d' | sed 's/^# \{0,1\}//'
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
    echo "canary (POO-579 U1): 沙箱起跑前故意 deny 读一次真实目录，审计要求该条目在 log show 里可见"
  else
    echo "sandbox (POO-579 U1): 跳过（非 macOS，沙箱是 macOS 专属；CI linux runner 直跑）"
  fi
  allow_switch_note
  echo "release gate: list only (nothing executed)"
  exit 0
fi

# macOS 上给四步门禁套沙箱（POO-579 U1）：拒绝读写真实配置目录；/bin/ps 单独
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

  # 金丝雀（POO-579 U1 复审条目 7）：全部步骤起跑前，用同一个 profile 故意读一次
  # 真实配置目录——必须被沙箱拦下（exit ≠ 0）。拦不住说明沙箱没在工作，
  # 直接 fail-closed；拦住了，这条 deny 就是审计的「可见性锚点」：审计阶段
  # 要求它在 log show 里找得到，找不到同样门禁失败（防「成功但看不见」）。
  # stderr 只用于诊断提示（EPERM 措辞随系统语言变化，不作硬判据）。
  CANARY_START_TIME="$(date '+%Y-%m-%d %H:%M:%S')"
  echo "── sandbox canary: 预期被拒的真实目录读取（deny 生效性证明）"
  canary_stderr="$(sandbox-exec -p "$SANDBOX_PROFILE" /bin/ls "$REAL_CONFIG_DIR" 2>&1 >/dev/null)"
  canary_rc=$?
  if [ "$canary_rc" -eq 0 ]; then
    echo "── sandbox canary → FAILED（沙箱没有拦住真实目录读取，fail-closed）" >&2
    exit 2
  fi
  case "$canary_stderr" in
    *'Operation not permitted'*|*'不允许的操作'*) canary_hint="EPERM confirmed" ;;
    *) canary_hint="stderr: ${canary_stderr:-<empty>}（可见性以门禁后的 log show 审计为准）" ;;
  esac
  echo "── sandbox canary → denied as expected（rc=${canary_rc}，${canary_hint}）"
  # 留 1 秒间隔：让金丝雀 deny 条目的时间戳严格落在门禁窗口之外，
  # 「金丝雀窗口 / 门禁窗口」两段 log show 审计互不越界。
  sleep 1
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

# POO-579 U1：门禁跑完后审计沙箱 deny 日志——两段核对，都 fail-closed：
# 1. 金丝雀可见性：起跑前那个「预期被拒」的读取必须能在 log show 里找到
#    （deny 且涉 .polo-ai）。找不到说明「沙箱在拦」与「日志看得见」脱节，
#    后面的分类审计就没有证明力，按失败处理（复审条目 7）。
# 2. 门禁窗口分类核对（WSID-08 原意「真实配置目录零写入」）：把涉 .polo-ai
#    的 deny 条目分三类——写触碰（file-write*）失败；legacy 凭据位置读触碰
#    （DEFAULT_CREDENTIALS_DIR 本身与其下 credentials.enc*，POO-551 有意
#    保留）豁免并计数；其余读触碰（尤其 config.json 本体）失败。
#    log show 本身失败也按失败处理（机器闸不允许「无法核对」静默变绿）。
#    非 macOS 无沙箱，跳过两段审计。
if [ "$IS_MACOS" -eq 1 ]; then
  CANARY_AUDIT_LOG="${TMPDIR:-/tmp}/release-gate-sandbox-canary.$$.log"
  SANDBOX_AUDIT_LOG="${TMPDIR:-/tmp}/release-gate-sandbox-deny.$$.log"
  echo "── sandbox audit: 金丝雀条目可见性（canary 窗口内必须有一条涉 .polo-ai 的 deny）"
  if /usr/bin/log show --start "$CANARY_START_TIME" --end "$GATE_START_TIME" --style compact --predicate 'eventMessage CONTAINS "Sandbox:"' >"$CANARY_AUDIT_LOG" 2>&1; then
    if grep -F 'deny(' "$CANARY_AUDIT_LOG" | grep -F '.polo-ai' >/dev/null; then
      echo "── sandbox audit → canary visible（沙箱确实拦了，且 log show 看得见）"
      rm -f "$CANARY_AUDIT_LOG"
    else
      echo "── sandbox audit → FAILED（金丝雀 deny 条目在 log show 里找不到：拦截与审计脱节，fail-closed；日志见 ${CANARY_AUDIT_LOG}）"
      fail=1
    fi
  else
    echo "── sandbox audit → FAILED（金丝雀窗口 log show 失败，无法核对可见性，日志见 ${CANARY_AUDIT_LOG}）"
    fail=1
  fi

  echo "── sandbox audit: log show 分类核对（写触碰 / legacy 读 / 其余读）"
  if /usr/bin/log show --start "$GATE_START_TIME" --style compact --predicate 'eventMessage CONTAINS "Sandbox:"' >"$SANDBOX_AUDIT_LOG" 2>&1; then
    write_count=0
    legacy_count=0
    read_count=0
    read_sample=''
    while IFS= read -r deny_line; do
      case "$deny_line" in
        *" file-write"*)
          write_count=$((write_count + 1)) ;;
        *" ${REAL_CONFIG_DIR}/credentials.enc"*|*".credentials.enc."*|*" ${REAL_CONFIG_DIR}")
          legacy_count=$((legacy_count + 1)) ;;
        *deny*)
          read_count=$((read_count + 1))
          if [ -z "$read_sample" ]; then
            read_sample="$deny_line"
          fi ;;
      esac
    done < <(grep -F 'deny(' "$SANDBOX_AUDIT_LOG" | grep -F '.polo-ai')
    if [ "$write_count" -gt 0 ] || [ "$read_count" -gt 0 ]; then
      echo "── sandbox audit → FAILED（写触碰 ${write_count} 条、非 legacy 读触碰 ${read_count} 条，样例：${read_sample}；deny 日志见 ${SANDBOX_AUDIT_LOG}）"
      fail=1
    else
      echo "── sandbox audit → ok（写触碰 0 条、其余读触碰 0 条；legacy credentials 读触碰 ${legacy_count} 条（有意保留））"
      rm -f "$SANDBOX_AUDIT_LOG"
    fi
  else
    echo "── sandbox audit → FAILED（log show 失败，无法核对沙箱 deny 条目，日志见 ${SANDBOX_AUDIT_LOG}）"
    fail=1
  fi
fi

if [ "$fail" -ne 0 ]; then
  echo "release gate: FAILED（发版门禁未过，不要收尾发车）"
  exit 1
fi
# POO-492 review P1-9: a --only rerun is a single-step debug run — it says
# which step is green and never claims the gate itself.
# 非 macOS 结论行加后缀（复审条目 8）：没有沙箱证明，只说明检查本身绿。
if [ "$only_mode" -eq 1 ]; then
  if [ "$IS_MACOS" -eq 1 ]; then
    echo "release gate: ${steps[*]} green（单步复跑不算门禁过；门禁过只能由无参数全量绿得出）"
  else
    echo "release gate: ${steps[*]} green（单步复跑不算门禁过；门禁过只能由无参数全量绿得出）（沙箱证明仅 macOS）"
  fi
else
  if [ "$IS_MACOS" -eq 1 ]; then
    echo "release gate: all green（门禁过）"
  else
    echo "release gate: all green（门禁过）（沙箱证明仅 macOS）"
  fi
fi
allow_switch_note
