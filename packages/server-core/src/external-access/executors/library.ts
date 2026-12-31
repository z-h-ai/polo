/**
 * 能力直通（POO-671 C4）— 域B：资料库 4 执行器（CLI 直出，无会话工具）。
 *
 * 清单 library.search/read/list/upload 四条（executor: 'server-core'）。
 * 直调 project-context/service.ts 的 pc* 服务函数（trusted fence 每次进门
 * 复核，personal 已提交空间同样开门）——RequestContext 按 tool-facade.ts
 * 的 facadeRequestContext 款式合成（clientId 标明执行器来源，无渲染端）。
 *
 * 入参先过共享 zod（补丁 28 + r2.1 修正 2，schema 与 manifest 同源——
 * capability-types.ts 一份三处共用）。r2.1 修正 2 的执行器侧事实：
 * - scope:'files'|'facts' 存在时 tag 分支不发送（契约既有语义）；
 * - upload 固定 assetSourceKind:'file'——不传默认落 'session' 会把来源
 *   标成「来自对话」（schema 故意不含该键）；
 * - onConflict 默认 'error'（补丁 27）：同名预检命中即 EXT_ACCESS_CONFLICT
 *   + data.conflicts（文件名与 assetId），不发起上传；
 * - replace → mode 'replace'（assetId + expectedRevision，冻结于预检）；
 *   keep_both → mode 'create' 同名新建（应用问答的既有语义）；
 * - replace 落在无同名资产上没有可替换对象 → 落 create（普通新建）。
 *
 * 同名预检走 fetchSameNameAssetIndex 的分页全拉，10 秒超时护栏（大库不
 * 卡死——超时按 pc_service_unavailable 拒绝，绝不带病上传）。sizeBytes 与
 * checksumSha256 用 streamFileSizeAndSha256 现算（create grant 绑定校验
 * 和）。本地路径边界：绝对路径由 schema 轻校验，真实边界由执行器
 * validateFilePath（realpath + 允许目录 + 敏感清单）复核（补丁 28 schema
 * 注）。审计由总闸落（C1），执行器不重复落。
 */

import { basename } from 'node:path'
import type { RpcServer, RequestContext } from '@polo-ai/server-core/transport'
import type {
  PcAssetListResponse,
  PcScopedSearchResponse,
} from '@polo-ai/shared/admin/project-context-contract'
import type { CapabilityInvokeResult } from '@polo-ai/session-tools-core'
import {
  LibraryListArgsSchema,
  LibraryReadArgsSchema,
  LibrarySearchArgsSchema,
  LibraryUploadArgsSchema,
} from '@polo-ai/session-tools-core'
import type { HandlerDeps } from '../../handlers/handler-deps'
import { getWorkspaceAllowedDirs, validateFilePath } from '../../handlers/utils'
import {
  fetchSameNameAssetIndex,
  streamFileSizeAndSha256,
  type SameNameBinding,
} from '../../project-context/chat-transfer-registry'
import {
  chatTransferUploadOneFile,
  pcListAssets,
  pcReadAsset,
  pcSearchAssets,
  type ChatTransferUploadOneResult,
} from '../../project-context/service'
import { registerCapabilityExecutor } from '../capability-registry'
import type { CapabilityExecutor, CapabilityExecutorContext } from '../types'
import { parseCapabilityArgs } from './args'
import { pmFailureOf } from './project'

/** 同名预检的预算（补丁 27）：超时拒绝，不带病上传。 */
export const LIBRARY_SAME_NAME_PRECHECK_TIMEOUT_MS = 10_000

/** 执行器侧合成的 RequestContext（tool-facade.ts facadeRequestContext 款式）。 */
function executorRequestContext(execCtx: CapabilityExecutorContext): RequestContext {
  return {
    clientId: 'ext-access-executor',
    workspaceId: execCtx.scope.workspaceId,
    webContentsId: null,
  }
}

function validationFailure(message: string): CapabilityInvokeResult {
  return { ok: false, error: 'validation_error', message }
}

/** 上管线的固定 reason 词表 → pc_* 码（诚实分类，不吞细节）。 */
function uploadFailureOf(upload: Extract<ChatTransferUploadOneResult, { ok: false }>): CapabilityInvokeResult {
  switch (upload.reason) {
    case 'source_unreadable':
      return { ok: false, error: 'pc_file_unreadable', message: '本地文件不可读或已消失，上传失败' }
    case 'payload_too_large':
      return { ok: false, error: 'pc_upload_too_large', message: '文件超过资料库单文件上限，上传失败' }
    case 'not_authorized':
      return { ok: false, error: 'pc_signin_required', message: '当前不可写资料库（登录或空间状态变化），上传失败' }
    case 'no_write_permission':
      return { ok: false, error: 'pc_forbidden', message: '没有该项目的写入权限，上传失败' }
    default:
      return { ok: false, error: 'pc_service_unavailable', message: '资料库服务暂不可达，上传失败' }
  }
}

/**
 * 四个执行器（id → executor）。独立导出为测试面（注册表只收不吐——
 * 聚合器遍历本表 registerCapabilityExecutor）。deps 在装配期闭包进每个
 * 执行器（pc* 服务函数都要它）。
 */
export function buildLibraryCapabilityExecutors(
  deps: HandlerDeps,
  _server: RpcServer,
): ReadonlyMap<string, CapabilityExecutor> {
  const executors = new Map<string, CapabilityExecutor>()

  /** 业务失败走 ok:false（带码的服务层错误按码回）；意外异常重抛给总闸。 */
  const libraryExecutor = (
    handler: (args: unknown, execCtx: CapabilityExecutorContext) => Promise<CapabilityInvokeResult>,
  ): CapabilityExecutor => async (rawArgs, execCtx) => {
    try {
      return await handler(rawArgs, execCtx)
    } catch (error) {
      const failure = pmFailureOf(error)
      if (failure) return failure
      throw error
    }
  }

  // ---- library.search（scope 存在时 tag 分支不发送——r2.1 修正 2）----
  executors.set('library.search', libraryExecutor(async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(LibrarySearchArgsSchema, rawArgs)
    if (!parsed.ok) return validationFailure(parsed.message)
    const args = parsed.args
    const result = await pcSearchAssets(deps, executorRequestContext(execCtx), {
      workspaceId: execCtx.scope.workspaceId,
      productSpaceId: execCtx.scope.productSpaceId,
      projectId: args.projectId,
      q: args.q,
      ...(args.scope !== undefined
        ? { scope: args.scope }
        : args.tag !== undefined
          ? { tag: args.tag }
          : {}),
      limit: args.limit,
    }) as PcScopedSearchResponse | { degraded?: boolean; hits?: ReadonlyArray<unknown> }
    const hits = result.hits ?? []
    return {
      ok: true,
      data: result,
      message: `检索完成（${hits.length} 条命中）${result.degraded === true ? '，索引降级为按名称与标签' : ''}`,
    }
  }))

  // ---- library.read（分页文本读；未索引/不存在的 pc_* 码原样回）----
  executors.set('library.read', libraryExecutor(async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(LibraryReadArgsSchema, rawArgs)
    if (!parsed.ok) return validationFailure(parsed.message)
    const args = parsed.args
    const result = await pcReadAsset(deps, executorRequestContext(execCtx), {
      workspaceId: execCtx.scope.workspaceId,
      productSpaceId: execCtx.scope.productSpaceId,
      projectId: args.projectId,
      assetId: args.assetId,
      ...(args.version !== undefined ? { version: args.version } : {}),
      // 恒分页：分页应答自带 name/layer/nextOffset（与工具面同款语义）。
      offset: args.offset ?? 0,
    }) as { version?: number; name?: string; nextOffset?: number | null }
    return {
      ok: true,
      data: result,
      message: `已读取「${result.name ?? args.assetId}」${result.version !== undefined ? `v${result.version}` : ''}`,
    }
  }))

  // ---- library.list（active 视图分页；tag/q 直传）----
  executors.set('library.list', libraryExecutor(async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(LibraryListArgsSchema, rawArgs)
    if (!parsed.ok) return validationFailure(parsed.message)
    const args = parsed.args
    const result = await pcListAssets(deps, executorRequestContext(execCtx), {
      workspaceId: execCtx.scope.workspaceId,
      productSpaceId: execCtx.scope.productSpaceId,
      projectId: args.projectId,
      view: 'active',
      ...(args.q !== undefined ? { q: args.q } : {}),
      ...(args.tag !== undefined ? { tag: args.tag } : {}),
      limit: args.limit,
      ...(args.cursor !== undefined ? { cursor: args.cursor } : {}),
    }) as PcAssetListResponse
    return {
      ok: true,
      data: { assets: result.assets, nextCursor: result.nextCursor ?? null },
      message: `共列出 ${result.assets.length} 个文件`,
    }
  }))

  // ---- library.upload（补丁 27 同名冲突三策略 + r2.1 修正 2 的 'file' 来源）----
  executors.set('library.upload', libraryExecutor(async (rawArgs, execCtx) => {
    const parsed = parseCapabilityArgs(LibraryUploadArgsSchema, rawArgs)
    if (!parsed.ok) return validationFailure(parsed.message)
    const args = parsed.args
    const ctx = executorRequestContext(execCtx)
    const pcInput = {
      workspaceId: execCtx.scope.workspaceId,
      productSpaceId: execCtx.scope.productSpaceId,
      projectId: args.projectId,
    }

    // 真实路径边界（补丁 28 schema 注）：realpath + 允许目录 + 敏感清单。
    let realPath: string
    try {
      realPath = await validateFilePath(args.filePath, getWorkspaceAllowedDirs(execCtx.scope.workspaceId))
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if (/sensitive/i.test(message)) {
        return { ok: false, error: 'pc_forbidden', message: `文件在敏感清单内，未上传：${message}` }
      }
      return { ok: false, error: 'pc_file_unreadable', message: `本地文件不可用，未上传：${message}` }
    }
    const name = args.name ?? basename(realPath)

    // 同名预检：分页全拉 + 10s 超时护栏（大库不卡死）。
    let binding: SameNameBinding | undefined
    {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const pull = fetchSameNameAssetIndex(async (query) => {
          const page = await pcListAssets(deps, ctx, {
            ...pcInput,
            view: 'active',
            limit: query.limit,
            ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
          }) as PcAssetListResponse
          return {
            assets: page.assets.map(asset => ({ id: asset.id, name: asset.name, revision: asset.revision })),
            ...(page.nextCursor !== undefined ? { nextCursor: page.nextCursor } : {}),
          }
        })
        const raced = await Promise.race([
          pull.then(value => ({ ok: true as const, value })),
          new Promise<{ ok: false }>(resolve => {
            timer = setTimeout(() => resolve({ ok: false }), LIBRARY_SAME_NAME_PRECHECK_TIMEOUT_MS)
          }),
        ])
        if (!raced.ok) {
          return {
            ok: false,
            error: 'pc_service_unavailable',
            message: '同名预检超时（10 秒），未发起上传',
          }
        }
        binding = raced.value.get(name)
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }

    // 冲突策略（补丁 27）：默认 error 先拒——不发起上传（AC-C4-7）。
    if (binding && args.onConflict === 'error') {
      return {
        ok: false,
        error: 'EXT_ACCESS_CONFLICT',
        message: `资料库已有同名文件「${name}」（assetId ${binding.assetId}），未发起上传；可用 onConflict=replace 覆盖或 keep_both 并存`,
        data: { conflicts: [{ name, assetId: binding.assetId }] },
      }
    }
    // replace 无同名资产 → 没有可替换对象，落普通新建。
    const mode = binding && args.onConflict === 'replace' ? 'replace' : 'create'

    // 现算 size + sha256（create grant 绑定校验和）。
    let hashed: { size: number; sha256: string }
    try {
      hashed = await streamFileSizeAndSha256(realPath, { signal: execCtx.signal })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      if ((error as { code?: unknown } | null)?.code === 'aborted') {
        return { ok: false, error: 'pc_service_unavailable', message: '上传已中止' }
      }
      return { ok: false, error: 'pc_file_unreadable', message: `本地文件不可读，未上传：${message}` }
    }

    const upload = await chatTransferUploadOneFile(deps, ctx, {
      ...pcInput,
      filePath: realPath,
      name,
      sizeBytes: hashed.size,
      checksumSha256: hashed.sha256,
      ...(args.mime !== undefined ? { mime: args.mime } : {}),
      ...(args.tags !== undefined ? { tags: args.tags } : {}),
      mode,
      ...(mode === 'replace' && binding
        ? { assetId: binding.assetId, expectedRevision: binding.revision }
        : {}),
      // r2.1 修正 2：来源固定 'file'——缺省会落 'session'（「来自对话」）。
      assetSourceKind: 'file',
      signal: execCtx.signal,
    })
    if (!upload.ok) return uploadFailureOf(upload)
    return {
      ok: true,
      data: { assetId: upload.assetId, version: upload.version, name: upload.name, mode },
      message: mode === 'replace'
        ? `已用本地文件覆盖「${upload.name}」（v${upload.version}）`
        : `已上传「${upload.name}」（v${upload.version}）`,
    }
  }))

  return executors
}

/** 聚合器装配点：把四个执行器注册进全局注册表。 */
export function registerLibraryCapabilityExecutors(deps: HandlerDeps, server: RpcServer): void {
  for (const [id, executor] of buildLibraryCapabilityExecutors(deps, server)) {
    registerCapabilityExecutor(id, executor)
  }
}
