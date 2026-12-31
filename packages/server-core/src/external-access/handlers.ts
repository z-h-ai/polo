/**
 * 能力直通（POO-668 C1）— extAccess 十通道 handler + 服务装配。
 *
 * 注册纪律（补丁 21）：extAccess handler 注册当且仅当宿主装配提供了
 * external-access 服务（独立 server / 一次性 server 不注册 → 客户端得
 * CHANNEL_NOT_FOUND）。已注册时每个 handler 仍按类别自查（纵深防御，
 * 策略表之外的第二道门）：
 * - caller 缺失（合成 ctx / 旧测试手搓）→ invoke 回 PAIR_REQUIRED、
 *   管理通道回 RENDERER_REQUIRED、预授权通道回 CHANNEL_NOT_ALLOWED；
 * - remote → CHANNEL_NOT_ALLOWED；
 * - 渲染方专属通道再过宿主注入的窗口解析（补丁 19「仅渲染方」加硬：
 *   webContentsId 必须能解析出工作区，解析不出即 RENDERER_REQUIRED）。
 *
 * 两出口纪律：invoke 不直接执行能力——一律走 invokeCapability 总闸
 * （调用方复核 → 高危确认 → 执行 → 审计）。
 */

import { z } from 'zod'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type {
  PairRecord,
  CapabilityListEntry,
  CapabilityInvokeResult,
} from '@polo-ai/shared/protocol'
import { CAPABILITY_MANIFEST } from '@polo-ai/shared/capabilities'
import type { RpcServer, RequestContext, RequestContextCaller } from '../transport/types'
import { pushTyped } from '../transport/push'
import type { PairStore, StoredPairRecord } from './pair-store'
import type { AuditLog } from './audit'
import type { AppLevelConfirmationService } from './confirmation'
import { invokeCapability } from './capability-registry'

// ---------------------------------------------------------------------------
// 通道集合（策略表与自查共用）
// ---------------------------------------------------------------------------

/** extAccess 预授权三通道（pairRequest/pairStatus/capabilities）。 */
export const EXT_ACCESS_PREAUTHORIZED_CHANNELS: ReadonlySet<string> = new Set([
  RPC_CHANNELS.extAccess.PAIR_REQUEST,
  RPC_CHANNELS.extAccess.PAIR_STATUS,
  RPC_CHANNELS.extAccess.CAPABILITIES,
])

/** extAccess 渲染方专属管理通道（含 confirmRespond / auditTail / revokePair）。 */
export const EXT_ACCESS_RENDERER_CHANNELS: ReadonlySet<string> = new Set([
  RPC_CHANNELS.extAccess.PAIR_RESPOND,
  RPC_CHANNELS.extAccess.LIST_PAIRS,
  RPC_CHANNELS.extAccess.REVOKE_PAIR,
  RPC_CHANNELS.extAccess.SET_ENABLED,
  RPC_CHANNELS.extAccess.CONFIRM_RESPOND,
  RPC_CHANNELS.extAccess.AUDIT_TAIL,
])

/** extAccess 全族通道（invoke 之外的放行分类归宿主策略表）。 */
export const EXT_ACCESS_INVOKE_CHANNEL = RPC_CHANNELS.extAccess.INVOKE

// ---------------------------------------------------------------------------
// 服务装配
// ---------------------------------------------------------------------------

export interface ExtAccessHandlersDeps {
  pairStore: PairStore
  auditLog: AuditLog
  confirmations: AppLevelConfirmationService
  /** 运行时围栏 scope（invokeCapability 的共享 gate deps 之一）。 */
  resolveScope: () => { accountId: string; productSpaceId: string; workspaceId: string } | null
  /** 批准人身份（渲染方窗口 → 账号 + 工作区；解析不出 → 拒批）。 */
  resolveApprover: (ctx: RequestContext) => { accountId: string; workspaceId: string } | null
  /** 「仅渲染方」窗口解析加硬（补丁 19）：webContentsId → 工作区，null=拒。 */
  resolveWindowWorkspace: (webContentsId: number) => string | null
  /** 撤销后关在线连接（宿主：wsServer.disconnectPairClients）。 */
  closePairConnections: (pairId: string) => void
  /**
   * pairRequested 呈现（补丁 30/AC-C3-12：与 confirmRequested 同一呈现器
   * ——零可见窗口先拉主窗口再推）。Electron 注入；测试注入直推。
   */
  presentPairRequested: (event: import('@polo-ai/shared/protocol').PairRequestedEvent) => void
}

/** 自查失败抛 coded error（EXT_ACCESS_* 在 KNOWN_ERROR_CODES 白名单内，
 *  transport 原样回给调用方；策略码不改写）。 */
function coded(code: string, message: string): Error {
  const err = new Error(message)
  ;(err as { code?: string }).code = code
  return err
}

/**
 * handler 级调用方自查（补丁 21）。allowed 声明该通道允许的类别——
 * 预授权通道收 legacy-cli/paired/renderer/browser；invoke 只收 paired；
 * 管理通道只收 renderer（外加窗口解析）。失败一律抛 coded error：
 * caller 缺失按 missingCode（invoke=PAIR_REQUIRED、管理=RENDERER_REQUIRED、
 * 预授权=CHANNEL_NOT_ALLOWED）；remote 一律 CHANNEL_NOT_ALLOWED；
 * 其余类别默认 CHANNEL_NOT_ALLOWED，kindCodes 可逐类覆写（补丁 19 表：
 * 管理通道 paired/legacy-cli → RENDERER_REQUIRED）。
 */
function selfCheckCaller(
  ctx: RequestContext,
  opts: {
    allowed: (kind: RequestContextCaller['kind']) => boolean
    missingCode: string
    missingMessage?: string
    /** 逐类覆写拒绝码（与补丁 19 策略表对齐）。 */
    kindCodes?: Partial<Record<RequestContextCaller['kind'], string>>
  },
): { caller: RequestContextCaller } {
  const caller = ctx.caller
  if (!caller) throw coded(opts.missingCode, opts.missingMessage ?? '调用方身份缺失（外部访问通道需要经 WS 握手调用）')
  if (caller.kind === 'remote') throw coded('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '外部访问通道不接受远程连接')
  if (!opts.allowed(caller.kind)) {
    const code = opts.kindCodes?.[caller.kind]
      ?? (caller.kind === 'legacy-cli' && opts.missingCode === 'EXT_ACCESS_PAIR_REQUIRED'
        ? 'EXT_ACCESS_PAIR_REQUIRED'
        : 'EXT_ACCESS_CHANNEL_NOT_ALLOWED')
    throw coded(code, `该通道不允许 ${caller.kind} 类调用方`)
  }
  return { caller }
}

/** 渲染方专属通道的窗口解析加硬（补丁 19）。 */
function assertRendererWindow(ctx: RequestContext, deps: ExtAccessHandlersDeps): void {
  if (ctx.webContentsId == null) {
    throw coded('EXT_ACCESS_RENDERER_REQUIRED', '该通道仅渲染方可调用（窗口事实缺失）')
  }
  const workspace = deps.resolveWindowWorkspace(ctx.webContentsId)
  if (!workspace) {
    throw coded('EXT_ACCESS_RENDERER_REQUIRED', '该通道仅渲染方可调用（窗口解析不出工作区）')
  }
}

// ---------------------------------------------------------------------------
// pairRequest 入参（补丁 36 契约；自报字段——覆盖层注明）
// ---------------------------------------------------------------------------

const PairRequestArgsSchema = z.object({
  pairId: z.string().min(8).max(128),
  name: z.string().min(1).max(64),
  pid: z.number().int().positive(),
  cliVersion: z.string().min(1).max(64),
  secretHash: z.string().regex(/^[0-9a-f]{64}$/),
  workspaceId: z.string().min(1).max(128),
})

const PairStatusArgsSchema = z.object({ pairId: z.string().min(8).max(128) })

const InvokeArgsSchema = z.object({
  capabilityId: z.string().min(1).max(128),
  args: z.unknown().optional(),
  workspaceId: z.string().min(1).max(128).optional(),
})

/** wire PairRecord（不含 secretHash）。 */
function toWirePair(pair: StoredPairRecord): PairRecord {
  const { secretHash: _hash, ...record } = pair
  return record
}

/** cap list 行（manifest 全量如实输出，含占位）。 */
function capabilityListEntries(): CapabilityListEntry[] {
  return CAPABILITY_MANIFEST.map(entry => ({
    id: entry.id,
    domain: entry.domain,
    risk: entry.risk,
    chat: entry.exits.sessionTool != null,
    cli: entry.exits.cli,
    status: entry.status,
    supportsWait: entry.wait != null,
    summaryKey: `capability.${entry.id}.summary`,
  }))
}

/** pair 事件审计行（信息行；capability 槽位放 pair.<action> 伪 id）。
 *  disabled 为全局动作，pairId/pairName 缺省。 */
function auditPairEvent(auditLog: AuditLog, action: 'requested' | 'approved' | 'denied' | 'revoked' | 'disabled', pair: { pairId?: string; name?: string }, extra?: { outcome?: 'allowed' | 'denied'; errorCode?: string }): void {
  auditLog.append({
    source: 'cli-direct',
    capability: `pair.${action}`,
    outcome: extra?.outcome ?? (action === 'revoked' || action === 'denied' || action === 'disabled' ? 'denied' : 'allowed'),
    ...(pair.pairId ? { pairId: pair.pairId } : {}),
    ...(pair.name ? { pairName: pair.name } : {}),
    ...(extra?.errorCode ? { errorCode: extra.errorCode } : {}),
    durationMs: 0,
  })
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/**
 * 注册 extAccess 十通道。仅 Electron 装配调用（补丁 21）；独立 server /
 * 一次性 server 不调用 → 客户端 CHANNEL_NOT_FOUND。
 */
export function registerExtAccessHandlers(server: RpcServer, deps: ExtAccessHandlersDeps): void {
  const CH = RPC_CHANNELS.extAccess

  const pushChanged = (): void => {
    server.push(CH.CHANGED, { to: 'all' })
  }

  // ---- pairRequest（CLI 专用；预授权三通道之一） ---------------------------
  server.handle(CH.PAIR_REQUEST, async (ctx, input: unknown) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'legacy-cli' || kind === 'paired' || kind === 'renderer' || kind === 'browser',
      missingCode: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
    })
    const args = PairRequestArgsSchema.parse(input)
    const outcome = deps.pairStore.requestPair({
      pairId: args.pairId,
      name: args.name,
      secretHash: args.secretHash,
      workspaceId: args.workspaceId,
    })
    if (!outcome.ok) {
      auditPairEvent(deps.auditLog, 'requested', { pairId: args.pairId, name: args.name }, { outcome: 'denied', errorCode: outcome.error })
      throw coded(outcome.error, outcome.error === 'EXT_ACCESS_DISABLED'
        ? '外部访问已关闭，不接受新的配对请求'
        : `已有 ${3} 条待确认配对请求，请先处理或稍后再试`)
    }
    const pair = deps.pairStore.findPair(args.pairId)
    auditPairEvent(deps.auditLog, 'requested', { pairId: args.pairId, name: args.name })
    // 补丁 30：pairRequested 与 confirmRequested 走同一呈现器（零可见窗口
    // 先拉主窗口再推）——推送经宿主注入，不在这里直推。
    deps.presentPairRequested({
      pairId: args.pairId,
      name: args.name,
      pid: args.pid,
      cliVersion: args.cliVersion,
      workspaceId: args.workspaceId,
      requestedAt: pair?.createdAt ?? new Date().toISOString(),
      expiresAt: outcome.expiresAt,
    })
    pushChanged()
    return { ok: true, status: 'pending' as const, expiresAt: outcome.expiresAt }
  })

  // ---- pairStatus（轮询兜底） ---------------------------------------------
  server.handle(CH.PAIR_STATUS, async (ctx, input: unknown) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'legacy-cli' || kind === 'paired' || kind === 'renderer' || kind === 'browser',
      missingCode: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
    })
    const args = PairStatusArgsSchema.parse(input)
    const status = deps.pairStore.pairStatus(args.pairId)
    if (status.status === 'unknown') {
      return { status: 'expired' as const }
    }
    return status
  })

  // ---- capabilities（polo cap list） --------------------------------------
  server.handle(CH.CAPABILITIES, async (ctx) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'legacy-cli' || kind === 'paired' || kind === 'renderer' || kind === 'browser',
      missingCode: 'EXT_ACCESS_CHANNEL_NOT_ALLOWED',
    })
    return { capabilities: capabilityListEntries() }
  })

  // ---- invoke（唯一可审计执行入口；仅配对方） ------------------------------
  server.handle(CH.INVOKE, async (ctx, input: unknown): Promise<CapabilityInvokeResult> => {
    const checked = selfCheckCaller(ctx, {
      allowed: kind => kind === 'paired',
      missingCode: 'EXT_ACCESS_PAIR_REQUIRED',
    })
    const args = InvokeArgsSchema.parse(input)
    const callerPairId = checked.caller.kind === 'paired' ? checked.caller.pairId : undefined
    if (!callerPairId) {
      throw coded('EXT_ACCESS_PAIR_REQUIRED', '配对身份缺失')
    }
    // 放行前复核（在途复核在 invokeCapability 内）：总开关、配对状态。
    if (!deps.pairStore.isEnabled()) {
      throw coded('EXT_ACCESS_DISABLED', '外部访问总开关已关闭，配对调用暂停')
    }
    const pair = deps.pairStore.findPair(callerPairId)
    if (!pair) {
      throw coded('EXT_ACCESS_PAIR_REQUIRED', '配对不存在（先运行 polo pair）')
    }
    if (pair.status === 'pending') {
      throw coded('EXT_ACCESS_PAIR_PENDING', '配对仍在待确认，批准后才能调用能力')
    }
    if (pair.status === 'revoked') {
      throw coded('EXT_ACCESS_PAIR_REVOKED', '该配对已被撤销')
    }
    if (pair.status !== 'approved') {
      throw coded('EXT_ACCESS_PAIR_EXPIRED', '该配对已过期或被拒，请重新 polo pair')
    }
    const result = await invokeCapability({
      id: args.capabilityId,
      args: args.args ?? {},
      // 审查 P3-1：--workspace 声明随行（host-consumed）——总闸与执行 scope
      // 的工作区比对，不一致即 EXT_ACCESS_WORKSPACE_REQUIRED；缺省不带 =
      // 落在 scope 工作区（现状）。不进执行器 args。
      workspaceId: args.workspaceId,
      caller: { kind: 'cli', pairId: callerPairId, clientId: ctx.clientId },
      confirm: { kind: 'app-level', signal: ctx.signal, callerClientId: ctx.clientId },
    })
    return result
  })

  // ---- pairRespond（渲染方批准/拒绝） -------------------------------------
  server.handle(CH.PAIR_RESPOND, async (ctx, pairId: string, allow: boolean) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'renderer',
      missingCode: 'EXT_ACCESS_RENDERER_REQUIRED',
      kindCodes: { paired: 'EXT_ACCESS_RENDERER_REQUIRED', 'legacy-cli': 'EXT_ACCESS_RENDERER_REQUIRED' },
    })
    assertRendererWindow(ctx, deps)
    if (typeof pairId !== 'string' || typeof allow !== 'boolean') {
      throw coded('validation_error', 'pairRespond 需要 (pairId: string, allow: boolean)')
    }
    const approver = deps.resolveApprover(ctx)
    if (!approver) {
      throw coded('EXT_ACCESS_SCOPE_REQUIRED', '批准人身份（账号/工作区）解析不出，无法批准')
    }
    const pair = deps.pairStore.findPair(pairId)
    const changed = allow
      ? deps.pairStore.approvePair(pairId, { accountId: approver.accountId, workspaceId: approver.workspaceId })
      : deps.pairStore.denyPair(pairId)
    if (!changed) {
      throw coded('EXT_ACCESS_PAIR_EXPIRED', '该配对请求不存在或已结算')
    }
    const status = deps.pairStore.pairStatus(pairId)
    auditPairEvent(deps.auditLog, allow ? 'approved' : 'denied', { pairId, name: pair?.name })
    pushTyped(server, CH.PAIR_RESOLVED, { to: 'all' }, {
      pairId,
      status: allow ? ('approved' as const) : ('denied' as const),
      ...(allow && status.status === 'approved' && status.workspaceId ? { workspaceId: status.workspaceId } : {}),
    })
    pushChanged()
    return { ok: true as const }
  })

  // ---- listPairs（渲染方设置页） ------------------------------------------
  server.handle(CH.LIST_PAIRS, async (ctx) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'renderer',
      missingCode: 'EXT_ACCESS_RENDERER_REQUIRED',
      kindCodes: { paired: 'EXT_ACCESS_RENDERER_REQUIRED', 'legacy-cli': 'EXT_ACCESS_RENDERER_REQUIRED' },
    })
    assertRendererWindow(ctx, deps)
    return { enabled: deps.pairStore.isEnabled(), pairs: deps.pairStore.listPairs() }
  })

  // ---- revokePair（渲染方撤任意；配对方仅撤自己——补丁 17） ----------------
  server.handle(CH.REVOKE_PAIR, async (ctx, pairId: string) => {
    const caller = ctx.caller
    if (!caller) throw coded('EXT_ACCESS_RENDERER_REQUIRED', '调用方身份缺失')
    if (caller.kind === 'remote') throw coded('EXT_ACCESS_CHANNEL_NOT_ALLOWED', '外部访问通道不接受远程连接')
    if (caller.kind === 'renderer') {
      assertRendererWindow(ctx, deps)
    } else if (caller.kind === 'paired') {
      if (pairId !== caller.pairId) {
        throw coded('EXT_ACCESS_RENDERER_REQUIRED', '配对方只能撤销自己的配对')
      }
    } else {
      throw coded('EXT_ACCESS_RENDERER_REQUIRED', '撤销仅渲染方或配对方本人可调用')
    }
    if (typeof pairId !== 'string') {
      throw coded('validation_error', 'revokePair 需要 (pairId: string)')
    }
    const pair = deps.pairStore.findPair(pairId)
    const revoked = deps.pairStore.revokePair(pairId)
    if (!revoked) {
      throw coded('EXT_ACCESS_PAIR_EXPIRED', '该配对不存在或已是撤销状态')
    }
    // 撤销三连：拒挂起确认 → 关在线连接 → 审计 + 推送（补丁 17）。
    // P2-1：配对方自撤时连接关闭让路给响应——terminate 若抢在响应写出
    // 之前执行，polo unpair 按「Connection lost」分支误报 serverRevoked:
    // false（与 AC-C2-12 的 --json 口径相反）。自撤分支把关闭推迟到响应
    // 写出之后的宏任务；撤他人（渲染方）仍即时关。
    deps.confirmations.cancelConfirmsForPair(pairId)
    // P2-1：配对方自撤时连接关闭让路给响应——terminate 若抢在响应写出
    // 之前执行，polo unpair 按「Connection lost」分支误报 serverRevoked:
    // false（与 AC-C2-12 的 --json 口径相反）。自撤分支把关闭推迟到响应
    // 写出之后的宏任务；撤他人（渲染方）仍即时关。
    if (caller.kind === 'paired') {
      setTimeout(() => deps.closePairConnections(pairId), 0)
    } else {
      deps.closePairConnections(pairId)
    }
    auditPairEvent(deps.auditLog, 'revoked', { pairId, name: pair?.name })
    pushChanged()
    return { ok: true as const }
  })

  // ---- setEnabled（渲染方总开关） -----------------------------------------
  server.handle(CH.SET_ENABLED, async (ctx, enabled: boolean) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'renderer',
      missingCode: 'EXT_ACCESS_RENDERER_REQUIRED',
      kindCodes: { paired: 'EXT_ACCESS_RENDERER_REQUIRED', 'legacy-cli': 'EXT_ACCESS_RENDERER_REQUIRED' },
    })
    assertRendererWindow(ctx, deps)
    if (typeof enabled !== 'boolean') {
      throw coded('validation_error', 'setEnabled 需要 (enabled: boolean)')
    }
    const wasEnabled = deps.pairStore.isEnabled()
    deps.pairStore.setEnabled(enabled)
    if (wasEnabled && !enabled) {
      // 二轮审查 P1-2e（补丁 30「关=暂停全部配对」收口）：关总开关 →
      // 断开全部在线配对连接 + 拒全部挂起确认 + 审计。握手对表同时查
      // enabled（pair-store），重连回落非配对类；在途回合的后续能力调用
      // 由总闸的配对复核拦截（capability-registry 第 2 步）。
      for (const pair of deps.pairStore.listPairs()) {
        if (pair.status === 'approved') deps.closePairConnections(pair.pairId)
      }
      deps.confirmations.cancelAll()
      auditPairEvent(deps.auditLog, 'disabled', {})
    }
    pushChanged()
    return { ok: true as const, enabled }
  })

  // ---- confirmRespond（渲染方回应应用级高危确认） --------------------------
  server.handle(CH.CONFIRM_RESPOND, async (ctx, requestId: string, allow: boolean) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'renderer',
      missingCode: 'EXT_ACCESS_RENDERER_REQUIRED',
      kindCodes: { paired: 'EXT_ACCESS_RENDERER_REQUIRED', 'legacy-cli': 'EXT_ACCESS_RENDERER_REQUIRED' },
    })
    assertRendererWindow(ctx, deps)
    if (typeof requestId !== 'string' || typeof allow !== 'boolean') {
      throw coded('validation_error', 'confirmRespond 需要 (requestId: string, allow: boolean)')
    }
    const accepted = deps.confirmations.resolveConfirm(requestId, allow)
    return { ok: true as const, accepted }
  })

  // ---- auditTail（渲染方审计区块） ----------------------------------------
  server.handle(CH.AUDIT_TAIL, async (ctx, limit?: number) => {
    selfCheckCaller(ctx, {
      allowed: kind => kind === 'renderer',
      missingCode: 'EXT_ACCESS_RENDERER_REQUIRED',
      kindCodes: { paired: 'EXT_ACCESS_RENDERER_REQUIRED', 'legacy-cli': 'EXT_ACCESS_RENDERER_REQUIRED' },
    })
    assertRendererWindow(ctx, deps)
    const capped = typeof limit === 'number' && Number.isFinite(limit) && limit > 0
      ? Math.min(Math.trunc(limit), 200)
      : undefined
    // 复审 P2-4：filePath 由服务端回填真实绝对路径（CONFIG_DIR 派生，
    // 尊重 POLO_AI_CONFIG_DIR）——渲染端不自己拼 ~/.polo-ai。
    return { lines: deps.auditLog.tail(capped), filePath: deps.auditLog.filePath }
  })
}
