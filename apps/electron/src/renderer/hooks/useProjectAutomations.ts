/**
 * useProjectAutomations (POO-496 PA-CORE-b)
 *
 * Renderer data layer for 项目里的自动任务 — the project-scoped definitions
 * stored server-side (contract `project-automations-contract.ts`), reached
 * through the LOCAL_ONLY automations channels (channel-map:
 * `electronAPI.listProjectAutomations` etc., handled server-core-side by the
 * project-automations RPC handler which owns the admin access).
 *
 * PA-UI consumes this for the left-rail 自动任务 group (list/detail/editor);
 * PA-CHAT's task tool path calls the same channels through its handler, not
 * through this hook.
 */
import { useCallback, useEffect, useState } from 'react'
import type {
  CreateProjectAutomationInput,
  ListAutomationRunRecordsResponse,
  ListProjectAutomationsResponse,
  ProjectAutomationMutationResponse,
  ProjectAutomationWithRecords,
  UpdateProjectAutomationInput,
} from '@polo-ai/shared/admin/project-automations-contract'

export interface RunNowOutcome {
  accepted: boolean
  sessionId?: string
  reason?: string
}

export interface UseProjectAutomationsResult {
  automations: ProjectAutomationWithRecords[]
  loading: boolean
  error: string | null
  refresh: () => Promise<void>
  createAutomation: (input: CreateProjectAutomationInput) => Promise<ProjectAutomationMutationResponse>
  updateAutomation: (automationId: string, input: UpdateProjectAutomationInput) => Promise<ProjectAutomationMutationResponse>
  runAutomationNow: (automationId: string) => Promise<RunNowOutcome>
  /** POO-497 PA-UI (W5-a): the paged full run-record read (`automations:listRecords`).
   * `beforeTs` pages the keyset cursor — pass the last row's `ts` for older rows. */
  listRunRecords: (automationId: string, query?: { limit?: number; beforeTs?: string }) => Promise<ListAutomationRunRecordsResponse>
}

/** Human-language message for a rejected pauto_* admin/IPC call — the code
 * never renders (project failure-copy discipline). */
export function projectAutomationFailureMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error)
  if (/pauto_not_member|pm_unavailable|not a member/i.test(message)) return '你还不是这个项目的成员'
  if (/pauto_forbidden|forbidden/i.test(message)) return '只有创建者或项目管理员能改这个任务'
  if (/pauto_not_found|not_found|404/i.test(message)) return '任务不存在（可能已被删除）'
  if (/pauto_signed_out|signin/i.test(message)) return '请先登录后再试'
  if (/pauto_admin_unreachable|unreachable|network|fetch/i.test(message)) return '暂时连不上服务，稍后再试'
  if (/pauto_validation_error|validation/i.test(message)) return '任务设置有缺漏，请检查后重试'
  return '操作没成功，请稍后再试'
}

export function useProjectAutomations(
  projectId: string | null | undefined,
): UseProjectAutomationsResult {
  const [automations, setAutomations] = useState<ProjectAutomationWithRecords[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const refresh = useCallback(async () => {
    if (!projectId) {
      setAutomations([])
      return
    }
    setLoading(true)
    setError(null)
    try {
      const response = (await window.electronAPI.listProjectAutomations({ projectId })) as ListProjectAutomationsResponse
      setAutomations(response.automations)
    } catch (error) {
      setError(projectAutomationFailureMessage(error))
    } finally {
      setLoading(false)
    }
  }, [projectId])

  useEffect(() => {
    void refresh()
  }, [refresh])

  const createAutomation = useCallback(
    async (input: CreateProjectAutomationInput) => {
      const response = (await window.electronAPI.createProjectAutomation({
        projectId,
        input,
      })) as ProjectAutomationMutationResponse
      void refresh()
      return response
    },
    [projectId, refresh],
  )

  const updateAutomation = useCallback(
    async (automationId: string, input: UpdateProjectAutomationInput) => {
      const response = (await window.electronAPI.updateProjectAutomation({
        projectId,
        automationId,
        input,
      })) as ProjectAutomationMutationResponse
      void refresh()
      return response
    },
    [projectId, refresh],
  )

  const runAutomationNow = useCallback(
    async (automationId: string) => {
      // POO-497 fix: the wire schema (ProjectAutomationRunNowIpcInputSchema)
      // is strict and REQUIRES projectId — the bare { automationId } the
      // batch-1 hook sent failed pauto_validation_error before reaching the
      // scheduler, so 立即运行 could never start.
      return (await window.electronAPI.runProjectAutomationNow({ projectId, automationId })) as RunNowOutcome
    },
    [projectId],
  )

  const listRunRecords = useCallback(
    async (automationId: string, query?: { limit?: number; beforeTs?: string }) => {
      if (!projectId) {
        throw new Error('pauto_not_member')
      }
      return (await window.electronAPI.listProjectAutomationRecords({
        projectId,
        automationId,
        ...(query ? { query } : {}),
      })) as ListAutomationRunRecordsResponse
    },
    [projectId],
  )

  return { automations, loading, error, refresh, createAutomation, updateAutomation, runAutomationNow, listRunRecords }
}
