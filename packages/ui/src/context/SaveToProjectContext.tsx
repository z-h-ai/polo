/**
 * SaveToProjectContext - POO-367 unit 2/3: the optional channel that hands
 * the「保存到项目文件」entry actions (owned by the conversation host's upload
 * controller, apps/electron renderer) down into the shared UI leaf components
 * (TurnCard footer, MarkdownDocBlock card header, FileLinkContextMenu).
 *
 * The same dependency-injection pattern as PlatformContext, with one hard
 * rule from the card: packages/ui never touches electronAPI — the host
 * adapts its controller into the actions below and mounts the provider; the
 * leaves read `useSaveToProject()` and render NO entry when it is null
 * (personal / non-project sessions and any surface without a controller
 * therefore hide the entries without per-leaf permission logic).
 *
 * Gating is decided ONCE on the provider side (project session + write
 * capability); leaves never re-derive it.
 */

import { createContext, useContext } from 'react'

/** Green-state record an entry reads for its ✓ 已上传 face (mirrors the
 * controller's UploadStatusRecord structurally — no electron import). */
export interface SaveToProjectEntryStatus {
  phase: 'uploading' | 'done'
  name: string
  assetId: string | null
  mode: 'create' | 'replace' | null
}

/** The slice of the upload controller the leaf entries need. All methods are
 * stable identities from the controller; the version counter powers
 * `useSyncExternalStore` re-renders on status changes. */
export interface SaveToProjectEntryActions {
  /** One-click direct upload of a local file; `originKey` defaults to
   * `file:<path>` (the controller's convention) when omitted. */
  uploadFile(filePath: string, originKey?: string): Promise<unknown>
  /** Opens the naming dialog for a text artifact; the controller derives the
   * default name from the reply's first Markdown heading. */
  beginTextSave(input: { textContent: string; suggestedName?: string; originKey?: string }): void
  /** The green-state lookup for one entry identity. */
  statusOf(originKey: string): SaveToProjectEntryStatus | null
  /** Subscribe to status-store changes (the leaves' useSyncExternalStore). */
  subscribeStatus(listener: () => void): () => void
  /** Snapshot for useSyncExternalStore (a monotonically rising version). */
  getStatusVersion(): number
  /** Q6-B「去文件页查看」/ green-state click: files view + row highlight. */
  onViewAsset(assetId: string): void
}

const SaveToProjectContext = createContext<SaveToProjectEntryActions | null>(null)

export const SaveToProjectProvider = SaveToProjectContext.Provider

/** Null when the host did not mount a controller for this surface — the
 * leaves treat null as "no entry". */
export function useSaveToProject(): SaveToProjectEntryActions | null {
  return useContext(SaveToProjectContext)
}
