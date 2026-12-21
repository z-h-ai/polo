/**
 * POO-450 (U2): `file:writeText` / `file:edit` handlers. Parsing +
 * dispatch only — every decision lives in the pipeline (`SC/file-edit/*`).
 */

import type { RpcServer, RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  FileEditRequestSchema,
  FileWriteTextInputSchema,
  fileEditResponseFor,
} from '@polo-ai/shared/protocol'
import { dispatchFileEdit, writeTextFile, type WritePipelineContext } from '../../file-edit/write-pipeline'
import { publishProjectFileEdit, syncPendingUploads } from '../../file-edit/project-sync'
import { getWorkspaceAllowedDirs } from '../utils'

export const HANDLED_CHANNELS = [
  RPC_CHANNELS.file.WRITE_TEXT,
  RPC_CHANNELS.file.EDIT,
] as const

export function registerFileEditHandlers(server: RpcServer, deps: HandlerDeps): void {
  server.handle(RPC_CHANNELS.file.WRITE_TEXT, async (ctx, input: unknown) => {
    const parsed = FileWriteTextInputSchema.safeParse(input)
    if (!parsed.success) {
      throw new Error('invalid file:writeText input')
    }
    const pipelineCtx = await pipelineContext(ctx.workspaceId, deps)
    return writeTextFile(parsed.data, pipelineCtx)
  })

  server.handle(RPC_CHANNELS.file.EDIT, async (ctx, request: unknown) => {
    const parsed = FileEditRequestSchema.safeParse(request)
    if (!parsed.success) {
      throw new Error('invalid file:edit request')
    }
    // U13: syncPending's publish needs HandlerDeps + RequestContext (the
    // trusted pc* scope) — intercepted HERE, before the pipeline dispatch.
    if (parsed.data.op === 'syncPending') {
      return dispatchSyncPending(parsed.data, deps, ctx)
    }
    const pipelineCtx = await pipelineContext(ctx.workspaceId, deps)
    return dispatchFileEdit(parsed.data, pipelineCtx)
  })
}

/**
 * U13: `file:edit { op: 'syncPending' }` — the journal-wide retry (startup
 * 补传 / quit 冲洗 / pagehide flush) or, when the request targets one file,
 * THAT file's publish (`publishProjectFileEdit`, the debounced self-save /
 * leave flush / merge re-publish). CAS conflicts stay STRUCTURED results so
 * the renderer owns the three-option card — never a silent overwrite.
 */
async function dispatchSyncPending(
  request: Extract<import('@polo-ai/shared/protocol').FileEditRequest, { op: 'syncPending' }>,
  deps: HandlerDeps,
  ctx: RequestContext,
): Promise<Extract<import('@polo-ai/shared/protocol').FileEditResponse, { op: 'syncPending' }>> {
  const publish = { deps, ctx }
  if (request.path !== undefined && request.productSpaceId !== undefined && request.projectId !== undefined && request.assetId !== undefined) {
    const result = await publishProjectFileEdit({
      realPath: request.path,
      productSpaceId: request.productSpaceId,
      projectId: request.projectId,
      assetId: request.assetId,
      ...(request.expectedRevision !== undefined ? { expectedRevision: request.expectedRevision } : {}),
      reason: 'self-save',
    }, publish)
    if (result.status === 'retry') {
      // Transport/policy failure: the entry stays queued (the journal keeps
      // it); the structured outcome reports the failure without a throw.
      return { op: 'syncPending', result: { attempted: 1, remaining: 1 } }
    }
    return {
      op: 'syncPending',
      result: { attempted: 1, remaining: result.status === 'published' ? 0 : 1, result },
    }
  }
  const outcome = await syncPendingUploads(publish)
  return fileEditResponseFor(request, {
    attempted: outcome.attempted,
    remaining: outcome.remaining,
    ...(outcome.conflicts.length > 0 ? { conflicts: outcome.conflicts } : {}),
  })
}

/**
 * Territory + session inputs for the scope decision. The session dir and
 * permission mode arrive with U6/U7 wiring; today the workspace root is the
 * one own-territory input the transport already knows.
 */
async function pipelineContext(
  workspaceId: string | null | undefined,
  deps: HandlerDeps,
): Promise<WritePipelineContext> {
  const allowed = getWorkspaceAllowedDirs(workspaceId ?? undefined)
  return {
    workspaceId,
    workspaceDir: allowed[0],
    logger: {
      warn: (...args: unknown[]) => deps.platform.logger.warn?.(...args),
      error: (...args: unknown[]) => deps.platform.logger.error?.(...args),
    },
  }
}
