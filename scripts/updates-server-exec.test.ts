import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const SCRIPT_PATH = resolve(import.meta.dir, 'updates-server-exec.sh')
const roots: string[] = []

interface AttemptSpec {
  exitCode: number
  stdout?: string
  stderr?: string
}

interface FixtureOptions {
  attempts: AttemptSpec[]
  args?: string[]
  env?: Record<string, string>
}

interface RunResult {
  status: number | null
  stdout: string
  stderr: string
  callCount: number
  lastRemoteCmd: string
  remainingTempFiles: string[]
}

function runWithStubSsh(options: FixtureOptions): RunResult {
  const root = mkdtempSync(join(tmpdir(), 'polo-updates-server-exec-'))
  roots.push(root)

  const stateDir = join(root, 'state')
  const runnerTemp = join(root, 'runner-temp')
  mkdirSync(stateDir, { recursive: true })
  mkdirSync(runnerTemp, { recursive: true })

  options.attempts.forEach((attempt, index) => {
    const n = index + 1
    writeFileSync(join(stateDir, `attempt-${n}.exit`), String(attempt.exitCode))
    if (attempt.stdout !== undefined) {
      writeFileSync(join(stateDir, `attempt-${n}.stdout`), attempt.stdout)
    }
    if (attempt.stderr !== undefined) {
      writeFileSync(join(stateDir, `attempt-${n}.stderr`), attempt.stderr)
    }
  })

  const stubPath = join(root, 'fake-ssh.sh')
  writeFileSync(
    stubPath,
    `#!/usr/bin/env bash
set -euo pipefail
state_dir="\${FAKE_SSH_STATE_DIR:?}"
count_file="$state_dir/count"
count=0
if [ -f "$count_file" ]; then
  count="$(cat "$count_file")"
fi
count=$(( count + 1 ))
printf '%s' "$count" >"$count_file"

last_arg=""
for arg in "$@"; do
  last_arg="$arg"
done
printf '%s' "$last_arg" >"$state_dir/last-remote-cmd"

if [ -f "$state_dir/attempt-\${count}.stdout" ]; then
  cat "$state_dir/attempt-\${count}.stdout"
fi
if [ -f "$state_dir/attempt-\${count}.stderr" ]; then
  cat "$state_dir/attempt-\${count}.stderr" >&2
fi
exit_code=0
if [ -f "$state_dir/attempt-\${count}.exit" ]; then
  exit_code="$(cat "$state_dir/attempt-\${count}.exit")"
fi
exit "$exit_code"
`,
  )
  chmodSync(stubPath, 0o755)

  const result = spawnSync('bash', [SCRIPT_PATH, ...(options.args ?? ['echo', 'ok'])], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      RUNNER_TEMP: runnerTemp,
      TMPDIR: runnerTemp,
      UPDATES_SSH_HOST: 'updates.example.test',
      UPDATES_SSH_KEY: '-----BEGIN OPENSSH PRIVATE KEY-----\ntest-key\n-----END OPENSSH PRIVATE KEY-----',
      UPDATES_SSH_BIN: stubPath,
      UPDATES_SSH_RETRY_BASE_SECONDS: '0',
      FAKE_SSH_STATE_DIR: stateDir,
      ...options.env,
    },
  })

  const countFile = join(stateDir, 'count')
  const callCount = Number.parseInt(readFileSync(countFile, 'utf8'), 10)
  const lastRemoteCmd = readFileSync(join(stateDir, 'last-remote-cmd'), 'utf8')
  const remainingTempFiles = readdirSync(runnerTemp)

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    callCount,
    lastRemoteCmd,
    remainingTempFiles,
  }
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('updates-server-exec.sh SSH retry behavior', () => {
  it('retries pre-handshake kex_exchange_identification resets until success and preserves remote JSON shell escaping', () => {
    const assetIdentityJson = '{"releaseId":123,"assets":[{"name":"Polo-AI.zip","sha256":"abc"}]}'
    const run = runWithStubSsh({
      args: ['publish-electron-release.ts', 'prepare', '--asset-identity', assetIdentityJson],
      attempts: [
        {
          exitCode: 255,
          stderr: 'kex_exchange_identification: read: Connection reset by peer\n',
        },
        {
          exitCode: 255,
          stderr: 'kex_exchange_identification: read: Connection reset by peer\n',
        },
        {
          exitCode: 0,
          stdout: 'PREPARED=ok\n',
        },
      ],
    })

    expect(run.status).toBe(0)
    expect(run.stdout).toBe('PREPARED=ok\n')
    expect(run.callCount).toBe(3)
    expect(run.stderr).toContain('(attempt 1/8); retrying in 0s')
    expect(run.stderr).toContain('(attempt 2/8); retrying in 0s')
    expect(run.remainingTempFiles).toEqual([])

    // Verify single-layer shell escaping round-trips through `sh -c` identically
    // to the server's forced-command wrapper.
    expect(run.lastRemoteCmd).not.toContain(assetIdentityJson)
    const parsed = spawnSync(
      'sh',
      ['-c', `set -- ${run.lastRemoteCmd}; printf '%s\\n' "$1" "$2" "$3" "$4"`],
      { encoding: 'utf8' },
    )
    expect(parsed.status).toBe(0)
    expect(parsed.stdout).toBe(
      `publish-electron-release.ts\nprepare\n--asset-identity\n${assetIdentityJson}\n`,
    )
  })

  it('retries Connection closed by <ip> port 22 handshake drops and succeeds', () => {
    const run = runWithStubSsh({
      attempts: [
        {
          exitCode: 255,
          stderr: 'Connection closed by 111.230.240.195 port 22\n',
        },
        {
          exitCode: 0,
          stdout: 'POLO_RELEASE_JOB_STATUS=success\n',
        },
      ],
    })

    expect(run.status).toBe(0)
    expect(run.stdout).toBe('POLO_RELEASE_JOB_STATUS=success\n')
    expect(run.callCount).toBe(2)
    expect(run.stderr).toContain('(attempt 1/8); retrying in 0s')
    expect(run.remainingTempFiles).toEqual([])
  })

  it('never retries non-255 remote command failures even if stderr mentions Connection reset by peer', () => {
    const run = runWithStubSsh({
      attempts: [
        {
          exitCode: 1,
          stdout: 'partial-app-output\n',
          stderr: 'fetch failed: Connection reset by peer\n',
        },
        {
          exitCode: 0,
          stdout: 'should-never-run\n',
        },
      ],
    })

    expect(run.status).toBe(1)
    expect(run.stdout).toBe('partial-app-output\n')
    expect(run.stderr).toBe('fetch failed: Connection reset by peer\n')
    expect(run.callCount).toBe(1)
    expect(run.remainingTempFiles).toEqual([])
  })

  it('never retries exit 255 when stdout is non-empty (remote execution already produced output)', () => {
    const run = runWithStubSsh({
      attempts: [
        {
          exitCode: 255,
          stdout: 'already-started-output\n',
          stderr: 'Connection reset by 111.230.240.195 port 22\n',
        },
        {
          exitCode: 0,
          stdout: 'should-never-run\n',
        },
      ],
    })

    expect(run.status).toBe(255)
    expect(run.stdout).toBe('already-started-output\n')
    expect(run.stderr).toBe('Connection reset by 111.230.240.195 port 22\n')
    expect(run.callCount).toBe(1)
    expect(run.remainingTempFiles).toEqual([])
  })

  it('never retries exit 255 authentication failures such as Permission denied (publickey).', () => {
    const run = runWithStubSsh({
      attempts: [
        {
          exitCode: 255,
          stderr: 'Permission denied (publickey).\n',
        },
        {
          exitCode: 0,
          stdout: 'should-never-run\n',
        },
      ],
    })

    expect(run.status).toBe(255)
    expect(run.stdout).toBe('')
    expect(run.stderr).toBe('Permission denied (publickey).\n')
    expect(run.callCount).toBe(1)
    expect(run.remainingTempFiles).toEqual([])
  })

  it('returns exit 255 and final stderr after exhausting UPDATES_SSH_MAX_ATTEMPTS', () => {
    const run = runWithStubSsh({
      env: {
        UPDATES_SSH_MAX_ATTEMPTS: '3',
      },
      attempts: [
        {
          exitCode: 255,
          stderr: 'kex_exchange_identification: read: Connection reset by peer (1)\n',
        },
        {
          exitCode: 255,
          stderr: 'kex_exchange_identification: read: Connection reset by peer (2)\n',
        },
        {
          exitCode: 255,
          stderr: 'Connection reset by 111.230.240.195 port 22 (final)\n',
        },
      ],
    })

    expect(run.status).toBe(255)
    expect(run.stdout).toBe('')
    expect(run.callCount).toBe(3)
    expect(run.stderr).toContain('(attempt 1/3); retrying in 0s')
    expect(run.stderr).toContain('(attempt 2/3); retrying in 0s')
    expect(run.stderr).not.toContain('(attempt 3/3)')
    expect(run.stderr).toContain('Connection reset by 111.230.240.195 port 22 (final)\n')
    expect(run.remainingTempFiles).toEqual([])
  })
})
