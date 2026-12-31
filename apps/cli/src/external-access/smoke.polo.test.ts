/**
 * POO-669 C2 — 真 CLI 进程冒烟（AC-C2 证据层）。
 *
 * 用假 WsRpcServer 夹具 + `bun run src/index.ts` 子进程走真实 main()：
 * discovery 读取、退出码、stdout/stderr 纪律、cli-pair.json 落盘、
 * 既有命令不受影响。与 commands.test.ts（进程内单元/集成）互补。
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import {
  readElectronRuntimeDiscovery,
  writeElectronRuntimeDiscovery,
} from '@polo-ai/shared/runtime-discovery'
import type { CapabilityInvokeResult } from '@polo-ai/shared/protocol'
import { version as cliVersion } from '../../package.json'
import {
  createFakePoloServer,
  type FakePoloServer,
} from './__fixtures__/fake-polo-server.ts'

const SERVER_TOKEN = 'smoke-discovery-token'
const PAIR_SECRET = 'smoke-pair-secret-0123456789ab'
const PAIR_ID = '9a1b2c3d-1111-4222-8333-444444444444'

const tempRoot = mkdtempSync(join(tmpdir(), 'polo-ext-access-smoke-'))
const discoveryPath = join(tempRoot, 'runtime', 'electron.json')
const pairPath = join(tempRoot, 'external-access', 'cli-pair.json')

// 测试进程自身的 discovery/pair 读取也要落在本卡隔离目录（默认会指向
// 真实 ~/.polo-ai，读到与本测试无关的记录）。
process.env.POLO_AI_CONFIG_DIR = tempRoot
process.env.POLO_AI_PAIR_FILE = pairPath
process.env.POLO_AI_RUNTIME_DISCOVERY_FILE = discoveryPath

let server: FakePoloServer

function childEnv(extra?: Record<string, string>): Record<string, string> {
  return {
    ...process.env,
    POLO_AI_CONFIG_DIR: tempRoot,
    POLO_AI_PAIR_FILE: pairPath,
    POLO_AI_RUNTIME_DISCOVERY_FILE: discoveryPath,
    ...extra,
  } as Record<string, string>
}

interface RunResult {
  exitCode: number
  stdout: string
  stderr: string
}

async function runCli(args: string[], extraEnv?: Record<string, string>): Promise<RunResult> {
  const proc = Bun.spawn([
    'bun',
    'run',
    join(import.meta.dir, '..', 'index.ts'),
    ...args,
  ], {
    cwd: tempRoot,
    stdin: 'ignore',
    stdout: 'pipe',
    stderr: 'pipe',
    env: childEnv(extraEnv),
  })
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  return { exitCode, stdout, stderr }
}

function writeDiscovery(): void {
  writeElectronRuntimeDiscovery(
    { pid: process.pid, url: server.url, token: SERVER_TOKEN, version: cliVersion },
    { path: discoveryPath },
  )
}

function writePairFile(secret: string = PAIR_SECRET): void {
  mkdirSync(join(pairPath, '..'), { recursive: true })
  writeFileSync(pairPath, `${JSON.stringify({
    v: 1,
    pairId: PAIR_ID,
    secret,
    name: 'smoke-terminal',
    workspaceId: 'ws-smoke',
    pairedAt: new Date().toISOString(),
    poloVersion: cliVersion,
  }, null, 2)}\n`)
}

function freshServer(options?: Omit<Parameters<typeof createFakePoloServer>[0], 'serverToken'>): void {
  server?.close()
  server = createFakePoloServer({ serverToken: SERVER_TOKEN, ...options })
  writeDiscovery()
}

beforeAll(() => {
  rmSync(discoveryPath, { force: true })
  rmSync(pairPath, { force: true })
})

afterEach(() => {
  server?.close()
  server = undefined as unknown as FakePoloServer
  rmSync(discoveryPath, { force: true })
  rmSync(pairPath, { force: true })
})

afterAll(() => {
  server?.close()
  rmSync(tempRoot, { recursive: true, force: true })
})

describe('real CLI process smoke (fake Polo server)', () => {
  it('AC-C2-1: unpaired cap → exit 3, parseable stderr JSON, empty stdout', async () => {
    freshServer({ pairSecret: PAIR_SECRET, pairId: PAIR_ID })
    const { exitCode, stdout, stderr } = await runCli(['cap', 'project.create', '--args', '{"name":"X"}'])
    expect(exitCode).toBe(3)
    expect(stdout).toBe('')
    const error = JSON.parse(stderr.trim().split('\n').pop()!).error
    expect(error.code).toBe('EXT_ACCESS_PAIR_REQUIRED')
  }, 60_000)

  it('AC-C2-2/16: pair → 0600 file with patch-26 fields; corrupted file treated as unpaired', async () => {
    freshServer({ pairMode: 'approve-immediately', approvalWorkspaceId: 'ws-smoke-approved' })
    const { exitCode, stdout, stderr } = await runCli(['pair', '--name', 'Smoke Terminal'])
    expect(stderr).not.toContain('Error')
    expect(exitCode).toBe(0)
    expect(stdout).toContain('Paired as "Smoke Terminal"')
    expect(existsSync(pairPath)).toBe(true)
    expect(statSync(pairPath).mode & 0o777).toBe(0o600)
    expect(statSync(join(pairPath, '..')).mode & 0o777).toBe(0o700)
    const stored = JSON.parse(readFileSync(pairPath, 'utf8')) as Record<string, unknown>
    expect(stored).toMatchObject({
      v: 1,
      name: 'Smoke Terminal',
      workspaceId: 'ws-smoke-approved',
      poloVersion: cliVersion,
    })
    expect(Buffer.from(String(stored.secret), 'base64').length).toBe(32)
    expect(server.records.pairRequests[0]?.secretHash)
      .toBe(createHash('sha256').update(String(stored.secret), 'utf8').digest('hex'))

    // 损坏视为未配对并告警（AC-C2-16）。
    writeFileSync(pairPath, '{{broken')
    const corrupted = await runCli(['cap', 'project.create'])
    expect(corrupted.exitCode).toBe(3)
    expect(corrupted.stderr).toContain('Warning')
    expect(JSON.parse(corrupted.stderr.trim().split('\n').pop()!).error.code).toBe('EXT_ACCESS_PAIR_REQUIRED')
  }, 60_000)

  it('AC-C2-11: pair deny and approve-timeout both exit 3; no file written', async () => {
    freshServer({ pairMode: 'deny', approveAfterMs: 100 })
    const denied = await runCli(['pair'])
    expect(denied.exitCode).toBe(3)
    expect(JSON.parse(denied.stderr.trim().split('\n').pop()!).error.code).toBe('PAIR_DENIED')
    expect(existsSync(pairPath)).toBe(false)

    freshServer({ pairMode: 'never' })
    const timedOut = await runCli(['pair', '--approve-timeout', '1'])
    expect(timedOut.exitCode).toBe(3)
    expect(JSON.parse(timedOut.stderr.trim().split('\n').pop()!).error.code).toBe('PAIR_TIMEOUT')
    expect(existsSync(pairPath)).toBe(false)
  }, 90_000)

  it('AC-C2-4/17: no discovery + --no-launch → exit 4 POLO_NOT_RUNNING; stdout stays clean', async () => {
    freshServer({ pairSecret: PAIR_SECRET, pairId: PAIR_ID })
    rmSync(discoveryPath, { force: true })
    const { exitCode, stdout, stderr } = await runCli(['cap', 'list', '--no-launch'])
    expect(exitCode).toBe(4)
    expect(stdout).toBe('')
    expect(stderr).toContain('not running')
    expect(JSON.parse(stderr.trim().split('\n').pop()!).error.code).toBe('POLO_NOT_RUNNING')
  }, 60_000)

  it('AC-C2-5: revoked pair → cap exits 3 and deletes local credentials; legacy command still works', async () => {
    freshServer({ pairSecret: PAIR_SECRET, pairId: PAIR_ID })
    writePairFile()
    server.markRevoked()

    const cap = await runCli(['cap', 'project.list'])
    expect(cap.exitCode).toBe(3)
    expect(existsSync(pairPath)).toBe(false)

    // 既有命令照常：discovery 未被 cap 的 pair-token 失败牵连。
    const versions = await runCli(['versions'])
    expect(versions.exitCode).toBe(0)
    expect(versions.stdout).toContain('fake-node')
    expect(readElectronRuntimeDiscovery({ expectedVersion: cliVersion, cleanupStale: false }).status).toBe('available')
  }, 60_000)

  it('AC-C2-9: send with a stale pair secret deletes it, falls back to discovery once, then behaves like today', async () => {
    freshServer({ pairSecret: 'a-fresh-not-matching-secret', pairId: PAIR_ID })
    writePairFile()

    const { exitCode, stderr } = await runCli(['send', 'sess-1', 'hello'])
    // pair 握手被拒 → 删本地 pair 文件 → discovery 回退（legacy 类，握手成功）
    // → sessions:sendMessage 在夹具上无 handler → 按今日行为退出非零。
    expect(existsSync(pairPath)).toBe(false)
    expect(stderr).toContain('falling back')
    expect(server.records.handshakes.map((handshake) => handshake.callerClass)).toEqual(['rejected', 'legacy-cli'])
    expect(server.records.requests.some((request) => request.channel === 'sessions:sendMessage')).toBe(true)
    expect(exitCode).not.toBe(0)
    // discovery 仍在：既有命令继续可用。
    expect(readElectronRuntimeDiscovery({ expectedVersion: cliVersion, cleanupStale: false }).status).toBe('available')
  }, 60_000)

  it('AC-C2-12: unpair with running Polo revokes server-side; without Polo deletes locally; both exit 0', async () => {
    freshServer({ pairSecret: PAIR_SECRET, pairId: PAIR_ID })
    writePairFile()
    const online = await runCli(['unpair'])
    expect(online.exitCode).toBe(0)
    expect(online.stdout).toContain(`Unpaired (pairId ${PAIR_ID})`)
    expect(existsSync(pairPath)).toBe(false)
    expect(server.records.revokePairIds).toEqual([PAIR_ID])
    expect(server.pairingState()).toBe('revoked')

    rmSync(discoveryPath, { force: true })
    writePairFile()
    const offline = await runCli(['unpair'])
    expect(offline.exitCode).toBe(0)
    expect(offline.stdout).toContain(`Unpaired (pairId ${PAIR_ID})`)
    expect(offline.stderr).toContain('may still exist')
    expect(existsSync(pairPath)).toBe(false)
  }, 60_000)

  it('AC-C2-15: cap list works unpaired over discovery; fixture sees no window:switchWorkspace', async () => {
    freshServer({
      capabilities: [{
        id: 'project.list',
        domain: 'project',
        risk: 'standard',
        chat: true,
        cli: true,
        status: 'exposed',
        supportsWait: false,
        summaryKey: 'capability.project.list.title',
      }],
    })
    const { exitCode, stdout } = await runCli(['cap', 'list'])
    expect(exitCode).toBe(0)
    expect(stdout).toContain('project.list')
    const { exitCode: jsonCode, stdout: jsonOut } = await runCli(['cap', 'list', '--json'])
    expect(jsonCode).toBe(0)
    const rows = JSON.parse(jsonOut) as Array<Record<string, unknown>>
    expect(rows[0]).toMatchObject({ id: 'project.list', cli: true })
    const channels = server.records.requests.map((request) => request.channel)
    expect(channels).not.toContain('window:switchWorkspace')
  }, 60_000)

  it('AC-C2-13: cap connector.feishu.connect --wait rides the real process to connected', async () => {
    freshServer({
      pairSecret: PAIR_SECRET,
      pairId: PAIR_ID,
      invokeResults: { 'connector.feishu.connect': { ok: true, data: { started: true }, message: 'started' } },
      statusStates: ['connected'],
    })
    writePairFile()
    const { exitCode, stdout } = await runCli([
      'cap', 'connector.feishu.connect', '--wait', '--wait-timeout', '10',
    ])
    expect(exitCode).toBe(0)
    // P2-6：--wait 的 stdout 只有一份终态 CapabilityInvokeResult JSON，
    // 可整体 JSON.parse（中途主结果不进 stdout）。
    const finalResult = JSON.parse(stdout) as CapabilityInvokeResult
    expect(finalResult.ok).toBe(true)
    expect((finalResult.data as { state?: string }).state).toBe('connected')
  }, 60_000)

  it('P1-1: send with explicit --url never consumes or deletes the local pair file', async () => {
    // 远端不认识本机 pair secret：pair secret 绝不发过去，其 AUTH_FAILED
    // 也绝不删本地凭据（配对文件原样保留）。
    freshServer({ pairSecret: 'a-different-remote-secret', pairId: 'other-pair-id' })
    writePairFile()

    const { exitCode, stderr } = await runCli([
      'send', 'sess-1', 'hello', '--url', server.url, '--no-launch',
    ])
    expect(exitCode).not.toBe(0)
    expect(stderr.trim().length).toBeGreaterThan(0)
    expect(existsSync(pairPath)).toBe(true)
    for (const handshake of server.records.handshakes) {
      expect(handshake.token).not.toBe(PAIR_SECRET)
    }
    const stored = JSON.parse(readFileSync(pairPath, 'utf8')) as Record<string, unknown>
    expect(stored.secret).toBe(PAIR_SECRET)
    // discovery 记录不被 send 的 --url 路径牵连（本用例根本不读它）。
    expect(readElectronRuntimeDiscovery({ expectedVersion: cliVersion, cleanupStale: false }).status).toBe('available')
  }, 60_000)

  it('P1-1: send with POLO_AI_SERVER_URL env never consumes or deletes the local pair file', async () => {
    freshServer({ pairSecret: 'a-different-remote-secret', pairId: 'other-pair-id' })
    writePairFile()

    const { exitCode, stderr } = await runCli(['send', 'sess-1', 'hello', '--no-launch'], {
      POLO_AI_SERVER_URL: server.url,
      POLO_AI_SERVER_TOKEN: '',
    })
    expect(exitCode).not.toBe(0)
    expect(stderr.trim().length).toBeGreaterThan(0)
    expect(existsSync(pairPath)).toBe(true)
    for (const handshake of server.records.handshakes) {
      expect(handshake.token).not.toBe(PAIR_SECRET)
    }
  }, 60_000)
})
