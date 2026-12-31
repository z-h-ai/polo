/**
 * 能力直通（POO-669 C2）— polo pair / unpair / cap 命令实现。
 *
 * 依据：plan.md C2 接口 + 补丁 07/22/23/24/25/26 + r2.1 修正 3。
 * - pair：discovery token（legacy-cli）；生成 pairId+32B secret，只上传
 *   sha256(secret)；订阅 pairResolved + 每 2s pairStatus 兜底（断连即
 *   POLO_NOT_RUNNING 退 4，审查 P2-2）；批准后写 cli-pair.json
 *   （0600/0700/原子写）。退出码 0/2/3/4/5。
 * - unpair：pair secret（paired）；服务端 revokePair + 删本地；Polo 不在
 *   跑 = 只删本地 + stderr 注明 + 退 0；握手 AUTH_FAILED = 删本地 + 注明
 *   + 退 0（r2.1 修正 3）。
 * - cap list：discovery token，未配对可用。
 * - cap <id>：pair secret（无本地文件不连接，直接退 3）；invokeWithTimeout
 *   逐次超时（standard ≥60s、high +confirm-timeout、library.upload 600s、
 *   --wait 探针 standard）；stdout 恒一份 CapabilityInvokeResult JSON——
 *   --wait 只输出终态探针结果（审查 P2-6），失败只有 stderr 单行 JSON；
 *   --wait 探针与主调用同一 workspace 表达式（审查 P2-1）且感知断连
 *   （POLO_NOT_RUNNING 退 6，审查 P2-2）；不调 resolveWorkspace
 *   （workspaceId 取 --workspace → pair 文件随 invoke 声明，与活动工作区
 *   不一致由服务端裁 EXT_ACCESS_WORKSPACE_REQUIRED 退 5——POO-671
 *   审查 P3-1 落地总闸比对；缺失时落在桌面活动工作区执行）。
 * - 三条命令都不调 window:switchWorkspace（AC-C2-15；通道字面量 ⊆
 *   冻结清单 ∪ extAccess 预授权三通道 ∪ {extAccess:invoke,
 *   extAccess:revokePair}，由 check-capability-manifest 钉住）。
 */

import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { hostname } from 'node:os'
import { i18n } from '@polo-ai/shared/i18n'
import { CAPABILITY_BY_ID } from '@polo-ai/shared/capabilities'
import {
  RPC_CHANNELS,
  type CapabilityInvokeResult,
  type CapabilityListEntry,
} from '@polo-ai/shared/protocol'
import {
  getElectronRuntimeDiscoveryPath,
  removeElectronRuntimeDiscovery,
  readElectronRuntimeDiscovery,
  type ElectronRuntimeDiscovery,
} from '@polo-ai/shared/runtime-discovery'
import { CliRpcClient } from '../client.ts'
import { version as cliVersion } from '../../package.json'
import {
  EXT_ACCESS_EXIT,
  CliUsageError,
  PoloUnavailableError,
  emitCliError,
  extAccessExitForCode,
  extAccessHintForCode,
  isAuthFailedError,
  errorCodeOf,
} from './exit-codes.ts'
import {
  readCliPairFile,
  removeCliPairFile,
  writeCliPairFile,
} from './pair-store.ts'
import { ensurePoloEndpoint, writeProgress } from './polo-launch.ts'

// ---------------------------------------------------------------------------
// Args（结构化子集：index.ts 的 CliArgs 满足该形状）
// ---------------------------------------------------------------------------

export interface ExternalAccessArgs {
  command: string
  url: string
  token: string
  explicitUrl: boolean
  explicitToken: boolean
  workspace?: string
  timeout: number
  json: boolean
  quiet: boolean
  noLaunch: boolean
  approveTimeout?: number
  confirmTimeout?: number
  wait: boolean
  waitTimeout?: number
  capArgsJson?: string
  capArgPairs: string[]
  rest: string[]
}

// ---------------------------------------------------------------------------
// cap 入参与超时计算（补丁 23）
// ---------------------------------------------------------------------------

export const CONFIRM_TIMEOUT_DEFAULT_SEC = 150
export const CONFIRM_TIMEOUT_MAX_SEC = 600
export const WAIT_TIMEOUT_DEFAULT_SEC = 180
export const APPROVE_TIMEOUT_DEFAULT_SEC = 300
/** cli-pair.json 的 poloVersion 哨兵（审查 P3）：服务端不报版本时的写侧值。 */
const PAIR_POLO_VERSION_SENTINEL = 'unknown'
/** 补丁 23：pairResolved 为主、每 2s pairStatus 兜底。 */
export const PAIR_STATUS_POLL_INTERVAL_MS = 2_000
/** 补丁 23：standard 能力的 request 超时下限。 */
export const STANDARD_REQUEST_FLOOR_MS = 60_000
/** 补丁 23：library.upload 与 LONG_RPC_CHANNELS['extAccess:invoke'] 同值。 */
export const LIBRARY_UPLOAD_TIMEOUT_MS = 600_000

/**
 * 单次 request 超时（补丁 23）：全局 --timeout 是 connect 超时，不是等待
 * 上限。standard ≥60s；high 加 confirm-timeout（默认 210s，覆盖服务端
 * 120s 卡）；library.upload 600s。
 */
export function computeInvokeTimeoutMs(input: {
  capabilityId: string
  risk: 'standard' | 'high'
  globalTimeoutMs: number
  confirmTimeoutSec: number
}): number {
  if (input.capabilityId === 'library.upload') {
    return Math.max(input.globalTimeoutMs, LIBRARY_UPLOAD_TIMEOUT_MS)
  }
  const base = Math.max(input.globalTimeoutMs, STANDARD_REQUEST_FLOOR_MS)
  if (input.risk === 'high') return base + input.confirmTimeoutSec * 1000
  return base
}

export function parseTimeoutSeconds(raw: number | undefined, flag: string, fallback: number, max?: number): number {
  if (raw === undefined || Number.isNaN(raw)) return fallback
  if (!Number.isInteger(raw) || raw < 1 || (max !== undefined && raw > max)) {
    throw new CliUsageError(
      max !== undefined
        ? `${flag} must be an integer between 1 and ${max} seconds`
        : `${flag} must be a positive integer (seconds)`,
    )
  }
  return raw
}

function parseJsonValue(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return raw
  }
}

/**
 * 合并 --args <json> 与 -a key=value（后者覆盖前者同名键；AC-C2-7 两种
 * 入参等价：-a 优先；值按 JSON 解析，失败回落字符串）。
 */
export function buildInvokeArgs(capArgsJson: string | undefined, capArgPairs: string[]): Record<string, unknown> {
  let base: Record<string, unknown> = {}
  if (capArgsJson !== undefined && capArgsJson !== '') {
    let parsed: unknown
    try {
      parsed = JSON.parse(capArgsJson)
    } catch {
      throw new CliUsageError(`--args must be a JSON object, got: ${capArgsJson}`)
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new CliUsageError('--args must be a JSON object')
    }
    base = { ...(parsed as Record<string, unknown>) }
  }
  for (const pair of capArgPairs) {
    const eq = pair.indexOf('=')
    if (eq <= 0) {
      throw new CliUsageError(`-a expects key=value, got: ${pair}`)
    }
    const key = pair.slice(0, eq)
    base[key] = parseJsonValue(pair.slice(eq + 1))
  }
  return base
}

// ---------------------------------------------------------------------------
// 连接辅助
// ---------------------------------------------------------------------------

function connectClient(endpoint: { url: string; token: string; fromDiscovery: boolean }, args: ExternalAccessArgs, tokenOverride?: string, workspaceId?: string): CliRpcClient {
  return new CliRpcClient(endpoint.url, {
    token: tokenOverride ?? (endpoint.token || undefined),
    workspaceId,
    requestTimeout: args.timeout,
    connectTimeout: args.timeout,
    expectedServerVersion: endpoint.fromDiscovery ? cliVersion : undefined,
  })
}

/** cap list 的握手 AUTH_FAILED：今日行为（版本错误外删 discovery）。 */
function handshakeFailureDiscoveryRemoval(error: unknown, record?: ElectronRuntimeDiscovery): string {
  const message = error instanceof Error ? error.message : String(error)
  if (!record || isVersionIncompatibility(error)) return message
  removeElectronRuntimeDiscovery({
    path: getElectronRuntimeDiscoveryPath(),
    expectedRecord: record,
  })
  return `Polo App runtime is unavailable (${message}). `
    + 'Restart it with `polo app`, or use --url/--token to connect to another server.'
}

function isVersionIncompatibility(error: unknown): boolean {
  return (error as { code?: string } | undefined)?.code === 'VERSION_INCOMPATIBLE'
}

/** 4 家族握手错误统一抛 PoloUnavailableError。 */
function throwIfUnavailable(error: unknown): void {
  if (error instanceof PoloUnavailableError) throw error
  const code = errorCodeOf(error)
  if (
    code === 'VERSION_INCOMPATIBLE'
    || code === 'PROTOCOL_VERSION_UNSUPPORTED'
    || code === 'SERVER_VERSION_UNVERIFIED'
  ) {
    throw new PoloUnavailableError(code, error instanceof Error ? error.message : String(error))
  }
}

// ---------------------------------------------------------------------------
// pair
// ---------------------------------------------------------------------------

function pairNameFromRest(rest: string[]): string {
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--name') {
      const value = rest[i + 1]
      if (value && !value.startsWith('-')) return value
    }
  }
  const user = process.env.USER || process.env.USERNAME || 'cli'
  const host = hostname().split('.')[0] || 'localhost'
  return `${user}@${host}`
}

async function runPairCommand(args: ExternalAccessArgs): Promise<number> {
  const approveTimeoutSec = parseTimeoutSeconds(
    args.approveTimeout,
    '--approve-timeout',
    APPROVE_TIMEOUT_DEFAULT_SEC,
  )
  const endpoint = await ensurePoloEndpoint(args, { noLaunch: args.noLaunch, quiet: args.quiet })
  const client = connectClient(endpoint, args)

  try {
    await client.connect()
  } catch (error) {
    client.destroy()
    throwIfUnavailable(error)
    // discovery token 的握手 AUTH_FAILED：今日行为（版本错误外删 discovery）。
    if (isAuthFailedError(error)) {
      const message = handshakeFailureDiscoveryRemoval(error, endpoint.discovery)
      emitCliError({ code: 'AUTH_FAILED', message })
      return EXT_ACCESS_EXIT.error
    }
    // Polo 可达但握手失败（连接拒绝等）：按不可用处理。
    throw new PoloUnavailableError('POLO_NOT_RUNNING', error instanceof Error ? error.message : String(error))
  }

  const secret = randomBytes(32).toString('base64')
  const secretHash = createHash('sha256').update(secret, 'utf8').digest('hex')
  const pairId = randomUUID()
  const name = pairNameFromRest(args.rest)

  // 工作区提示值：--workspace → workspaces:get 首个（冻结通道，不改当前
  // 工作区；不调 window:switchWorkspace）。
  let workspaceId = args.workspace ?? ''
  if (!workspaceId) {
    try {
      const workspaces = (await client.invokeWithTimeout(args.timeout, 'workspaces:get')) as
        Array<{ id?: string }> | undefined
      workspaceId = workspaces?.find((ws) => typeof ws?.id === 'string')?.id ?? ''
    } catch {
      workspaceId = ''
    }
  }

  let resolution: { status: 'approved' | 'denied' | 'expired' | 'revoked'; workspaceId?: string } | null = null
  const unsub = client.on(RPC_CHANNELS.extAccess.PAIR_RESOLVED, (event: unknown) => {
    const ev = event as { pairId?: string; status?: string; workspaceId?: string }
    if (ev?.pairId !== pairId) return
    if (ev.status === 'approved' || ev.status === 'denied' || ev.status === 'expired') {
      resolution = { status: ev.status, workspaceId: ev.workspaceId }
    }
  })

  try {
    writeProgress(i18n.t('cli.externalAccess.pair.waiting'), args)
    await client.invokeWithTimeout(args.timeout, RPC_CHANNELS.extAccess.PAIR_REQUEST, {
      pairId,
      name,
      pid: process.pid,
      cliVersion,
      secretHash,
      workspaceId,
    })

    const deadline = Date.now() + approveTimeoutSec * 1000
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, PAIR_STATUS_POLL_INTERVAL_MS))
      if (resolution) break
      // 断连感知（审查 P2-2）：Polo 中途退出按 POLO_NOT_RUNNING 退 4，不再
      // 空转到 PAIR_TIMEOUT（待确认请求也随连接一起消失了）。
      if (!client.isConnected) {
        throw new PoloUnavailableError('POLO_NOT_RUNNING', i18n.t('cli.externalAccess.notRunning'))
      }
      try {
        const status = (await client.invokeWithTimeout(args.timeout, RPC_CHANNELS.extAccess.PAIR_STATUS, {
          pairId,
        })) as { status?: string; workspaceId?: string } | undefined
        if (status?.status === 'approved' || status?.status === 'denied'
          || status?.status === 'expired' || status?.status === 'revoked') {
          resolution = {
            status: status.status,
            workspaceId: status.workspaceId,
          }
          break
        }
      } catch (error) {
        // 轮询失败不终止等待：推送 pairResolved 仍可能到达。
        if (isAuthFailedError(error)) throw error
      }
    }

    const outcome = resolution
    if (!outcome) {
      emitCliError({
        code: 'PAIR_TIMEOUT',
        message: i18n.t('cli.externalAccess.pair.timeout'),
        hint: i18n.t('cli.externalAccess.hint.pair'),
      })
      return EXT_ACCESS_EXIT.pairing
    }
    if (outcome.status === 'denied') {
      emitCliError({
        code: 'PAIR_DENIED',
        message: i18n.t('cli.externalAccess.pair.denied'),
        hint: i18n.t('cli.externalAccess.hint.pair'),
      })
      return EXT_ACCESS_EXIT.pairing
    }
    if (outcome.status === 'expired' || outcome.status === 'revoked') {
      emitCliError({
        code: 'EXT_ACCESS_PAIR_EXPIRED',
        message: i18n.t('cli.externalAccess.pair.expired'),
        hint: i18n.t('cli.externalAccess.hint.pair'),
      })
      return EXT_ACCESS_EXIT.pairing
    }

    // approved：写凭据（0600/0700/原子写；只在此刻写，拒绝/超时不动旧文件）。
    const pairedAt = new Date().toISOString()
    // 哨兵值（审查 P3）：显式 --url 对不报版本的服务端配对时读侧要求非空，
    // 空串会写出一个自己读不回的文件。
    const serverVersion = client.serverVersion ?? PAIR_POLO_VERSION_SENTINEL
    writeCliPairFile({
      v: 1,
      pairId,
      secret,
      name,
      workspaceId: outcome.workspaceId ?? workspaceId,
      pairedAt,
      poloVersion: serverVersion,
    })
    if (args.json) {
      process.stdout.write(`${JSON.stringify({ ok: true, pairId, name, workspaceId: outcome.workspaceId ?? workspaceId, pairedAt }, null, 2)}\n`)
    } else {
      process.stdout.write(`Paired as "${name}" (pairId ${pairId})\n`)
    }
    return EXT_ACCESS_EXIT.ok
  } finally {
    unsub()
    client.destroy()
  }
}

// ---------------------------------------------------------------------------
// unpair（r2.1 修正 3：握手 AUTH_FAILED = 删本地 + 注明 + 退 0）
// ---------------------------------------------------------------------------

function readDiscoveryForUnpair(): ElectronRuntimeDiscovery | null {
  const result = readElectronRuntimeDiscovery({ expectedVersion: cliVersion, cleanupStale: true })
  return result.status === 'available' ? result.record : null
}

async function runUnpairCommand(args: ExternalAccessArgs): Promise<number> {
  const { pair, warning } = readCliPairFile()
  if (warning) writeProgress(`Warning: ${warning}`, args)
  if (!pair) {
    writeProgress(i18n.t('cli.externalAccess.unpair.notPaired'), args)
    return EXT_ACCESS_EXIT.ok
  }

  const record = readDiscoveryForUnpair()
  let serverRevoked = false
  let serverNote = false

  if (!record) {
    // Polo 不在跑（或版本不匹配）：只删本地 + stderr 注明 + 退 0。
    removeCliPairFile()
    serverNote = true
  } else {
    const client = connectClient(
      { url: record.url, token: record.token, fromDiscovery: true },
      args,
      pair.secret,
      args.workspace ?? (pair.workspaceId || undefined),
    )
    try {
      await client.connect()
      await client.invokeWithTimeout(args.timeout, RPC_CHANNELS.extAccess.REVOKE_PAIR, pair.pairId)
      serverRevoked = true
    } catch (error) {
      if (isAuthFailedError(error)) {
        // 服务端已无此配对（撤销/过期）：删本地、注明、退 0。
        serverNote = true
        writeProgress(i18n.t('cli.externalAccess.unpair.authNote'), args)
      } else {
        serverNote = true
        writeProgress(
          `${error instanceof Error ? error.message : String(error)} — ${i18n.t('cli.externalAccess.unpair.serverNote')}`,
          args,
        )
      }
    } finally {
      client.destroy()
    }
    removeCliPairFile()
  }

  if (serverNote) {
    writeProgress(i18n.t('cli.externalAccess.unpair.serverNote'), args)
  }
  if (args.json) {
    process.stdout.write(`${JSON.stringify({ ok: true, pairId: pair.pairId, serverRevoked }, null, 2)}\n`)
  } else {
    process.stdout.write(`Unpaired (pairId ${pair.pairId})\n`)
  }
  return EXT_ACCESS_EXIT.ok
}

// ---------------------------------------------------------------------------
// cap list
// ---------------------------------------------------------------------------

async function runCapListCommand(args: ExternalAccessArgs): Promise<number> {
  const endpoint = await ensurePoloEndpoint(args, { noLaunch: args.noLaunch, quiet: args.quiet })
  const client = connectClient(endpoint, args)
  try {
    try {
      await client.connect()
    } catch (error) {
      throwIfUnavailable(error)
      if (isAuthFailedError(error)) {
        // discovery token：今日行为（删 discovery、按既有文案失败退出）。
        const message = handshakeFailureDiscoveryRemoval(error, endpoint.discovery)
        emitCliError({ code: 'AUTH_FAILED', message })
        return EXT_ACCESS_EXIT.error
      }
      throw new PoloUnavailableError('POLO_NOT_RUNNING', error instanceof Error ? error.message : String(error))
    }

    let response: { capabilities?: CapabilityListEntry[] }
    try {
      response = (await client.invokeWithTimeout(args.timeout, RPC_CHANNELS.extAccess.CAPABILITIES)) as
        { capabilities?: CapabilityListEntry[] }
    } catch (error) {
      throwIfUnavailable(error)
      throw error
    }

    const entries = response?.capabilities ?? []
    const visible = args.rest.includes('--all')
      ? entries
      : entries.filter((entry) => entry.cli && entry.status === 'exposed')
    // summary 宽容读法（审查 i18n summaryKey）：清单条目带 summaryKey 用
    // i18n 渲染（summaryParams 为 C0 修复卡将加的可选字段，直接透传）；
    // 无 key 回退旧 summary 字符串字段——不阻塞于 C0 修复时点。
    const rows = visible.map((entry) => {
      const legacy = entry as CapabilityListEntry & {
        summaryParams?: Record<string, unknown>
        summary?: string
      }
      const summary = entry.summaryKey
        ? i18n.t(entry.summaryKey, legacy.summaryParams ?? {})
        : legacy.summary ?? ''
      return {
        id: entry.id,
        domain: entry.domain,
        risk: entry.risk,
        chat: entry.chat,
        cli: entry.cli,
        status: entry.status,
        supportsWait: entry.supportsWait,
        summary,
      }
    })

    if (args.json) {
      process.stdout.write(`${JSON.stringify(rows, null, 2)}\n`)
    } else {
      for (const row of rows) {
        const flags = `${row.chat ? 'chat' : '-'} ${row.supportsWait ? 'wait' : '-'}`
        process.stdout.write(`${row.id.padEnd(34)} ${row.domain.padEnd(10)} ${row.risk.padEnd(9)} ${flags.padEnd(11)} ${row.summary}\n`)
      }
    }
    return EXT_ACCESS_EXIT.ok
  } finally {
    client.destroy()
  }
}

// ---------------------------------------------------------------------------
// cap <id>
// ---------------------------------------------------------------------------

/** 撤销/过期后本地凭据已失效：删本地（AC-C2-5；补丁 25 的 AUTH_FAILED 行）。 */
function removePairIfInvalidCode(code: string): void {
  if (code === 'EXT_ACCESS_PAIR_REVOKED' || code === 'EXT_ACCESS_PAIR_EXPIRED' || code === 'AUTH_FAILED') {
    removeCliPairFile()
  }
}

function emitInvokeFailure(result: { error: string; message: string; data?: unknown }): number {
  removePairIfInvalidCode(result.error)
  emitCliError({
    code: result.error,
    message: result.message,
    hint: extAccessHintForCode(result.error, result.message),
    data: result.data,
  })
  return extAccessExitForCode(result.error)
}

interface WaitProbeOutcome {
  exitCode: number
}

/**
 * invoke 与 --wait 探针共用的 workspaceId 载荷（补丁 25 取值顺序
 * --workspace → pair 文件；审查 P2-1：探针必须与主调用同一表达式）。
 */
function invokeWorkspacePayload(args: ExternalAccessArgs, pair: { workspaceId: string }): { workspaceId?: string } {
  if (!args.workspace && !pair.workspaceId) return {}
  return { workspaceId: args.workspace ?? pair.workspaceId }
}

async function runCapInvokeCommand(args: ExternalAccessArgs, capabilityId: string): Promise<number> {
  const confirmTimeoutSec = parseTimeoutSeconds(
    args.confirmTimeout,
    '--confirm-timeout',
    CONFIRM_TIMEOUT_DEFAULT_SEC,
    CONFIRM_TIMEOUT_MAX_SEC,
  )
  const waitTimeoutSec = parseTimeoutSeconds(
    args.waitTimeout,
    '--wait-timeout',
    WAIT_TIMEOUT_DEFAULT_SEC,
  )
  const extraPositionals = args.rest.slice(1)
  if (extraPositionals.length > 0) {
    throw new CliUsageError(`Unexpected argument(s): ${extraPositionals.join(' ')}`)
  }

  const definition = CAPABILITY_BY_ID.get(capabilityId)
  const risk = definition?.risk ?? 'standard'
  const waitProbe = definition?.wait

  // --wait 只对 supportsWait（清单带 wait 探针）的能力有效（补丁 07）。
  if (args.wait && !waitProbe) {
    throw new CliUsageError(
      `Capability ${capabilityId} does not support --wait. Run \`polo cap list\` to see capabilities.`,
    )
  }

  const invokeArgs = buildInvokeArgs(args.capArgsJson, args.capArgPairs)

  // 无本地配对文件不连接，直接退 3（补丁 25）。
  const { pair, warning } = readCliPairFile()
  if (warning) writeProgress(`Warning: ${warning}`, args)
  if (!pair) {
    emitCliError({
      code: 'EXT_ACCESS_PAIR_REQUIRED',
      message: i18n.t('cli.externalAccess.cap.notPaired'),
      hint: i18n.t('cli.externalAccess.hint.pair'),
    })
    return EXT_ACCESS_EXIT.pairing
  }

  const endpoint = await ensurePoloEndpoint(args, { noLaunch: args.noLaunch, quiet: args.quiet })
  // 握手 workspaceId 取值顺序（补丁 25）：--workspace → pair 文件；不调
  // resolveWorkspace（会 switchWorkspace，对 paired 被策略拒）。
  const client = connectClient(
    endpoint,
    args,
    pair.secret,
    args.workspace ?? (pair.workspaceId || undefined),
  )

  const requestTimeoutMs = computeInvokeTimeoutMs({
    capabilityId,
    risk,
    globalTimeoutMs: args.timeout,
    confirmTimeoutSec,
  })

  try {
    try {
      await client.connect()
    } catch (error) {
      throwIfUnavailable(error)
      if (isAuthFailedError(error)) {
        // pair token 握手 AUTH_FAILED：删本地 pair 文件、退 3；不删
        // discovery（r2.1 修正 3 / 补丁 25）。
        removeCliPairFile()
        emitCliError({
          code: 'AUTH_FAILED',
          message: error instanceof Error ? error.message : String(error),
          hint: i18n.t('cli.externalAccess.hint.pair'),
        })
        return EXT_ACCESS_EXIT.pairing
      }
      throw new PoloUnavailableError('POLO_NOT_RUNNING', error instanceof Error ? error.message : String(error))
    }

    let result: CapabilityInvokeResult
    try {
      result = (await client.invokeWithTimeout(requestTimeoutMs, RPC_CHANNELS.extAccess.INVOKE, {
        capabilityId,
        args: invokeArgs,
        ...invokeWorkspacePayload(args, pair),
      })) as CapabilityInvokeResult
    } catch (error) {
      throwIfUnavailable(error)
      const code = errorCodeOf(error)
      if (code === 'AUTH_FAILED') {
        removeCliPairFile()
        emitCliError({
          code: 'AUTH_FAILED',
          message: error instanceof Error ? error.message : String(error),
          hint: i18n.t('cli.externalAccess.hint.pair'),
        })
        return EXT_ACCESS_EXIT.pairing
      }
      if (code && code !== 'EXT_ACCESS_CONFIRM_DENIED' && code !== 'EXT_ACCESS_CONFIRM_TIMEOUT') {
        removePairIfInvalidCode(code)
        emitCliError({
          code,
          message: error instanceof Error ? error.message : String(error),
          hint: extAccessHintForCode(code),
        })
        return extAccessExitForCode(code)
      }
      throw error
    }

    if (!result.ok) {
      return emitInvokeFailure(result)
    }

    // stdout 恒一份 CapabilityInvokeResult JSON（2 空格缩进；审查 P2-6）：
    // 非 --wait 输出主结果；--wait 只输出终态探针结果一份，中途主结果不进
    // stdout（消费者 JSON.parse(stdout) 不再遇到两个文档）。进度只在 stderr。
    if (!args.wait || !waitProbe) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
      return EXT_ACCESS_EXIT.ok
    }

    const waitOutcome = await pollWaitProbe(client, args, waitProbe, waitTimeoutSec, pair)
    return waitOutcome.exitCode
  } finally {
    client.destroy()
  }
}

/** --wait：成功后按 manifest.wait 轮询探针能力（补丁 23；每次探针 standard 超时）。 */
async function pollWaitProbe(
  client: CliRpcClient,
  args: ExternalAccessArgs,
  waitProbe: { probe: string; intervalMs: number; done: string[]; failed: string[] },
  waitTimeoutSec: number,
  pair: { secret: string; workspaceId: string },
): Promise<WaitProbeOutcome> {
  const probeTimeoutMs = Math.max(args.timeout, STANDARD_REQUEST_FLOOR_MS)
  const deadline = Date.now() + waitTimeoutSec * 1000
  let lastState = ''

  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, waitProbe.intervalMs))
    // 断连感知（审查 P2-2）：Polo 中途退出按 POLO_NOT_RUNNING 退 6（wait
    // 阶段已不是「Polo 不可用」的连接期），不再空转到 WAIT_TIMEOUT。
    if (!client.isConnected) {
      emitCliError({
        code: 'POLO_NOT_RUNNING',
        message: i18n.t('cli.externalAccess.notRunning'),
        hint: extAccessHintForCode('POLO_NOT_RUNNING'),
      })
      return { exitCode: EXT_ACCESS_EXIT.failed }
    }
    let probeResult: CapabilityInvokeResult
    try {
      probeResult = (await client.invokeWithTimeout(probeTimeoutMs, RPC_CHANNELS.extAccess.INVOKE, {
        capabilityId: waitProbe.probe,
        args: {},
        ...invokeWorkspacePayload(args, pair),
      })) as CapabilityInvokeResult
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'AUTH_FAILED') {
        removeCliPairFile()
        emitCliError({
          code: 'AUTH_FAILED',
          message: error instanceof Error ? error.message : String(error),
          hint: i18n.t('cli.externalAccess.hint.pair'),
        })
        return { exitCode: EXT_ACCESS_EXIT.pairing }
      }
      throwIfUnavailable(error)
      // 容忍项保持轮询：探针 pending 与单次请求超时（审查 P2-2 给超时赋码
      // 后，探针超时不改变等待语义）。
      if (code && code !== 'EXT_ACCESS_PAIR_PENDING' && code !== 'REQUEST_TIMEOUT') {
        emitCliError({
          code,
          message: error instanceof Error ? error.message : String(error),
          hint: extAccessHintForCode(code),
        })
        return { exitCode: extAccessExitForCode(code) }
      }
      continue
    }

    if (!probeResult.ok) {
      return { exitCode: emitInvokeFailure(probeResult) }
    }
    const state = (probeResult.data as { state?: string } | undefined)?.state ?? ''
    if (state !== lastState) {
      lastState = state
      writeProgress(i18n.t('cli.externalAccess.wait.polling', { state }), args)
    }
    if (waitProbe.done.includes(state)) {
      process.stdout.write(`${JSON.stringify(probeResult, null, 2)}\n`)
      return { exitCode: EXT_ACCESS_EXIT.ok }
    }
    if (waitProbe.failed.includes(state)) {
      process.stdout.write(`${JSON.stringify(probeResult, null, 2)}\n`)
      return { exitCode: EXT_ACCESS_EXIT.failed }
    }
  }

  emitCliError({
    code: 'WAIT_TIMEOUT',
    message: i18n.t('cli.externalAccess.wait.timeout'),
    hint: i18n.t('cli.externalAccess.hint.capList'),
  })
  return { exitCode: EXT_ACCESS_EXIT.failed }
}

// ---------------------------------------------------------------------------
// 入口
// ---------------------------------------------------------------------------

/** 顶层错误处理：Polo 不可用 → 4；用法 → 2；其余按映射或 1。 */
function handleCommandError(error: unknown): number {
  if (error instanceof PoloUnavailableError) {
    emitCliError({
      code: error.code,
      message: error.message,
      hint: extAccessHintForCode(error.code),
    })
    return EXT_ACCESS_EXIT.unavailable
  }
  if (error instanceof CliUsageError) {
    emitCliError({
      code: error.code,
      message: error.message,
      hint: i18n.t('cli.externalAccess.hint.usage'),
    })
    return EXT_ACCESS_EXIT.usage
  }
  const code = errorCodeOf(error)
  const message = error instanceof Error ? error.message : String(error)
  if (code) {
    removePairIfInvalidCodeOnUnhandled(code)
    emitCliError({ code, message, hint: extAccessHintForCode(code, message) })
    return extAccessExitForCode(code)
  }
  emitCliError({ code: 'INTERNAL_ERROR', message })
  return EXT_ACCESS_EXIT.error
}

function removePairIfInvalidCodeOnUnhandled(code: string): void {
  if (code === 'EXT_ACCESS_PAIR_REVOKED' || code === 'EXT_ACCESS_PAIR_EXPIRED') {
    removeCliPairFile()
  }
}

/** cap 子命令用法（本地校验，不经网络）。 */
export const CAP_USAGE_MESSAGE = 'Usage: polo cap list [--all] [--json] | polo cap <id> [--args <json>] [-a key=value] [--workspace <id>] [--confirm-timeout <s>] [--wait] [--wait-timeout <s>]'

export async function runExternalAccessCommand(args: ExternalAccessArgs): Promise<number> {
  try {
    if (args.command === 'pair') return await runPairCommand(args)
    if (args.command === 'unpair') return await runUnpairCommand(args)
    const target = args.rest[0]
    if (!target) throw new CliUsageError(CAP_USAGE_MESSAGE)
    if (target === 'list') {
      const listRest = args.rest.slice(1).filter((token) => token !== '--all')
      if (listRest.length > 0) throw new CliUsageError(`Unexpected argument(s) for cap list: ${listRest.join(' ')}`)
      return await runCapListCommand(args)
    }
    return await runCapInvokeCommand(args, target)
  } catch (error) {
    return handleCommandError(error)
  }
}
