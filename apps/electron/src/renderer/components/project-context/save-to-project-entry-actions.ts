import type { SaveToProjectEntryActions } from '@polo-ai/ui'
import { resolveChatOpenFilePath } from '@/lib/chat-open-file-path'
import { subscribeUploadStatus, getUploadStatusVersion, openProjectAssetInSidebar, type UseProjectFileUploadResult } from './useProjectFileUpload'

/**
 * POO-367 unit 2/3 (review round P1-2 + P2-4) — the ADAPTER that turns the
 * chat host's upload controller into the context value the shared UI
 * entries consume.
 *
 * Two jobs:
 * - PFU-05: FileLinkContextMenu hands over the classify layer's DISPLAY
 *   path, which may be RELATIVE (a session-relative markdown link). The
 *   file-reading layer only accepts absolute paths, so the adapter resolves
 *   every path through the host's session baseline (resolveChatOpenFilePath:
 *   session working directory, workspace root fallback) BEFORE the upload —
 *   while the originKey keeps the ORIGINAL spelling so the per-turn green
 *   state is stable regardless of how the path got spelled.
 * - P2-4: the factory takes the controller's STABLE method identities (not
 *   the per-render controller object), so the context value the ChatPage
 *   memo produces keeps a stable reference across streaming re-renders and
 *   the leaf entries never re-render wholesale.
 */

export interface CreateSaveToProjectEntryActionsInput {
  /** The controller's stable uploadFile callback (never the hook object). */
  uploadFile: UseProjectFileUploadResult['uploadFile']
  /** The controller's stable beginTextSave callback. */
  beginTextSave: UseProjectFileUploadResult['beginTextSave']
  /** The controller's stable statusOf callback. */
  statusOf: UseProjectFileUploadResult['statusOf']
  /** POO-455: the FALLBACK green-state navigation (files view + row
   * highlight) for when the conversation's right-pane opener cannot serve. */
  onViewAsset: (assetId: string) => void
  /** The host's session-baseline path resolver (PFU-05). */
  resolvePath: (path: string) => string
}

export interface SaveToProjectPathBaseline {
  /** The session folder (sessionFolderPath) — the FIRST baseline: the
   * session-relative shapes the reply itself uses (`data/方案.md`, DEC-02)
   * live here. */
  sessionFolderPath?: string | null
  /** The session working directory — the previous baseline, now second. */
  workingDirectory?: string | null
  /** The active workspace root — the last fallback. */
  workspaceRoot?: string | null
}

/**
 * PFU-05 (review P2-1): resolve an upload path against the SESSION FOLDER
 * first (the session-relative `data/xxx.md` shape — a real user case — is
 * the DEC-02 ④ form and must land without a confirm-less misread), falling
 * back to the previous baseline (workingDirectory → workspaceRoot) when no
 * session folder exists. Absolute forms pass through untouched
 * (resolveChatOpenFilePath's contract).
 */
export function resolveSaveToProjectUploadPath(path: string, baseline: SaveToProjectPathBaseline): string {
  return resolveChatOpenFilePath(path, {
    workingDirectory: baseline.sessionFolderPath || baseline.workingDirectory,
    workspaceRoot: baseline.workspaceRoot,
  })
}

export function createSaveToProjectEntryActions(input: CreateSaveToProjectEntryActionsInput): SaveToProjectEntryActions {
  return {
    uploadFile: (filePath: string, originKey?: string) =>
      input.uploadFile(
        { filePath: input.resolvePath(filePath), originKey: originKey ?? `file:${filePath}` },
      ),
    beginTextSave: (input_: { textContent: string; suggestedName?: string; originKey?: string }) =>
      input.beginTextSave(input_),
    statusOf: (originKey: string) => input.statusOf(originKey),
    subscribeStatus: subscribeUploadStatus,
    getStatusVersion: getUploadStatusVersion,
    // POO-455 (Q3-B): a green-state click opens the asset in the
    // conversation's RIGHT PANE (the controller-registered browserArea.
    // openFile channel — the library row's route, no view jump). The host's
    // files-view navigation stays the fallback when no project-scoped
    // opener is live (no scope / browser area).
    onViewAsset: (assetId: string) => {
      if (openProjectAssetInSidebar(assetId)) return
      input.onViewAsset(assetId)
    },
  }
}
