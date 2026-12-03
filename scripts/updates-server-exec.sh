#!/usr/bin/env bash
set -euo pipefail

# Execute a command inside the updates-static container on the updates server
# over SSH. Replaces the former Zeabur `service exec` transport; exit codes and
# output pass through unchanged. The server-side authorized_keys entry wraps
# every command in a forced `docker exec` against the updates-static container,
# so the key cannot open a host shell.
if [ "$#" -eq 0 ]; then
  echo "usage: updates-server-exec.sh <command> [args...]" >&2
  exit 1
fi
: "${UPDATES_SSH_HOST:?Missing UPDATES_SSH_HOST}"
: "${UPDATES_SSH_KEY:?Missing UPDATES_SSH_KEY}"

ssh_bin="${UPDATES_SSH_BIN:-ssh}"
max_attempts="${UPDATES_SSH_MAX_ATTEMPTS:-8}"
if ! [[ "$max_attempts" =~ ^[1-9][0-9]*$ ]]; then
  echo "Invalid UPDATES_SSH_MAX_ATTEMPTS (expected positive integer): $max_attempts" >&2
  exit 1
fi
retry_base_seconds="${UPDATES_SSH_RETRY_BASE_SECONDS:-2}"
if ! [[ "$retry_base_seconds" =~ ^(0|[1-9][0-9]*)$ ]]; then
  echo "Invalid UPDATES_SSH_RETRY_BASE_SECONDS (expected non-negative integer): $retry_base_seconds" >&2
  exit 1
fi

tmp_root="${RUNNER_TEMP:-${TMPDIR:-/tmp}}"
key_file=""
stdout_file=""
stderr_file=""
cleanup() {
  local f
  for f in "$key_file" "$stdout_file" "$stderr_file"; do
    if [ -n "$f" ]; then
      rm -f "$f"
    fi
  done
}
trap cleanup EXIT

key_file="$(mktemp "${tmp_root}/updates-server-key.XXXXXX")"
stdout_file="$(mktemp "${tmp_root}/updates-server-stdout.XXXXXX")"
stderr_file="$(mktemp "${tmp_root}/updates-server-stderr.XXXXXX")"
printf '%s\n' "$UPDATES_SSH_KEY" >"$key_file"
chmod 600 "$key_file"

# ssh concatenates its command arguments and hands the result to the remote
# shell. The forced-command wrapper runs `sh -c "$SSH_ORIGINAL_COMMAND"` in
# the container, so unescaped metacharacters are eaten by that parse — the
# v0.19.0 production publish lost its draft asset identity this way (the
# identity JSON's quotes/braces were consumed remotely, "JSON Parse error").
# Escape every argument for exactly one remote shell parse.
remote_cmd=""
for arg in "$@"; do
  remote_cmd+=" $(printf '%q' "$arg")"
done

is_retryable_ssh_drop() {
  local err_file="$1"
  if grep -Eq 'Permission denied|Host key verification failed' "$err_file"; then
    return 1
  fi
  grep -Eq 'kex_exchange_identification|Connection reset by|Connection closed by .* port|Connection timed out|banner exchange|Connection refused' "$err_file"
}

attempt=1
rc=0
while true; do
  : >"$stdout_file"
  : >"$stderr_file"
  if "$ssh_bin" -i "$key_file" \
    -o StrictHostKeyChecking=accept-new \
    -o ConnectTimeout=20 \
    -o ServerAliveInterval=15 \
    -p "${UPDATES_SSH_PORT:-22}" \
    "${UPDATES_SSH_USER:-ubuntu}@${UPDATES_SSH_HOST}" "${remote_cmd# }" \
    >"$stdout_file" 2>"$stderr_file"; then
    rc=0
  else
    rc=$?
  fi

  if [ "$rc" -eq 0 ]; then
    break
  fi

  if [ "$attempt" -lt "$max_attempts" ] \
    && [ "$rc" -eq 255 ] \
    && [ ! -s "$stdout_file" ] \
    && is_retryable_ssh_drop "$stderr_file"; then
    delay=$(( retry_base_seconds * attempt ))
    if [ "$delay" -gt 10 ]; then
      delay=10
    fi
    printf '[updates-server-exec] SSH connection dropped before remote execution (attempt %d/%d); retrying in %ds\n' \
      "$attempt" "$max_attempts" "$delay" >&2
    if [ "$delay" -gt 0 ]; then
      sleep "$delay"
    fi
    attempt=$(( attempt + 1 ))
    continue
  fi

  break
done

cat "$stdout_file"
cat "$stderr_file" >&2
exit "$rc"
