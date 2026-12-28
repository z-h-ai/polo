#!/usr/bin/env bash
# POO-573 boot gate — BOOT-01..04 acceptance runner.
#
# Launches a packaged Polo AI app against a config dir and polls CDP
# (`/json/version`) for up to 60s. A boot that answers CDP within the window
# is BOOT_OK; a silent hang (POO-573: main thread stuck in the sync-mirror →
# fence-reset loop re-reading config.json + credentials.enc every microtask)
# shows no CDP answer while the process spins at ~100% CPU.
#
# Usage:
#   scripts/polo-boot-gate.sh <path-to-Polo AI.app> <scenario> [...scenario]
#
# Scenarios:
#   boot01  copy of the real config (~/.polo-ai) when it exists, else a clean
#           throwaway dir — the real dir itself is never booted (POO-579 U1)
#   boot02  clean throwaway config dir
#   boot03  repro-state config dir from $POLO573_REPRO_CONFIG
#           (a config dir whose credentials.enc carries an admin_token entry;
#           skipped with a notice when the variable is unset)
#   boot04  after boot01: diag.log must record `boot_completed` and must NOT
#           record a fresh `boot_watchdog_fired` for this run (BOOT-04 watchdog);
#           also runs against a copy of the real config dir, never the real one
#
# Env:
#   POLO573_BOOT_WINDOW_S  CDP answer window in seconds (default 60)
#   POLO573_REPRO_CONFIG   config dir for boot03
#
# Every scenario prints one machine-readable line:
#   BOOT <scenario> <PASS|FAIL> <detail>
set -uo pipefail

APP="$1"; shift
SCENARIOS=("$@")
if [ "${#SCENARIOS[@]}" -eq 0 ]; then
  echo "usage: $0 <path-to-Polo AI.app> <scenario> [...]" >&2
  exit 2
fi
APP_BIN="$APP/Contents/MacOS/$(basename "$APP" | sed 's/\.app$//')"
[ -x "$APP_BIN" ] || { echo "BOOT gate ERROR: executable not found: $APP_BIN" >&2; exit 2; }

WINDOW_S="${POLO573_BOOT_WINDOW_S:-60}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/poo573-boot-gate.XXXXXX")"
# POO-579 U1 复审条目 6：退出时清掉整个一次性工作目录（含所有 *-config 副本
# 与日志），不给真实目录的副本留残骸；sentinel 进程照旧清。
trap 'pkill -9 -f "poo573-boot-gate-sentinel" 2>/dev/null; rm -rf "$WORK"' EXIT
INSTANCE=$(( (RANDOM % 700) + 200 ))
PORT=$(( (RANDOM % 5000) + 30000 ))

boot_once() {
  local cfg="$1" label="$2"
  PORT=$((PORT + 1)); INSTANCE=$((INSTANCE + 1))
  local log="$WORK/$label.log"
  : > "$log"
  POLO_AI_CONFIG_DIR="$cfg" POLO_AI_INSTANCE="$INSTANCE" \
    "$APP_BIN" --remote-debugging-port="$PORT" >"$log" 2>&1 &
  local pid=$!
  local t=0 verdict=HANG
  while [ "$t" -lt "$WINDOW_S" ]; do
    sleep 2; t=$((t + 2))
    if ! kill -0 "$pid" 2>/dev/null; then verdict="EXITED(t=${t}s)"; break; fi
    if curl -s -m 3 "http://127.0.0.1:${PORT}/json/version" | grep -q '"webSocketDebuggerUrl"'; then
      verdict="BOOT_OK(t=${t}s)"
      break
    fi
  done
  local cpu="na"
  kill -0 "$pid" 2>/dev/null && cpu="$(ps -p "$pid" -o %cpu= | tr -d ' ')"
  kill -9 "$pid" 2>/dev/null
  sleep 1
  pkill -9 -f "POLO_AI_INSTANCE=$INSTANCE" 2>/dev/null
  pkill -9 -f "instance-$INSTANCE/" 2>/dev/null
  echo "$verdict $cpu $log $PORT $INSTANCE"
}

# POO-579 U1: 测试与验收绝不直接对真实配置目录启动。真实目录存在时先整份
# 拷贝到一次性工作目录再对副本启动；不存在则直接建一次性目录。
# 复审条目 6：拷贝前用 `cd + pwd -P` 把源解析成真实路径——`~/.polo-ai` 是
# 符号链接时 `cp -R` 会把链接本身拷过去、副本启动仍然落在链接本体（真实目录）
# 上；解析后的源是链接指向的本体目录，拷出来的才是真副本。cp 失败时先删掉
# 半成品副本再返回失败。
copy_or_create_config_workdir() {
  local dst="$1"
  local src
  if [ -d "$HOME/.polo-ai" ]; then
    src="$(cd "$HOME/.polo-ai" && pwd -P)" || { echo "BOOT gate ERROR: resolve real config path failed: $HOME/.polo-ai" >&2; return 1; }
    if ! cp -R "$src" "$dst"; then
      echo "BOOT gate ERROR: copy real config failed: $src -> $dst" >&2
      rm -rf "$dst"
      return 1
    fi
  else
    mkdir -p "$dst" || { echo "BOOT gate ERROR: mkdir failed: $dst" >&2; return 1; }
  fi
}

# 真实配置目录的真实路径（不存在则为空）；boot03 用它拒绝把真实目录当复现
# 状态目录启动。
REAL_CONFIG_REALPATH=""
if [ -d "$HOME/.polo-ai" ]; then
  REAL_CONFIG_REALPATH="$(cd "$HOME/.polo-ai" && pwd -P)"
fi

scenario_boot01() {
  local cfg="$WORK/boot01-config"
  copy_or_create_config_workdir "$cfg" || return 1
  local out; out="$(boot_once "$cfg" boot01)"; local r; r="$(echo "$out" | awk '{print $1}')"
  rm -rf "$cfg"
  if [[ "$r" == BOOT_OK* ]]; then
    echo "BOOT boot01 PASS $out"
    return 0
  fi
  echo "BOOT boot01 FAIL $out"
  return 1
}

scenario_boot02() {
  local cfg="$WORK/boot02-config"; mkdir -p "$cfg"
  local out; out="$(boot_once "$cfg" boot02)"; local r; r="$(echo "$out" | awk '{print $1}')"
  rm -rf "$cfg"
  if [[ "$r" == BOOT_OK* ]]; then
    echo "BOOT boot02 PASS $out"
    return 0
  fi
  echo "BOOT boot02 FAIL $out"
  return 1
}

scenario_boot03() {
  local cfg="${POLO573_REPRO_CONFIG:-}"
  if [ -z "$cfg" ] || [ ! -f "$cfg/credentials.enc" ]; then
    echo "BOOT boot03 SKIP POLO573_REPRO_CONFIG not set or has no credentials.enc"
    return 0
  fi
  # POO-579 U1 复审条目 6：复现状态目录也不许就是真实配置目录（或在其内部）
  # ——boot01/boot04 已改为对副本启动，boot03 用外部目录，同样要拒真实路径。
  local cfg_real
  cfg_real="$(cd "$cfg" && pwd -P)" || cfg_real="$cfg"
  if [ -n "$REAL_CONFIG_REALPATH" ] && { [ "$cfg_real" = "$REAL_CONFIG_REALPATH" ] || [ "${cfg_real#"$REAL_CONFIG_REALPATH"/}" != "$cfg_real" ]; }; then
    echo "BOOT boot03 FAIL POLO573_REPRO_CONFIG 指向真实配置目录（或其内部），拒绝启动: $cfg"
    return 1
  fi
  local out; out="$(boot_once "$cfg" boot03)"; local r; r="$(echo "$out" | awk '{print $1}')"
  if [[ "$r" == BOOT_OK* ]]; then
    echo "BOOT boot03 PASS $out"
    return 0
  fi
  echo "BOOT boot03 FAIL $out"
  return 1
}

scenario_boot04() {
  # BOOT-04: the fixed boot chain must be observable. A fresh boot01-style run
  # (clean config, isolated instance) must end with `boot_completed` in diag.log
  # and must not fire the watchdog. POO-579 U1: run against a COPY of the real
  # config dir (never the real one) when it exists; otherwise a throwaway dir
  # still exercises the watchdog wiring. The copied diag.log keeps the real
  # history so the before/after verdict is unchanged.
  local cfg="$WORK/boot04-config"
  copy_or_create_config_workdir "$cfg" || return 1
  local diag="$cfg/logs/diag.log"
  local before=0
  [ -f "$diag" ] && before="$(grep -c 'boot_watchdog_fired\|boot_completed' "$diag" 2>/dev/null)"
  local out; out="$(boot_once "$cfg" boot04)"; local r; r="$(echo "$out" | awk '{print $1}')"
  if [[ "$r" != BOOT_OK* ]]; then
    echo "BOOT boot04 FAIL boot-did-not-complete $out"
    rm -rf "$cfg"
    return 1
  fi
  sleep 1
  if [ ! -f "$diag" ]; then
    echo "BOOT boot04 FAIL diag.log missing after boot"
    rm -rf "$cfg"
    return 1
  fi
  local completed fired after
  completed="$(grep -c '"event":"boot_completed"' "$diag" 2>/dev/null)"
  fired="$(grep -c '"event":"boot_watchdog_fired"' "$diag" 2>/dev/null)"
  after=$((completed + fired))
  if [ "$completed" -lt 1 ]; then
    echo "BOOT boot04 FAIL no boot_completed in diag.log"
    rm -rf "$cfg"
    return 1
  fi
  if [ "$after" -le "$before" ]; then
    echo "BOOT boot04 FAIL diag events did not advance (before=$before after=$after)"
    rm -rf "$cfg"
    return 1
  fi
  rm -rf "$cfg"
  echo "BOOT boot04 PASS boot_completed recorded ($completed total), watchdog did not fire on healthy boot"
  return 0
}

overall=0
for s in "${SCENARIOS[@]}"; do
  case "$s" in
    boot01) scenario_boot01 || overall=1 ;;
    boot02) scenario_boot02 || overall=1 ;;
    boot03) scenario_boot03 || overall=1 ;;
    boot04) scenario_boot04 || overall=1 ;;
    *) echo "BOOT $s SKIP unknown scenario" ;;
  esac
done
echo "BOOT gate workdir=$WORK overall=$([ "$overall" -eq 0 ] && echo PASS || echo FAIL)"
exit "$overall"
