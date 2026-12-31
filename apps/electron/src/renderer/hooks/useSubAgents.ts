/**
 * useSubAgents (POO-613 C5b)
 *
 * All data + mutation state behind the settings「子智能体」section, riding the
 * POO-612 (C5a) local RPC quartet on `window.electronAPI`
 * (subAgentsList / subAgentsSave / subAgentsSetEnabled / subAgentsDelete).
 * Structure mirrors useAutomations: one hook owns loading, the list, the
 * optimistic-concurrency stamp and every handler; the page only renders.
 *
 * Data flow is pinned by the plan (C5b「数据流」):
 * - mount → list; failure → full-page error state (retry re-runs this).
 * - save → the renderer runs `validateSubAgentDraft` FIRST; with issues no
 *   request is sent and the reasons map to per-field copy.
 * - save `ok:true` → patch local state with the returned agent + revision,
 *   never a full refetch. `ok:false` → per-field issues (revision refreshed).
 * - coded write failures surface via `readRpcErrorCode`;
 *   SUB_AGENTS_REVISION_CONFLICT additionally refetches the list.
 * - `storeState` other than `ok` → the page renders read-only (no write
 *   entries at all); writes still carry the coded-error banner.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import type { DelegateTier } from '@polo-ai/shared/agent/delegate/contract'
import type { SubAgentToolSelection } from '@polo-ai/shared/agent/delegate/library/types'
import { validateSubAgentDraft } from '@polo-ai/shared/agent/delegate/library/normalize'
import { readRpcErrorCode } from '../../shared/rpc-error-bridge'
import type {
  SubAgentIssue,
  SubAgentListResult,
  SubAgentStoreState,
  SubAgentSummary,
} from '../../shared/sub-agent-types'

/** The form's draft: exactly the five user-editable fields plus identity. */
export interface SubAgentFormDraft {
  /** Present when editing an existing user entry; absent on create/undo. */
  id?: string
  name: string
  description: string
  tier: DelegateTier
  tools: SubAgentToolSelection
  brief: string
  enabled: boolean
}

export type SaveSubAgentOutcome =
  | { status: 'saved'; agent: SubAgentSummary }
  /** Field-level rejection — client-side draft ruler or the ok:false body. */
  | { status: 'invalid'; issues: readonly SubAgentIssue[] }
  /** System failure; errorCode feeds the literal code→key switch in the page. */
  | { status: 'error'; errorCode: string | null }

export interface SubAgentsController {
  official: SubAgentSummary[]
  user: SubAgentSummary[]
  /** null until the first list call answered (page shows the loading state). */
  storeState: SubAgentStoreState | null
  /** storeState 恒非 ok → 整页只读，不给任何写入口（C5b 定死）。 */
  storeUnusable: boolean
  loading: boolean
  /** First load failed — the code (or null) behind the full-page error state. */
  loadError: string | null
  saving: boolean
  /** Deleted entry kept for the undo bar; null when nothing is pending. */
  pendingUndo: SubAgentSummary | null
  /**
   * Date.now() at the moment `pendingUndo` was armed (0 when nothing is
   * pending). The undo window's deadline is computed from this stamp — page
   * re-renders and re-mounts must not re-arm a fresh window (审查 R3).
   */
  pendingUndoArmedAt: number
  refresh: () => Promise<void>
  saveDraft: (draft: SubAgentFormDraft) => Promise<SaveSubAgentOutcome>
  /** Returns the coded error (or null on success) for the page's banner. */
  setEnabled: (id: string, enabled: boolean) => Promise<string | null>
  /** Deletes and arms the undo bar; returns the coded error (or null). */
  removeAgent: (id: string) => Promise<string | null>
  /**
   * Re-saves the deleted entry WITHOUT its id (new id, enabled). Clears the
   * pending undo ONLY on success — on failure the bar stays armed (审查 R1)
   * and the outcome is returned for the page to surface.
   */
  undoDelete: () => Promise<SaveSubAgentOutcome | null>
  clearPendingUndo: () => void
}

/**
 * Renderer-LOCAL sentinel for a list failure with no usable code (transport
 * drop etc.) — deliberately not a `SUB_AGENTS_*`-shaped wire code: the main
 * handler's list path never throws the coded store/offline failures (损坏/
 * 不可用降级为 storeState 出参、离线只读只拦写侧），so this value can only
 * originate here (审查 R10；loadErrorKey 已随死分支删除，本哨兵独立存在).
 */
const LOCAL_LOAD_FAILED = 'POLO_SUB_AGENTS_LOCAL_LOAD_FAILED'

export function useSubAgents(): SubAgentsController {
  const [official, setOfficial] = useState<SubAgentSummary[]>([])
  const [user, setUser] = useState<SubAgentSummary[]>([])
  const [storeState, setStoreState] = useState<SubAgentStoreState | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [pendingUndo, setPendingUndo] = useState<SubAgentSummary | null>(null)
  const [pendingUndoArmedAt, setPendingUndoArmedAt] = useState(0)

  // Optimistic-concurrency stamp — every write sends the current revision and
  // adopts the one the response returns (ok:false bodies carry it too).
  const revisionRef = useRef(0)

  // 审查 R4：写通道串行化。连拨两行会把同一个 expectedRevision 发两次——
  // 第一笔成功推进 revision，第二笔必撞 REVISION_CONFLICT，弹「在别处被
  // 修改」的误导横幅。入队后 expectedRevision 在真正执行时才读，前一笔把
  // revision 推进后后一笔自然拿到新值；前一笔失败不阻塞后一笔（各写路径
  // 自带错误返回/抛出语义）。调用顺序＝执行顺序（current 同步改写）。
  const writeChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const enqueueWrite = useCallback(<T>(task: () => Promise<T>): Promise<T> => {
    const run = writeChainRef.current.then(task, task)
    writeChainRef.current = run.then(() => undefined, () => undefined)
    return run
  }, [])

  const applyList = useCallback((result: SubAgentListResult) => {
    setOfficial(result.official)
    setUser(result.user)
    setStoreState(result.storeState)
    revisionRef.current = result.revision
  }, [])

  const refresh = useCallback(async () => {
    setLoading(true)
    try {
      const result = await window.electronAPI.subAgentsList()
      applyList(result)
      setLoadError(null)
    } catch (error) {
      // Full-page error state; the retry button re-runs refresh.
      setLoadError(readRpcErrorCode(error) ?? LOCAL_LOAD_FAILED)
    } finally {
      setLoading(false)
    }
  }, [applyList])

  useEffect(() => {
    void refresh()
  }, [refresh])

  /** Insert-or-replace by id — the ok:true patch without a refetch. */
  const upsertAgent = useCallback((agent: SubAgentSummary) => {
    setUser(prev => {
      const index = prev.findIndex(entry => entry.id === agent.id)
      if (index < 0) return [...prev, agent]
      const next = [...prev]
      next[index] = agent
      return next
    })
  }, [])

  /**
   * Shared write-failure path: surface the code for the page's banner switch;
   * a revision conflict additionally refetches (提示并重拉列表 — C5b).
   */
  const handleWriteError = useCallback((error: unknown): SaveSubAgentOutcome => {
    const code = readRpcErrorCode(error)
    if (code === 'SUB_AGENTS_REVISION_CONFLICT') void refresh()
    return { status: 'error', errorCode: code }
  }, [refresh])

  const saveDraft = useCallback((draft: SubAgentFormDraft): Promise<SaveSubAgentOutcome> =>
    // Enqueued with the other writes (审查 R4) so the revision stamp is read
    // at execution time, after any in-flight write has settled.
    enqueueWrite(async (): Promise<SaveSubAgentOutcome> => {
      // Renderer-side draft ruler FIRST — with issues no request is sent.
      // Reserved-name comparison runs against the effective official roster's
      // names (the same face the Main-side store compares), duplicate against
      // the OTHER user entries.
      // 审查 R6：名字 trim 后再进草稿尺与请求——「 abc 」存成 abc（磁盘侧
      // 清洗也会 trim，先 trim 让客户端校验与落盘同名同面）。
      const name = draft.name.trim()
      const issues = validateSubAgentDraft(
        { name, description: draft.description, brief: draft.brief, tools: draft.tools },
        {
          officialNames: official.map(entry => entry.name),
          takenNames: user.filter(entry => entry.id !== draft.id).map(entry => entry.name),
        },
      )
      if (issues.length > 0) return { status: 'invalid', issues }

      setSaving(true)
      try {
        const result = await window.electronAPI.subAgentsSave({
          ...(draft.id !== undefined ? { id: draft.id } : {}),
          name,
          description: draft.description,
          tier: draft.tier,
          tools: draft.tools,
          brief: draft.brief,
          enabled: draft.enabled,
          expectedRevision: revisionRef.current,
        })
        revisionRef.current = result.revision
        if (result.ok) {
          upsertAgent(result.agent)
          return { status: 'saved', agent: result.agent }
        }
        return { status: 'invalid', issues: result.issues }
      } catch (error) {
        return handleWriteError(error)
      } finally {
        setSaving(false)
      }
    }), [enqueueWrite, handleWriteError, official, upsertAgent, user])

  const setEnabled = useCallback((id: string, enabled: boolean): Promise<string | null> =>
    enqueueWrite(async (): Promise<string | null> => {
      let result: Awaited<ReturnType<typeof window.electronAPI.subAgentsSetEnabled>>
      try {
        result = await window.electronAPI.subAgentsSetEnabled({
          id,
          enabled,
          expectedRevision: revisionRef.current,
        })
      } catch (error) {
        const code = readRpcErrorCode(error)
        if (code === 'SUB_AGENTS_REVISION_CONFLICT') void refresh()
        return code
      }
      // set-enabled 不跑草稿尺，协议上恒 ok:true；防御分支（不可达）。
      if (!result.ok) {
        revisionRef.current = result.revision
        return 'SUB_AGENTS_INVALID_REQUEST'
      }
      revisionRef.current = result.revision
      upsertAgent(result.agent)
      return null
    }), [enqueueWrite, refresh, upsertAgent])

  const removeAgent = useCallback((id: string): Promise<string | null> =>
    enqueueWrite(async (): Promise<string | null> => {
      const removed = user.find(entry => entry.id === id) ?? null
      try {
        const result = await window.electronAPI.subAgentsDelete({
          id,
          expectedRevision: revisionRef.current,
        })
        revisionRef.current = result.revision
        setUser(prev => prev.filter(entry => entry.id !== id))
        // Arm the undo bar with the full pre-delete content (undo re-saves it
        // without the id → new id; 验收：内容一致、处于启用状态). The arm
        // timestamp pins the undo window's deadline (审查 R3) — re-renders
        // and re-mounts must not re-arm a fresh window.
        if (removed) {
          setPendingUndo(removed)
          setPendingUndoArmedAt(Date.now())
        }
        return null
      } catch (error) {
        const code = readRpcErrorCode(error)
        if (code === 'SUB_AGENTS_REVISION_CONFLICT') void refresh()
        return code
      }
    }), [enqueueWrite, refresh, user])

  const undoDelete = useCallback(async (): Promise<SaveSubAgentOutcome | null> => {
    const removed = pendingUndo
    if (!removed) return null
    // Same ruler + revision flow as an ordinary save; a retaken name comes
    // back as duplicate_name/reserved_name field issues for the page's copy.
    // 审查 R1：只在真正保存成功时清 pendingUndo——先清后存会让撤销条（按
    // pendingUndo 渲染）在失败时早已卸载，失败提示落在已卸载组件上全静默、
    // 条目也不恢复。失败保留撤销条：字段级 issue 显示在条内，错误码由页面
    // 转 writeError 横幅；条目保持删除态，可直接再试。
    const outcome = await saveDraft({
      name: removed.name,
      description: removed.description,
      tier: removed.tier,
      tools: removed.tools,
      brief: removed.brief,
      enabled: true,
    })
    if (outcome.status === 'saved') setPendingUndo(null)
    return outcome
  }, [pendingUndo, saveDraft])

  const clearPendingUndo = useCallback(() => setPendingUndo(null), [])

  return {
    official,
    user,
    storeState,
    storeUnusable: storeState !== null && storeState !== 'ok',
    loading,
    loadError,
    saving,
    pendingUndo,
    pendingUndoArmedAt,
    refresh,
    saveDraft,
    setEnabled,
    removeAgent,
    undoDelete,
    clearPendingUndo,
  }
}
