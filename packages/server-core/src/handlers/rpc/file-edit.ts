/**
 * POO-450 (U2): `file:writeText` / `file:edit` handlers. Parsing +
 * dispatch only — every decision lives in the pipeline (`SC/file-edit/*`).
 */

import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import {
  FileEditRequestSchema,
  FileWriteTextInputSchema,
} from '@polo-ai/shared/protocol'
import { dispatchFileEdit, writeTextFile, type WritePipelineContext } from '../../file-edit/write-pipeline'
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
    const pipelineCtx = await pipelineContext(ctx.workspaceId, deps)
    return dispatchFileEdit(parsed.data, pipelineCtx)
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
