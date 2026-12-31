/**
 * POO-669 C2 — external access 命令自测（假 WsRpcServer 夹具 + 真 CLI 模块）。
 *
 * 覆盖 AC-C2-1..17 的单元/集成层：token 规则、退出码映射、超时计算、
 * cli-pair.json 权限与形状、pair/unpair/cap 全流程、Polo 未运行三态、
 * --wait 探针。真 CLI 进程冒烟见 external-access/smoke.polo.test.ts。
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, existsSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import {
  readElectronRuntimeDiscovery,
  writeElectronRuntimeDiscovery,
} from '@polo-ai/shared/runtime-discovery'
import type { CapabilityInvokeResult, CapabilityListEntry } from '@polo-ai/shared/protocol'
import { version as cliVersion } from '../../package.json'
import { runExternalAccessCommand, type ExternalAccessArgs } from './commands.ts'
import {
  EXT_ACCESS_EXIT,
  CliUsageError,
  PoloUnavailableError,
  extAccessExitForCode,
} from './exit-codes.ts'
import {
  readCliPairFile,
  removeCliPairFile,
  writeCliPairFile,
  type CliPairFile,
} from './pair-store.ts'
import { computeInvokeTimeoutMs, buildInvokeArgs, parseTimeoutSeconds, CAP_USAGE_MESSAGE } from './commands.ts'
import { defaultLaunch, ensurePoloEndpoint, setTestLaunchOverride } from './polo-launch.ts'
import { createFakePoloServer, type FakePoloServer } from './__fixtures__/fake-polo-server.ts'
import { CLI_CAPABILITY_IDS } from './capability-ids.ts'
import { CAPABILITY_MANIFEST } from '@polo-ai/shared/capabilities'

setupI18n()

// ---------------------------------------------------------------------------
// 夹具环境：隔离 config dir / pair file / discovery file
// ---------------------------------------------------------------------------

const tempRoot = mkdtempSync(join(tmpdir(), 'polo-ext-access-'))
process.env.POLO_AI_CONFIG_DIR = tempRoot
process.env.POLO_AI_PAIR_FILE = join(tempRoot, 'external-access', 'cli-pair.json')
process.env.POLO_AI_RUNTIME_DISCOVERY_FILE = join(tempRoot, 'runtime', 'electron.json')

const SERVER_TOKEN = 'fake-discovery-server-token'
const PAIR_SECRET = 'fake-pair-secret-0123456789abcdef'
const PAIR_ID = '8f0c1e5a-1111-4222-8333-444444444444'

let server: FakePoloServer | null = null
const launchedCommands: string[][] = []

beforeEach(() => {
  launchedCommands.length = 0
  setTestLaunchOverride((command) => {
    launchedCommands.push(command)
  })
})

afterEach(() => {
  server?.close()
  server = null
  setTestLaunchOverride(null)
  removeCliPairFile()
})

afterEach(() => {
  rmSync(join(tempRoot, 'runtime'), { recursive: true, force: true })
})

// ---------------------------------------------------------------------------
// 输出捕获
// ---------------------------------------------------------------------------

async function captureOutputs(fn: () => Promise<number>): Promise<{ code: number; stdout: string; stderr: string }> {
  let stdout = ''
  let stderr = ''
  const originalOut = process.stdout.write
  const originalErr = process.stderr.write
  process.stdout.write = ((chunk: string | Uint8Array) => {
    stdout += String(chunk)
    return true
  }) as typeof process.stdout.write
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr += String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    const code = await fn()
    return { code, stdout, stderr }
  } finally {
    process.stdout.write = originalOut
    process.stderr.write = originalErr
  }
}

function parseLastError(stderr: string): { code: string; message: string; hint?: string; data?: unknown } {
  const lines = stderr.trim().split('\n').filter(Boolean)
  const line = lines[lines.length - 1]!
  return JSON.parse(line).error
}

/** 轮询等待测试侧条件成立（fake server 的异步记录）。 */
async function waitFor(predicate: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('waitFor: condition not met in time')
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function baseArgs(overrides: Partial<ExternalAccessArgs>): ExternalAccessArgs {
  return {
    command: 'cap',
    url: '',
    token: '',
    explicitUrl: false,
    explicitToken: false,
    timeout: 10_000,
    json: false,
    quiet: false,
    noLaunch: true,
    wait: false,
    capArgPairs: [],
    rest: [],
    ...overrides,
  }
}

function writeDiscovery(url: string, token: string, version: string = cliVersion): void {
  writeElectronRuntimeDiscovery(
    { pid: process.pid, url, token, version },
    { path: process.env.POLO_AI_RUNTIME_DISCOVERY_FILE },
  )
}

function discoveryStillIntact(): boolean {
  const result = readElectronRuntimeDiscovery({ expectedVersion: cliVersion, cleanupStale: false })
  return result.status === 'available'
}

function samplePairFile(overrides?: Partial<CliPairFile>): CliPairFile {
  return {
    v: 1,
    pairId: PAIR_ID,
    secret: PAIR_SECRET,
    name: 'old-terminal',
    workspaceId: 'ws-approved',
    pairedAt: '2026-12-30T00:00:00.000Z',
    poloVersion: cliVersion,
    ...overrides,
  }
}

const CAPABILITY_ENTRY = (overrides?: Partial<CapabilityListEntry>): CapabilityListEntry => ({
  id: 'project.list',
  domain: 'project',
  risk: 'standard',
  chat: true,
  cli: true,
  status: 'exposed',
  supportsWait: false,
  summaryKey: 'capability.project.list.title',
  ...overrides,
})

// ---------------------------------------------------------------------------
// exit-code mapping（AC-C2-14，按 r2.1 修正 3 后的表）
// ---------------------------------------------------------------------------

describe('exit code mapping (patch 24 + r2.1 fix 3)', () => {
  it('maps pairing codes to 3', () => {
    expect(extAccessExitForCode('EXT_ACCESS_PAIR_REQUIRED')).toBe(3)
    expect(extAccessExitForCode('EXT_ACCESS_PAIR_EXPIRED')).toBe(3)
    expect(extAccessExitForCode('EXT_ACCESS_PAIR_REVOKED')).toBe(3)
    expect(extAccessExitForCode('EXT_ACCESS_PAIR_PENDING')).toBe(3)
    expect(extAccessExitForCode('AUTH_FAILED')).toBe(3)
  })

  it('maps Polo unavailable codes to 4', () => {
    expect(extAccessExitForCode('POLO_NOT_RUNNING')).toBe(4)
    expect(extAccessExitForCode('POLO_STARTING')).toBe(4)
    expect(extAccessExitForCode('LAUNCH_UNAVAILABLE')).toBe(4)
    expect(extAccessExitForCode('VERSION_INCOMPATIBLE')).toBe(4)
    expect(extAccessExitForCode('PROTOCOL_VERSION_UNSUPPORTED')).toBe(4)
    expect(extAccessExitForCode('SERVER_VERSION_UNVERIFIED')).toBe(4)
    expect(extAccessExitForCode('CHANNEL_NOT_FOUND')).toBe(4)
  })

  it('maps usage/unknown codes to 2', () => {
    expect(extAccessExitForCode('EXT_ACCESS_CAPABILITY_UNKNOWN')).toBe(2)
    expect(extAccessExitForCode('validation_error')).toBe(2)
    expect(extAccessExitForCode('USAGE_ERROR')).toBe(2)
  })

  it('maps denied/policy codes to 5', () => {
    for (const code of [
      'EXT_ACCESS_DISABLED',
      'EXT_ACCESS_RENDERER_REQUIRED',
      'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
      'EXT_ACCESS_SCOPE_REQUIRED',
      'EXT_ACCESS_WORKSPACE_REQUIRED',
      'EXT_ACCESS_CONFIRM_DENIED',
      'EXT_ACCESS_CONFIRM_TIMEOUT',
      'EXT_ACCESS_CONFIRM_UNAVAILABLE',
      'EXT_ACCESS_RATE_LIMITED',
      'EXT_ACCESS_CAPABILITY_UNAVAILABLE',
    ]) {
      expect(extAccessExitForCode(code)).toBe(5)
    }
  })

  it('maps client-side request timeouts to 5 (review P2-2, not INTERNAL_ERROR 1)', () => {
    expect(extAccessExitForCode('REQUEST_TIMEOUT')).toBe(5)
  })

  it('maps conflict and service passthrough codes to 6', () => {
    expect(extAccessExitForCode('EXT_ACCESS_CONFLICT')).toBe(6)
    expect(extAccessExitForCode('pm_scope_changed')).toBe(6)
    expect(extAccessExitForCode('prj_name_conflict')).toBe(6)
    expect(extAccessExitForCode('pc_some_failure')).toBe(6)
  })
})

// ---------------------------------------------------------------------------
// invoke 超时计算（AC-C2-10）
// ---------------------------------------------------------------------------

describe('invoke timeout math (patch 23 / AC-C2-10)', () => {
  it('standard floor is 60s and honors a larger global --timeout', () => {
    expect(computeInvokeTimeoutMs({ capabilityId: 'project.create', risk: 'standard', globalTimeoutMs: 10_000, confirmTimeoutSec: 150 })).toBe(60_000)
    expect(computeInvokeTimeoutMs({ capabilityId: 'project.create', risk: 'standard', globalTimeoutMs: 120_000, confirmTimeoutSec: 150 })).toBe(120_000)
  })

  it('high risk adds the confirm window (confirm-timeout 30 → ≥90s)', () => {
    expect(computeInvokeTimeoutMs({ capabilityId: 'connector.feishu.connect', risk: 'high', globalTimeoutMs: 10_000, confirmTimeoutSec: 30 })).toBe(90_000)
    expect(computeInvokeTimeoutMs({ capabilityId: 'connector.feishu.connect', risk: 'high', globalTimeoutMs: 10_000, confirmTimeoutSec: 150 })).toBe(210_000)
  })

  it('library.upload owns a 600s budget', () => {
    expect(computeInvokeTimeoutMs({ capabilityId: 'library.upload', risk: 'standard', globalTimeoutMs: 10_000, confirmTimeoutSec: 150 })).toBe(600_000)
    expect(computeInvokeTimeoutMs({ capabilityId: 'library.upload', risk: 'standard', globalTimeoutMs: 700_000, confirmTimeoutSec: 150 })).toBe(700_000)
  })
})

// ---------------------------------------------------------------------------
// cap 入参（AC-C2-7）
// ---------------------------------------------------------------------------

describe('cap args parsing (AC-C2-7)', () => {
  it('-a key=value and --args json produce equivalent arguments', () => {
    const viaJson = buildInvokeArgs('{"name":"My Project","count":3,"flag":true}', [])
    const viaPairs = buildInvokeArgs(undefined, ['name=My Project', 'count=3', 'flag=true'])
    expect(viaPairs).toEqual(viaJson)
  })

  it('-a pairs override --args keys', () => {
    expect(buildInvokeArgs('{"name":"a"}', ['name=b'])).toEqual({ name: 'b' })
  })

  it('rejects non-object --args and malformed pairs', () => {
    expect(() => buildInvokeArgs('[1,2]', [])).toThrow(CliUsageError)
    expect(() => buildInvokeArgs('not-json', [])).toThrow(CliUsageError)
    expect(() => buildInvokeArgs(undefined, ['noequalssign'])).toThrow(CliUsageError)
    expect(() => buildInvokeArgs(undefined, ['=value'])).toThrow(CliUsageError)
  })

  it('validates confirm-timeout bounds 1..600', () => {
    expect(parseTimeoutSeconds(undefined, '--confirm-timeout', 150, 600)).toBe(150)
    expect(parseTimeoutSeconds(1, '--confirm-timeout', 150, 600)).toBe(1)
    expect(parseTimeoutSeconds(600, '--confirm-timeout', 150, 600)).toBe(600)
    expect(() => parseTimeoutSeconds(0, '--confirm-timeout', 150, 600)).toThrow(CliUsageError)
    expect(() => parseTimeoutSeconds(601, '--confirm-timeout', 150, 600)).toThrow(CliUsageError)
    expect(() => parseTimeoutSeconds(Number.NaN, '--confirm-timeout', 150, 600)).not.toThrow()
  })

  it('usage error for cap without subcommand', () => {
    expect(CAP_USAGE_MESSAGE).toContain('polo cap list')
  })
})

// ---------------------------------------------------------------------------
// cli-pair.json（AC-C2-2 / AC-C2-16）
// ---------------------------------------------------------------------------

describe('cli-pair file store (patch 26)', () => {
  it('writes 0600 file inside a 0700 directory and reads back', () => {
    const path = writeCliPairFile(samplePairFile())
    expect(path).toBe(process.env.POLO_AI_PAIR_FILE!)
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
    }
    const { pair } = readCliPairFile()
    expect(pair).toEqual(samplePairFile())
  })

  it('treats corrupted or wrong-shaped files as unpaired with a warning', () => {
    mkdirSync(join(process.env.POLO_AI_PAIR_FILE!, '..'), { recursive: true })
    writeFileSync(process.env.POLO_AI_PAIR_FILE!, 'not-json{')
    const corrupted = readCliPairFile()
    expect(corrupted.pair).toBeNull()
    expect(corrupted.warning).toContain('corrupted')

    writeFileSync(process.env.POLO_AI_PAIR_FILE!, JSON.stringify({ v: 2, pairId: 'x' }))
    const wrongShape = readCliPairFile()
    expect(wrongShape.pair).toBeNull()
    expect(wrongShape.warning).toContain('unexpected shape')
  })

  it('remove is idempotent', () => {
    writeCliPairFile(samplePairFile())
    expect(removeCliPairFile()).toBe(true)
    expect(removeCliPairFile()).toBe(false)
    expect(readCliPairFile().pair).toBeNull()
  })

  it('does not tighten permissions of a pre-existing directory (review P3 chmod)', () => {
    if (process.platform === 'win32') return
    const sharedDir = join(tempRoot, 'shared-existing')
    mkdirSync(sharedDir, { recursive: true })
    chmodSync(sharedDir, 0o755)
    const path = writeCliPairFile(samplePairFile(), { path: join(sharedDir, 'cli-pair.json') })
    // 已存在的目录保持原权限（可能共享），只收紧本进程新建的目录。
    expect(statSync(sharedDir).mode & 0o777).toBe(0o755)
    expect(statSync(path).mode & 0o777).toBe(0o600)
    // 新建目录仍是 0700。
    const freshDir = join(tempRoot, 'fresh-nested', 'leaf')
    const freshPath = writeCliPairFile(samplePairFile(), { path: join(freshDir, 'cli-pair.json') })
    expect(statSync(freshDir).mode & 0o777).toBe(0o700)
    expect(statSync(freshPath).mode & 0o777).toBe(0o600)
  })
})

// ---------------------------------------------------------------------------
// capability-ids 探针（CI 规则启用的前提）
// ---------------------------------------------------------------------------

describe('CLI capability id table (CI probe)', () => {
  it('equals exactly the manifest cli:true set', () => {
    const expected = new Set(
      CAPABILITY_MANIFEST.filter((entry) => entry.status === 'exposed' && entry.exits.cli).map((entry) => entry.id),
    )
    // capability-ids.ts 现导出字面量数组（POO-667 审查 P3：冻结白名单），
    // 断言语义不变：集合相等比较走 Set 视图。
    const probe = new Set<string>(CLI_CAPABILITY_IDS)
    expect(probe.size).toBe(expected.size)
    for (const id of expected) expect(probe.has(id)).toBe(true)
    expect(probe.has('project.create')).toBe(true)
    expect(probe.has('library.search')).toBe(true)
    expect(probe.has('project.delete')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// pair（AC-C2-2 / AC-C2-3 / AC-C2-11）
// ---------------------------------------------------------------------------

describe('polo pair', () => {
  it('approves via the app, writes a 0600 pair file with patch-26 fields, uses the discovery token', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      serverVersion: '0.131.9-fake',
      pairMode: 'approve-immediately',
      approvalWorkspaceId: 'ws-approved-1',
    })
    writeDiscovery(server.url, SERVER_TOKEN)

    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'pair', rest: ['--name', 'Ci Terminal'] })),
    )

    expect(stderr).toContain('Waiting for approval')
    expect(code).toBe(0)
    expect(stdout).toContain('Paired as "Ci Terminal"')
    expect(stdout).toMatch(/pairId 8f0c1e5a|pairId [0-9a-f-]{36}/)

    // token 规则：pair 用 discovery token（legacy-cli 类）。
    expect(server.records.handshakes[0]?.callerClass).toBe('legacy-cli')
    expect(server.records.handshakes[0]?.token).toBe(SERVER_TOKEN)

    const stored = readCliPairFile().pair!
    expect(stored.v).toBe(1)
    expect(stored.name).toBe('Ci Terminal')
    expect(stored.workspaceId).toBe('ws-approved-1')
    expect(stored.poloVersion).toBe('0.131.9-fake')
    expect(stored.pairId).toBeTruthy()
    expect(new Date(stored.pairedAt).toString()).not.toContain('Invalid')
    // 32B secret → base64 44 字符；上传的是 sha256，不透传原文。
    expect(Buffer.from(stored.secret, 'base64').length).toBe(32)
    const request = server.records.pairRequests[0]!
    expect(request.secretHash).toBe(createHash('sha256').update(stored.secret, 'utf8').digest('hex'))
    expect(request.name).toBe('Ci Terminal')
    expect(request.pid).toBe(process.pid)
    const path = process.env.POLO_AI_PAIR_FILE!
    if (process.platform !== 'win32') {
      expect(statSync(path).mode & 0o777).toBe(0o600)
      expect(statSync(join(path, '..')).mode & 0o777).toBe(0o700)
    }
  }, 30_000)

  it('deny → exit 3, parseable stderr JSON, pre-existing file untouched (AC-C2-3/11)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairMode: 'deny',
      approveAfterMs: 50,
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    const existing = writeCliPairFile(samplePairFile())

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'pair' })),
    )

    expect(code).toBe(3)
    const error = parseLastError(stderr)
    expect(error.code).toBe('PAIR_DENIED')
    expect(error.hint).toContain('polo pair')
    const after = JSON.parse(readFileSync(existing, 'utf8')) as CliPairFile
    expect(after.pairId).toBe(PAIR_ID)
  }, 30_000)

  it('timeout with --approve-timeout 1 → exit 3 (AC-C2-11)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, pairMode: 'never' })
    writeDiscovery(server.url, SERVER_TOKEN)

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'pair', approveTimeout: 1 })),
    )

    expect(code).toBe(3)
    expect(parseLastError(stderr).code).toBe('PAIR_TIMEOUT')
    expect(existsSync(process.env.POLO_AI_PAIR_FILE!)).toBe(false)
  }, 30_000)

  it('rate-limited and disabled → exit 5 (AC-C2-14 pair row)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, pairMode: 'rate-limited' })
    writeDiscovery(server.url, SERVER_TOKEN)
    const limited = await captureOutputs(() => runExternalAccessCommand(baseArgs({ command: 'pair' })))
    expect(limited.code).toBe(5)
    expect(parseLastError(limited.stderr).code).toBe('EXT_ACCESS_RATE_LIMITED')
    server.close()

    server = createFakePoloServer({ serverToken: SERVER_TOKEN, pairMode: 'disabled' })
    writeDiscovery(server.url, SERVER_TOKEN)
    const disabled = await captureOutputs(() => runExternalAccessCommand(baseArgs({ command: 'pair' })))
    expect(disabled.code).toBe(5)
    expect(parseLastError(disabled.stderr).code).toBe('EXT_ACCESS_DISABLED')
  }, 30_000)

  it('no discovery + --no-launch → exit 4 POLO_NOT_RUNNING, stdout clean (AC-C2-4)', async () => {
    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'pair' })),
    )
    expect(code).toBe(4)
    expect(stdout).toBe('')
    expect(stderr).toContain('not running')
    const error = parseLastError(stderr)
    expect(error.code).toBe('POLO_NOT_RUNNING')
  }, 30_000)

  it('Polo exits mid-pairing → exit 4 POLO_NOT_RUNNING, no PAIR_TIMEOUT spin (review P2-2)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, pairMode: 'never' })
    writeDiscovery(server.url, SERVER_TOKEN)

    const run = captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'pair', approveTimeout: 30 })),
    )
    await waitFor(() => server!.records.pairRequests.length > 0)
    server.closeConnections()
    const { code, stderr } = await run

    expect(code).toBe(4)
    expect(parseLastError(stderr).code).toBe('POLO_NOT_RUNNING')
  }, 30_000)

  it('explicit --url to a version-less server writes a readable pair file (review P3 sentinel)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairMode: 'approve-immediately',
      omitServerVersion: true,
    })
    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'pair', url: server.url, token: SERVER_TOKEN })),
    )
    expect(code).toBe(0)
    expect(stderr).not.toContain('Error')
    const stored = readCliPairFile().pair!
    expect(stored.poloVersion).toBe('unknown')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// unpair（AC-C2-12 / r2.1 修正 3）
// ---------------------------------------------------------------------------

describe('polo unpair', () => {
  it('running Polo: server revoke + local delete + exit 0, uses the pair secret', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      pairId: PAIR_ID,
      pairMode: 'approve-immediately',
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'unpair' })),
    )

    expect(code).toBe(0)
    expect(stdout).toContain(`Unpaired (pairId ${PAIR_ID})`)
    expect(existsSync(process.env.POLO_AI_PAIR_FILE!)).toBe(false)
    expect(server.records.revokePairIds).toEqual([PAIR_ID])
    expect(server.records.handshakes[0]?.callerClass).toBe('paired')
    expect(server.records.handshakes[0]?.token).toBe(PAIR_SECRET)
    expect(stderr).not.toContain('may still exist')
  }, 30_000)

  it('Polo not running: local delete + stderr note + exit 0 (AC-C2-12)', async () => {
    writeCliPairFile(samplePairFile())
    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'unpair' })),
    )
    expect(code).toBe(0)
    expect(stdout).toContain(`Unpaired (pairId ${PAIR_ID})`)
    expect(stderr).toContain('may still exist')
    expect(existsSync(process.env.POLO_AI_PAIR_FILE!)).toBe(false)
  }, 30_000)

  it('handshake AUTH_FAILED: local delete + note + exit 0 (r2.1 fix 3), no revoke call', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: 'a-completely-different-secret',
      pairId: PAIR_ID,
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'unpair' })),
    )

    expect(code).toBe(0)
    expect(stderr).toContain('no longer recognizes')
    expect(existsSync(process.env.POLO_AI_PAIR_FILE!)).toBe(false)
    expect(server.records.revokePairIds).toEqual([])
    expect(server.records.handshakes[0]?.callerClass).toBe('rejected')
  }, 30_000)

  it('not paired locally: note only, exit 0', async () => {
    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'unpair' })),
    )
    expect(code).toBe(0)
    expect(stdout).toBe('')
    expect(stderr).toContain('not paired')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// cap list（AC-C2-15）
// ---------------------------------------------------------------------------

describe('polo cap list', () => {
  it('works unpaired over the discovery token; outputs the patch-07 row shape', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      capabilities: [
        CAPABILITY_ENTRY(),
        CAPABILITY_ENTRY({ id: 'library.search', domain: 'library', chat: false, summaryKey: 'capability.library.search.title' }),
        CAPABILITY_ENTRY({ id: 'project.delete', status: 'not_exposed', cli: false }),
      ],
    })
    writeDiscovery(server.url, SERVER_TOKEN)

    const { code, stdout } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['list'] })),
    )

    expect(code).toBe(0)
    expect(server.records.handshakes[0]).toMatchObject({ callerClass: 'legacy-cli', token: SERVER_TOKEN })
    expect(stdout).toContain('project.list')
    expect(stdout).not.toContain('project.delete')

    const json = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['list'], json: true })),
    )
    const rows = JSON.parse(json.stdout) as Array<Record<string, unknown>>
    expect(rows.map((row) => row.id)).toEqual(['project.list', 'library.search'])
    for (const row of rows) {
      expect(Object.keys(row).sort()).toEqual(['chat', 'cli', 'domain', 'id', 'risk', 'status', 'summary', 'supportsWait'])
    }
  }, 30_000)

  it('--all includes not_exposed rows (如实输出不宣称覆盖)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      capabilities: [
        CAPABILITY_ENTRY(),
        CAPABILITY_ENTRY({ id: 'project.delete', status: 'not_exposed', cli: false }),
      ],
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    const { code, stdout } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['list', '--all'], json: true })),
    )
    expect(code).toBe(0)
    const rows = JSON.parse(stdout) as Array<{ id: string; status: string }>
    expect(rows.map((row) => row.id)).toEqual(['project.list', 'project.delete'])
    expect(rows[1]!.status).toBe('not_exposed')
  }, 30_000)

  it('summary: i18n via summaryKey, legacy summary-string fallback (review i18n summaryKey)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      capabilities: [
        CAPABILITY_ENTRY(),
        {
          ...CAPABILITY_ENTRY({ id: 'library.search', domain: 'library', chat: false }),
          summaryKey: '',
          summary: 'Search the library (legacy text)',
        } as unknown as CapabilityListEntry,
      ],
    })
    writeDiscovery(server.url, SERVER_TOKEN)

    const { code, stdout } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['list'], json: true })),
    )
    expect(code).toBe(0)
    const rows = JSON.parse(stdout) as Array<{ id: string; summary: string }>
    // 有 key 用 key（i18n 渲染，不透出键名）。
    expect(rows[0]!.summary).not.toBe('capability.project.list.title')
    expect(rows[0]!.summary).toBe(i18n.t('capability.project.list.title'))
    // 无 key 回退旧 summary 字符串字段。
    expect(rows[1]!.summary).toBe('Search the library (legacy text)')
  }, 30_000)

  it('old Polo (CHANNEL_NOT_FOUND) → exit 4 with upgrade hint (AC-C2-14 row 3)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, legacyExtAccessMissing: true })
    writeDiscovery(server.url, SERVER_TOKEN)
    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['list'] })),
    )
    expect(code).toBe(4)
    const error = parseLastError(stderr)
    expect(error.code).toBe('CHANNEL_NOT_FOUND')
    expect(error.hint).toContain('Upgrade')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// cap <id>（AC-C2-1 / AC-C2-5 / AC-C2-6 / AC-C2-7 / AC-C2-9 / AC-C2-14）
// ---------------------------------------------------------------------------

describe('polo cap <id>', () => {
  it('no local pair file → exit 3 without any connection (AC-C2-1, patch 25)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN })
    writeDiscovery(server.url, SERVER_TOKEN)

    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.create'] })),
    )

    expect(code).toBe(3)
    expect(stdout).toBe('')
    expect(server.records.handshakes.length).toBe(0)
    const error = parseLastError(stderr)
    expect(error.code).toBe('EXT_ACCESS_PAIR_REQUIRED')
    expect(error.hint).toContain('polo pair')
  }, 30_000)

  it('invokes with the pair secret and patch-25 workspace precedence (AC-C2-9)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      pairId: PAIR_ID,
      invokeResults: {
        'project.create': { ok: true, data: { projectId: 'p-1' }, message: 'created' },
      },
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stdout } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({
        command: 'cap',
        rest: ['project.create'],
        capArgsJson: '{"name":"My Project"}',
      })),
    )

    expect(code).toBe(0)
    const result = JSON.parse(stdout) as { ok: boolean; data: { projectId: string }; message: string }
    expect(result.ok).toBe(true)
    expect(result.data.projectId).toBe('p-1')
    expect(server.records.handshakes[0]).toMatchObject({ callerClass: 'paired', token: PAIR_SECRET, workspaceId: 'ws-approved' })
    expect(server.records.requests[0]?.channel).toBe('extAccess:invoke')
    expect(server.records.requests[0]?.args[0]).toEqual({
      capabilityId: 'project.create',
      args: { name: 'My Project' },
      workspaceId: 'ws-approved',
    })
  }, 30_000)

  it('--workspace overrides the pair-file workspace (AC-C2-9 order)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'project.list': { ok: true, data: { projects: [] }, message: 'ok' } },
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.list'], workspace: 'ws-explicit' })),
    )
    expect(code).toBe(0)
    expect(server.records.handshakes[0]?.workspaceId).toBe('ws-explicit')
    expect((server.records.requests[0]?.args[0] as { workspaceId?: string }).workspaceId).toBe('ws-explicit')
  }, 30_000)

  it('-a key=value equals --args on the wire (AC-C2-7)', async () => {
    const make = () => createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'project.create': { ok: true, data: {}, message: 'ok' } },
    })
    const first = make()
    writeDiscovery(first.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())
    await captureOutputs(() => runExternalAccessCommand(baseArgs({
      command: 'cap', rest: ['project.create'], capArgsJson: '{"name":"N","limit":5}',
    })))
    const viaJson = first.records.requests[0]?.args[0]
    first.close()

    const second = make()
    writeDiscovery(second.url, SERVER_TOKEN)
    await captureOutputs(() => runExternalAccessCommand(baseArgs({
      command: 'cap', rest: ['project.create'], capArgPairs: ['name=N', 'limit=5'],
    })))
    const viaPairs = second.records.requests[0]?.args[0]
    second.close()
    server = null

    expect(viaPairs).toEqual(viaJson)
  }, 30_000)

  it('unknown capability → server CAPABILITY_UNKNOWN → exit 2 (AC-C2-14)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, pairSecret: PAIR_SECRET })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.nonexistent'] })),
    )
    expect(code).toBe(2)
    const error = parseLastError(stderr)
    expect(error.code).toBe('EXT_ACCESS_CAPABILITY_UNKNOWN')
    expect(error.hint).toContain('polo cap list')
  }, 30_000)

  it('revoked pair → handshake AUTH_FAILED → exit 3, pair file deleted, discovery intact (AC-C2-5/9)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      pairId: PAIR_ID,
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())
    server.markRevoked()

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.create'] })),
    )

    expect(code).toBe(3)
    expect(parseLastError(stderr).code).toBe('AUTH_FAILED')
    expect(existsSync(process.env.POLO_AI_PAIR_FILE!)).toBe(false)
    // discovery 是既有命令的命脉：cap 的 pair-token 失败不删它。
    expect(discoveryStillIntact()).toBe(true)
  }, 30_000)

  it('high-risk confirm three states → 0 / 5 / 5 (AC-C2-6)', async () => {
    const make = (result: CapabilityInvokeResult) => createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'connector.feishu.connect': result },
    })

    server = make({ ok: true, data: { started: true }, message: 'connecting started' })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())
    const approved = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['connector.feishu.connect'] })))
    expect(approved.code).toBe(0)
    expect(JSON.parse(approved.stdout).ok).toBe(true)
    server.close()

    server = make({ ok: false, error: 'EXT_ACCESS_CONFIRM_DENIED', message: 'denied by user' })
    writeDiscovery(server.url, SERVER_TOKEN)
    const denied = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['connector.feishu.connect'] })))
    expect(denied.code).toBe(5)
    expect(parseLastError(denied.stderr).code).toBe('EXT_ACCESS_CONFIRM_DENIED')
    server.close()

    server = make({ ok: false, error: 'EXT_ACCESS_CONFIRM_TIMEOUT', message: 'confirmation timed out' })
    writeDiscovery(server.url, SERVER_TOKEN)
    const timedOut = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['connector.feishu.connect'] })))
    expect(timedOut.code).toBe(5)
    server = null
  }, 30_000)

  it('CONFLICT → exit 6 with data passthrough; DISABLED → 5; service code → 6 (AC-C2-14)', async () => {
    const make = (result: CapabilityInvokeResult) => createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'library.upload': result },
    })

    server = make({
      ok: false,
      error: 'EXT_ACCESS_CONFLICT',
      message: 'same-name assets exist',
      data: { conflicts: [{ name: 'a.pdf', assetId: 'asset-9' }] },
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())
    const conflict = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['library.upload'] })))
    expect(conflict.code).toBe(6)
    const conflictError = parseLastError(conflict.stderr)
    expect(conflictError.code).toBe('EXT_ACCESS_CONFLICT')
    expect(conflictError.data).toEqual({ conflicts: [{ name: 'a.pdf', assetId: 'asset-9' }] })
    expect(conflictError.hint).toContain('onConflict')
    server.close()

    server = make({ ok: false, error: 'EXT_ACCESS_DISABLED', message: 'disabled' })
    writeDiscovery(server.url, SERVER_TOKEN)
    const disabled = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['library.upload'] })))
    expect(disabled.code).toBe(5)
    server.close()

    server = make({ ok: false, error: 'pm_scope_changed', message: 'scope changed under you' })
    writeDiscovery(server.url, SERVER_TOKEN)
    const passthrough = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['library.upload'] })))
    expect(passthrough.code).toBe(6)
    expect(parseLastError(passthrough.stderr).message).toBe('scope changed under you')
    server = null
  }, 30_000)

  it('pair file present but Polo not running + --no-launch → exit 4 (patch 22)', async () => {
    writeCliPairFile(samplePairFile())
    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.list'] })),
    )
    expect(code).toBe(4)
    expect(parseLastError(stderr).code).toBe('POLO_NOT_RUNNING')
  }, 30_000)
})

// ---------------------------------------------------------------------------
// --wait（AC-C2-13）
// ---------------------------------------------------------------------------

describe('polo cap --wait', () => {
  it('reaches connected → exit 0, stdout is ONE CapabilityInvokeResult JSON (AC-C2-13 / review P2-6)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'connector.feishu.connect': { ok: true, data: { started: true }, message: 'started' } },
      statusStates: ['connecting', 'connected'],
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({
        command: 'cap', rest: ['connector.feishu.connect'], wait: true, waitTimeout: 20,
      })),
    )

    expect(code).toBe(0)
    // P2-6：stdout 恒一份 JSON 文档（终态探针结果），可整体 JSON.parse。
    const finalResult = JSON.parse(stdout) as CapabilityInvokeResult
    expect(finalResult.ok).toBe(true)
    expect((finalResult.data as { state?: string }).state).toBe('connected')
    // 中途主结果不再进 stdout。
    expect(stdout).not.toContain('"started"')
    expect(stderr).toContain('connecting')
    // 探针走 extAccess:invoke，每次 standard 超时。
    const probeCalls = server.records.requests.filter((request) =>
      (request.args[0] as { capabilityId?: string })?.capabilityId === 'connector.feishu.status')
    expect(probeCalls.length).toBeGreaterThanOrEqual(2)
  }, 40_000)

  it('--wait probe rides the same workspace as the main invoke (review P2-1)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'connector.feishu.connect': { ok: true, data: { started: true }, message: 'started' } },
      statusStates: ['connected'],
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile()) // pair 文件 workspaceId = ws-approved

    const { code } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({
        command: 'cap', rest: ['connector.feishu.connect'], wait: true, waitTimeout: 10, workspace: 'ws-explicit',
      })),
    )
    expect(code).toBe(0)
    const probeCalls = server.records.requests.filter((request) =>
      (request.args[0] as { capabilityId?: string })?.capabilityId === 'connector.feishu.status')
    expect(probeCalls.length).toBeGreaterThan(0)
    for (const call of probeCalls) {
      expect((call.args[0] as { workspaceId?: string }).workspaceId).toBe('ws-explicit')
    }
  }, 40_000)

  it('Polo exits mid-wait → exit 6 with POLO_NOT_RUNNING, no WAIT_TIMEOUT spin (review P2-2)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'connector.feishu.connect': { ok: true, data: { started: true }, message: 'started' } },
      statusStates: ['connecting'],
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const run = captureOutputs(() =>
      runExternalAccessCommand(baseArgs({
        command: 'cap', rest: ['connector.feishu.connect'], wait: true, waitTimeout: 30,
      })),
    )
    await waitFor(() => server!.records.requests.some((request) =>
      (request.args[0] as { capabilityId?: string })?.capabilityId === 'connector.feishu.status'))
    server.closeConnections()
    const { code, stdout, stderr } = await run

    expect(code).toBe(6)
    expect(stdout).toBe('')
    expect(parseLastError(stderr).code).toBe('POLO_NOT_RUNNING')
  }, 40_000)

  it('failed state → exit 6 (AC-C2-13)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'connector.feishu.connect': { ok: true, data: { started: true }, message: 'started' } },
      statusStates: ['failed'],
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stdout, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({
        command: 'cap', rest: ['connector.feishu.connect'], wait: true, waitTimeout: 10,
      })),
    )
    expect(code).toBe(6)
    expect(stdout).toContain('"failed"')
    expect(stderr).not.toContain('WAIT_TIMEOUT')
  }, 40_000)

  it('wait timeout → exit 6 with WAIT_TIMEOUT (AC-C2-13)', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      invokeResults: { 'connector.feishu.connect': { ok: true, data: { started: true }, message: 'started' } },
      statusStates: ['connecting'],
    })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({
        command: 'cap', rest: ['connector.feishu.connect'], wait: true, waitTimeout: 1,
      })),
    )
    expect(code).toBe(6)
    expect(parseLastError(stderr).code).toBe('WAIT_TIMEOUT')
  }, 40_000)

  it('--wait on a capability without a wait probe → usage exit 2 (AC-C2-13)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, pairSecret: PAIR_SECRET })
    writeDiscovery(server.url, SERVER_TOKEN)
    writeCliPairFile(samplePairFile())

    const { code, stderr } = await captureOutputs(() =>
      runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.create'], wait: true })),
    )
    expect(code).toBe(2)
    expect(parseLastError(stderr).code).toBe('USAGE_ERROR')
    expect(server.records.handshakes.length).toBe(0)
  }, 30_000)
})

// ---------------------------------------------------------------------------
// 通道字面量面（AC-C2-15：cap 三命令不触碰 window:switchWorkspace）
// ---------------------------------------------------------------------------

describe('channel surface (AC-C2-15)', () => {
  it('pair/unpair/cap never call window:switchWorkspace', async () => {
    server = createFakePoloServer({
      serverToken: SERVER_TOKEN,
      pairSecret: PAIR_SECRET,
      pairId: PAIR_ID,
      pairMode: 'approve-immediately',
      approvalWorkspaceId: 'ws-x',
      invokeResults: { 'project.list': { ok: true, data: {}, message: 'ok' } },
      capabilities: [CAPABILITY_ENTRY()],
    })
    writeDiscovery(server.url, SERVER_TOKEN)

    await captureOutputs(() => runExternalAccessCommand(baseArgs({ command: 'pair' })))
    await captureOutputs(() => runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['list'] })))
    await captureOutputs(() => runExternalAccessCommand(baseArgs({ command: 'cap', rest: ['project.list'] })))
    await captureOutputs(() => runExternalAccessCommand(baseArgs({ command: 'unpair' })))

    const channels = server.records.requests.map((request) => request.channel)
    expect(channels).not.toContain('window:switchWorkspace')
    const allowed = new Set([
      'extAccess:pairRequest',
      'extAccess:pairStatus',
      'extAccess:capabilities',
      'extAccess:invoke',
      'extAccess:revokePair',
      'workspaces:get',
    ])
    for (const channel of channels) expect(allowed.has(channel)).toBe(true)
  }, 60_000)
})

// ---------------------------------------------------------------------------
// Polo 未运行三态（AC-C2-17；进度只在 stderr）
// ---------------------------------------------------------------------------

describe('Polo not-running three states (patch 22 / AC-C2-17)', () => {
  it('LAUNCH_UNAVAILABLE when the platform has no launchable App (Linux without AppImage)', async () => {
    let caught: unknown
    try {
      await ensurePoloEndpoint(
        { url: '', token: '', explicitToken: false },
        { platform: 'linux', env: {}, noLaunch: false },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PoloUnavailableError)
    expect((caught as PoloUnavailableError).code).toBe('LAUNCH_UNAVAILABLE')
    expect(extAccessExitForCode('LAUNCH_UNAVAILABLE')).toBe(EXT_ACCESS_EXIT.unavailable)
  }, 30_000)

  it('LAUNCH_UNAVAILABLE on Windows without POLO_AI_DESKTOP_EXECUTABLE (AC-C2-17)', async () => {
    let caught: unknown
    try {
      await ensurePoloEndpoint(
        { url: '', token: '', explicitToken: false },
        { platform: 'win32', env: {}, noLaunch: false },
      )
    } catch (error) {
      caught = error
    }
    expect((caught as PoloUnavailableError).code).toBe('LAUNCH_UNAVAILABLE')
  }, 30_000)

  it('POLO_STARTING after the 45s window; progress goes only to stderr; launch command per platform', async () => {
    let stderrText = ''
    const originalErr = process.stderr.write
    process.stderr.write = ((chunk: string | Uint8Array) => {
      stderrText += String(chunk)
      return true
    }) as typeof process.stderr.write
    let caught: unknown
    try {
      await ensurePoloEndpoint(
        { url: '', token: '', explicitToken: false },
        { platform: 'darwin', env: {}, noLaunch: false, launchReadyTimeoutMs: 200, pollIntervalMs: 50 },
      )
    } catch (error) {
      caught = error
    } finally {
      process.stderr.write = originalErr
    }
    expect(launchedCommands[0]).toEqual(['open', '-a', 'Polo AI'])
    expect(caught).toBeInstanceOf(PoloUnavailableError)
    expect((caught as PoloUnavailableError).code).toBe('POLO_STARTING')
    // 「仍在启动中」文案随错误消息走（命令层写 stderr；进度只写 stderr）。
    expect((caught as PoloUnavailableError).message).toContain('still starting')
    expect(stderrText).toContain('not running')
    expect(stderrText).toContain('Launching')
  }, 30_000)

  // darwin `open` 语义：仅在 darwin 上跑（其余平台无 `open`）。
  it.skipIf(process.platform !== 'darwin')('darwin `open` failure → LAUNCH_UNAVAILABLE immediately (review P2-3)', async () => {
    // open -a 找不到应用：非零退出 → 不再空等就绪窗口后误报 POLO_STARTING。
    let caught: unknown
    try {
      defaultLaunch(['open', '-a', 'Polo AI __Poo669ReviewNoSuchApp__'])
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(PoloUnavailableError)
    expect((caught as PoloUnavailableError).code).toBe('LAUNCH_UNAVAILABLE')
    expect((caught as PoloUnavailableError).message).toContain('open')
  })

  it('continues once discovery appears within the window (AC-C2-4)', async () => {
    server = createFakePoloServer({ serverToken: SERVER_TOKEN, serverVersion: cliVersion })
    setTestLaunchOverride(() => {
      writeDiscovery(server!.url, SERVER_TOKEN)
    })
    const endpoint = await ensurePoloEndpoint(
      { url: '', token: '', explicitToken: false },
      { platform: 'darwin', env: {}, noLaunch: false, launchReadyTimeoutMs: 5_000, pollIntervalMs: 20 },
    )
    expect(endpoint.fromDiscovery).toBe(true)
    expect(endpoint.url).toBe(server.url)
  }, 30_000)

  it('incompatible discovery version → VERSION_INCOMPATIBLE (exit 4 family)', async () => {
    writeDiscovery('ws://127.0.0.1:1', SERVER_TOKEN, '2.0.0')
    let caught: unknown
    try {
      await ensurePoloEndpoint({ url: '', token: '', explicitToken: false }, { noLaunch: true })
    } catch (error) {
      caught = error
    }
    expect((caught as PoloUnavailableError).code).toBe('VERSION_INCOMPATIBLE')
  }, 30_000)
})
