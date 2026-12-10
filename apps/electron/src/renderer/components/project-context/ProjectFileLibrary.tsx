import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import * as Icons from 'lucide-react'
import { toast } from 'sonner'
import type { PcAssetDto } from '@polo-ai/shared/protocol'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { ViewportPortal } from '@/components/ui/viewport-portal'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { useTheme } from '@/hooks/useTheme'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { PROJECT_FILE_PREVIEW_MAX_BYTES } from '@/hooks/use-project-file-source'
import { AssetRow } from './AssetRow'
import { basenameOfPath } from './asset-upload-prep'
import { AssetUploadDialog, type AssetUploadInput } from './AssetUploadDialog'
import { AssetReplaceDialog } from './AssetReplaceDialog'
import { AssetVersionsPopover } from './AssetVersionsPopover'
import { ProjectAssetPreviewOverlay } from './ProjectAssetPreviewOverlay'
import { ProjectCapabilityNotice } from './ProjectCapabilityNotice'
import { ProjectTrashView } from './ProjectTrashView'
import {
  isPcCapabilityBlocked,
  projectContextErrorKey,
  useProjectAssets,
  type PcFilters,
  type PcScope,
  type PcStatusFilter,
} from './useProjectAssets'

/**
 * The files tab of the project surface (POO-196, POO-261): the team library
 * and the knowledge projection in ONE list — search, the 只看事实源 toggle,
 * the processing-status filter, upload (when the enterprise aggregate allows
 * sharing), the trash view and per-row actions. Every server mutation is
 * permission-checked server-side; this surface renders outcomes and maps
 * `pc_*` failures to user copy via useProjectAssets' shared table.
 *
 * A disabled/unusable capability (consensus S-08+E-3) replaces the whole pane
 * with neutral guidance instead of an error face.
 */

/** 状态 chips (Spec R8): 全部 / 可用 / 处理中 / 失败. `available` means
 * indexed + unsupported — a stored file that cannot be indexed is still
 * usable, never relabelled as full-text searchable (consensus S-09). */
const STATUS_FILTERS: readonly PcStatusFilter[] = ['all', 'available', 'processing', 'failed']

export interface ProjectFileLibraryProps {
  scope: PcScope
  /** False pauses refresh + the processing poll while the pane is hidden. */
  active?: boolean
  /**
   * UB4 (U5): one-shot open request for the EXISTING upload dialog — the
   * project empty-state「上传」action card switches to this tab and raises
   * the signal; the dialog opens through the same `setUploadOpen` the
   * toolbar button uses (no rewritten upload flow). Opening is still gated
   * by the real `canShare` capability: a read_only member gets the honest
   * library face, never a fabricated upload.
   */
  uploadSignal?: number
  /**
   * UB4 (U5): acknowledge a consumed upload signal (the dialog actually
   * opened) so a later pane remount never re-opens it.
   */
  onUploadSignalConsumed?: () => void
  /**
   * POO-261 C6: the hosting session's id — names the session whose record
   * carries the trusted project folder name for 「下载到本机」. Absent (no
   * session context) simply hides the row-menu entry; the fetch RPC itself
   * re-validates the session↔project binding server-side.
   */
  sessionId?: string
  /**
   * POO-261 C7/D12: the 「参考了」 file jump — a fresh object per click (the
   * nonce-bearing reference ChatPage hands over), so the SAME referenced file
   * can be re-jumped. The row with this asset id is highlighted (and scrolled
   * into view) until the next jump, so the user can find the referenced file
   * in a long list.
   */
  highlightAssetId?: { id: string } | null
  /**
   * POO-261 review fix (F8): acknowledges the jump — the library has taken
   * the request over (reset its filters and highlighted the row), so the
   * host can clear its own jump state.
   */
  onHighlightConsumed?: () => void
}

/** POO-304 (D10): the no-session overlay payload — `path` = the downloaded
 * local copy (the generic host reuses the TAB viewer for it); `state` = the
 * legacy cloud HTML fallback (preview grant / bounded read), kept only on
 * this route. 清理批 (rule 15): `tooLarge` = the download grant reported over
 * the 100 MB render gate — the overlay shows the too-large face with the two
 * OS actions instead of mounting the viewer. U4b 随批改进 1: `sizeBytes` = the
 * same download snapshot the gate judged (the local copy's, else the grant's)
 * — forwarded so the shared office viewer judges the xlsx library cap BEFORE
 * any read (the tab path has its mirror size; the overlay path had none). */
interface PreviewState {
  asset: PcAssetDto
  path?: string
  state?: FilePreviewState
  tooLarge?: boolean
  sizeBytes?: number | null
}

export function ProjectFileLibrary({ scope, active = true, uploadSignal = 0, onUploadSignalConsumed, sessionId, highlightAssetId, onHighlightConsumed }: ProjectFileLibraryProps) {
  const { t } = useTranslation()
  const { isDark } = useTheme()
  const { requestConfirm, confirmElement } = useConfirmDialog()

  const library = useProjectAssets({ scope, enabled: true, active })
  const {
    capabilities,
    capabilityState,
    assets,
    loading,
    errorKey,
    hasMore,
    loadingMore,
    filters,
    debouncedQ,
    setFilters,
    view,
    setView,
    trashAssets,
    trashLoading,
    trashErrorKey,
    trashHasMore,
    trashLoadingMore,
    refresh,
    loadMore,
    loadMoreTrash,
    timedOutIds,
    recheckAsset,
    upsertAsset,
    removeAsset,
    refreshTrash,
    upsertTrashAsset,
    removeTrashAsset,
  } = library

  const [busyAssetId, setBusyAssetId] = React.useState<string | null>(null)
  const [uploadOpen, setUploadOpen] = React.useState(false)
  const [replaceAsset, setReplaceAsset] = React.useState<PcAssetDto | null>(null)
  const [versionsAsset, setVersionsAsset] = React.useState<PcAssetDto | null>(null)
  const [preview, setPreview] = React.useState<PreviewState | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)

  // Review R-11: the pane stays MOUNTED while hidden (X6), so a preview left
  // open would keep its document-level capture Esc listener registered —
  // pressing Esc on the messages pane would close an INVISIBLE overlay and
  // swallow that keystroke. Dropping the preview when the pane deactivates is
  // the smaller change vs. threading an active flag into the overlay's
  // listeners, and re-opening is one click away.
  React.useEffect(() => {
    if (!active) {
      setPreview(null)
      setVersionsAsset(null)
    }
  }, [active])

  const maxUploadBytes = capabilities?.limits.maxUploadBytes ?? 0
  const canShare = capabilities?.canShare ?? false
  const canManage = capabilities?.canManage ?? false
  const libraryReady = capabilities?.library.status === 'ready'
  // POO-269 D18/PSP-07 (UI-3): the committed-PERSONAL space's upload gate is
  // `canShare` ALONE — the background opens the library on the first upload,
  // so a personal library sits at status 'none' until then and a
  // `libraryReady` gate would keep every entry disabled forever. The
  // enterprise gate keeps `libraryReady`; an un-hydrated kind keeps it too.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const isPersonalSpace = committedSpaceKind === 'personal'

  const scopeRef = React.useRef(scope)
  scopeRef.current = scope

  // UB4 (U5): consume the empty-state upload card's one-shot request — the
  // dialog opens only through the existing `setUploadOpen` once the REAL
  // capability has spoken (`canShare`); the signal is acknowledged exactly
  // when the dialog opened, so a pane remount never re-opens it, and a
  // read_only member simply never sees it (the library face stays honest).
  const onUploadSignalConsumedRef = React.useRef(onUploadSignalConsumed)
  onUploadSignalConsumedRef.current = onUploadSignalConsumed
  React.useEffect(() => {
    if (!uploadSignal || uploadSignal <= 0) return
    // glm F3 review note: the !canShare hang here is deliberate — capabilities
    // may still be loading at mount; consuming the signal on !canShare would
    // break the async-capability race (verified: discard breaks the common
    // path). A late capability gain opening the dialog without a fresh click
    // is accepted (read_only never gains capability mid-mount in practice).
    if (!canShare) return
    setUploadOpen(true)
    onUploadSignalConsumedRef.current?.()
  }, [uploadSignal, canShare])

  const withBusy = async (assetId: string, write: () => Promise<PcAssetDto | null>): Promise<boolean> => {
    setBusyAssetId(assetId)
    try {
      const updated = await write()
      if (updated) upsertAsset(updated)
      return true
    } catch (error) {
      toast.error(t(projectContextErrorKey(error)))
      return false
    } finally {
      setBusyAssetId(null)
    }
  }

  const handleSetConfirmed = (asset: PcAssetDto, confirmed: boolean) => {
    const activeScope = scopeRef.current
    void withBusy(asset.id, async () => {
      const result = await window.electronAPI.pcSetConfirmed({
        workspaceId: activeScope.workspaceId,
        productSpaceId: activeScope.productSpaceId,
        projectId: activeScope.projectId,
        assetId: asset.id,
        input: { expectedVersion: asset.current.version, confirmed },
      })
      toast.success(t(confirmed ? 'projectContext.toast.confirmedSet' : 'projectContext.toast.confirmedUnset'))
      return result.asset
    })
  }

  /** POO-261 D13: the row menu's 「版本记录」 opens the version-history
   * overlay; downloads from it never mutate the library. */
  const handleShowVersions = (asset: PcAssetDto) => {
    setVersionsAsset(asset)
  }

  // Destructive move to trash: the explicit second ask (Apple HIG) names the
  // file and the retention semantics before anything is sent.
  const handleDelete = (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    void requestConfirm({
      testId: 'pc-delete-confirm',
      title: t('projectContext.delete.title', { name: asset.name }),
      description: t('projectContext.delete.description'),
      confirmLabel: t('projectContext.delete.confirm'),
      cancelLabel: t('projectContext.delete.cancel'),
      onConfirm: async () => {
        // X5: a raw RPC failure used to escape the confirm shell as an
        // unlabelled error; map it through the shared pc_* table so the
        // dialog surfaces real copy (revision conflict, forbidden, …).
        try {
          const result = await window.electronAPI.pcTrashAsset({
            workspaceId: activeScope.workspaceId,
            productSpaceId: activeScope.productSpaceId,
            projectId: activeScope.projectId,
            assetId: asset.id,
            expectedRevision: asset.revision,
          })
          removeAsset(asset.id)
          upsertTrashAsset(result.asset)
          toast.success(t('projectContext.toast.trashed'))
        } catch (error) {
          throw new Error(t(projectContextErrorKey(error)))
        }
      },
    })
  }

  const handleReplace = (asset: PcAssetDto) => {
    setReplaceAsset(asset)
  }

  // S-05: the entry a failed row offers. The confirm names the real scope —
  // the admin re-projects the WHOLE space's index, not just this one file — so
  // nobody reads it as a per-file retry. The accepted job id is the only
  // answer the wire gives; the status badge picks the result up on the next
  // sync.
  const handleRebuild = (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    void requestConfirm({
      testId: 'pc-rebuild-confirm',
      title: t('projectContext.rebuild.title', { name: asset.name }),
      description: t('projectContext.rebuild.description'),
      confirmLabel: t('projectContext.rebuild.confirm'),
      cancelLabel: t('projectContext.rebuild.cancel'),
      onConfirm: async () => {
        try {
          const result = await window.electronAPI.pcRebuild({
            workspaceId: activeScope.workspaceId,
            productSpaceId: activeScope.productSpaceId,
            projectId: activeScope.projectId,
          })
          // `result.jobId` is the acceptance receipt; the user-facing answer is
          // the toast plus the re-sync that picks up the new projection.
          void result.jobId
          toast.success(t('projectContext.toast.rebuildRequested'))
          void refresh()
        } catch (error) {
          throw new Error(t(projectContextErrorKey(error)))
        }
      },
    })
  }

  // POO-215 U5: the failed row's per-file retry — one click, no scope
  // confirm: it re-queues exactly this asset's CURRENT version (uploader or
  // manager; the admin re-checks and answers pc_validation_error for a
  // non-failed version). The accepted `{ jobId }` is the receipt; the admin
  // flips the version to `processing` in the same transaction, so the
  // refresh below picks the new badge up right away. The processing copy
  // quotes the advertised parse budget when the capabilities carry one.
  const handleIndexRetry = (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    void (async () => {
      setBusyAssetId(asset.id)
      try {
        await window.electronAPI.pcIndexRetry({
          workspaceId: activeScope.workspaceId,
          productSpaceId: activeScope.productSpaceId,
          projectId: activeScope.projectId,
          assetId: asset.id,
        })
        const expectedSeconds = capabilities?.parsing?.expectedParsingSeconds
        toast.success(expectedSeconds
          ? t('projectContext.toast.indexRetryRequested', { seconds: expectedSeconds })
          : t('projectContext.toast.indexRetryRequestedSlow'))
        void refresh()
      } catch (error) {
        toast.error(t(projectContextErrorKey(error)))
      } finally {
        setBusyAssetId(null)
      }
    })()
  }

  const handleDownload = async (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    setBusyAssetId(asset.id)
    try {
      // v1 destination: the user's Downloads folder (no save-as RPC exists in
      // the renderer bridge yet); the toast reveals the saved file. The trusted
      // side NEVER overwrites (Finder-style no-clobber ordinal), so a taken
      // name comes back renamed — surface that instead of letting the file
      // 「vanish」 into a (2) copy the user cannot find.
      const homeDir = await window.electronAPI.getHomeDir()
      const safeName = asset.name.replace(/[/\\:]+/g, '_')
      const targetPath = `${homeDir.replace(/\/+$/, '')}/Downloads/${safeName}`
      const result = await window.electronAPI.pcDownloadAsset({
        workspaceId: activeScope.workspaceId,
        productSpaceId: activeScope.productSpaceId,
        projectId: activeScope.projectId,
        assetId: asset.id,
        targetPath,
      })
      const savedName = basenameOfPath(result.savedPath)
      const reveal = {
        action: {
          label: t('projectContext.toast.reveal'),
          onClick: () => void window.electronAPI.showInFolder(result.savedPath),
        },
      }
      if (savedName !== safeName) {
        toast.success(t('projectContext.toast.downloadedRenamed', { name: savedName }), reveal)
      } else {
        toast.success(t('projectContext.toast.downloaded', { name: asset.name }), reveal)
      }
    } catch (error) {
      toast.error(t(projectContextErrorKey(error)))
    } finally {
      setBusyAssetId(null)
    }
  }

  /** POO-261 C6 拍板点 2: 「下载到本机」 — the CURRENT version lands in the
   * on-device project folder (the trusted side owns every path component:
   * the renderer passes ids + the hosting sessionId only). The toast reveals
   * the saved path with 「在文件夹中显示」, mirroring handleDownload.
   * POO-304 (D5): the row menu ALWAYS passes `largeFileConfirmed: true` —
   * this is the explicit 「下载到本机」 action, no size dialog on top. */
  const handleFetchToLocal = async (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    setBusyAssetId(asset.id)
    try {
      const result = await window.electronAPI.pcFetchProjectFile({
        workspaceId: activeScope.workspaceId,
        productSpaceId: activeScope.productSpaceId,
        projectId: activeScope.projectId,
        ...(sessionId ? { sessionId } : {}),
        assetId: asset.id,
        largeFileConfirmed: true,
      })
      if ('needsConfirm' in result) {
        // Unreachable while `largeFileConfirmed: true` (the gate only fires
        // on an unconfirmed oversized grant) — kept so the union stays honest.
        toast.error(t('projectContext.errors.localFileFailed'))
      } else {
        toast.success(t('projectContext.toast.fetchedToLocal', { path: result.path, name: result.name }), {
          action: {
            label: t('projectContext.toast.reveal'),
            onClick: () => void window.electronAPI.showInFolder(result.path),
          },
        })
      }
    } catch (error) {
      toast.error(t(projectContextErrorKey(error)))
    } finally {
      setBusyAssetId(null)
    }
  }

  /**
   * POO-304 (D10 / FP-17): 「预览」 rides ONE flow for every previewable type.
   *
   * WITH a selected session the preview IS the sidebar reference tab — the
   * SAME `openFile({sessionId, ref})` the conversation clicks ride, so the
   * download, the >50 MB confirm and the version notice all live in the tab
   * content (nothing else happens here).
   *
   * WITHOUT a session (拍板点 2 的浮层路径) the SAME download runs here
   * (sessionId omitted; the >50 MB confirm rides THIS surface's own
   * ConfirmDialog — there is no tab to close on cancel) and the local copy
   * shows in the generic `ProjectAssetPreviewOverlay` (D10: 正文复用页签查看
   * 器). The legacy CLOUD grant path (`pcGetPreviewUrl`, HTML only) survives
   * ONLY here as the degradation when the download could not serve (D10:
   * 云端路径只留在无会话浮层上).
   */
  const handlePreview = async (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    if (sessionId) {
      void window.electronAPI?.browserArea?.openFile?.({
        sessionId,
        ref: {
          type: 'project-file',
          id: asset.id,
          // The list row's version IS the current one; this entry has no
          // separately referenced version, so the notice bar never fires.
          version: asset.current.version,
          refVersion: asset.current.version,
          productSpaceId: activeScope.productSpaceId,
          projectId: activeScope.projectId,
        },
        title: asset.name,
      })?.catch((error) => {
        console.error('Failed to open the project file preview tab:', error)
        toast.error(t(projectContextErrorKey(error)))
      })
      return
    }
    setPreviewLoading(true)
    try {
      let result = await window.electronAPI.pcFetchProjectFile({
        workspaceId: activeScope.workspaceId,
        productSpaceId: activeScope.productSpaceId,
        projectId: activeScope.projectId,
        assetId: asset.id,
      })
      // 清理批 (rule 15): the download grant is the only size the renderer
      // sees before rendering — remember it and judge the 100 MB render gate
      // against it AFTER the (user-confirmed) download, BEFORE mounting the
      // viewer. 收口 (rule 15 盲区门): an already-registered REUSED copy
      // carries no grant size — the trusted side stats it and rides
      // `sizeBytes` on the saved shape; the same gate applies to it.
      let grantedSizeBytes: number | null = null
      if ('needsConfirm' in result) {
        grantedSizeBytes = result.sizeBytes
        const confirmed = await requestConfirm({
          testId: 'pc-preview-large-confirm',
          title: t('browserArea.file.largeTitle', { size: Math.ceil(result.sizeBytes / 1_000_000) }),
          description: t('browserArea.file.largeBody'),
          confirmLabel: t('browserArea.file.downloadToLocal'),
          destructive: false,
        })
        if (!confirmed) return
        const retry = await window.electronAPI.pcFetchProjectFile({
          workspaceId: activeScope.workspaceId,
          productSpaceId: activeScope.productSpaceId,
          projectId: activeScope.projectId,
          assetId: asset.id,
          largeFileConfirmed: true,
        })
        if ('needsConfirm' in retry) throw new Error('unexpected needsConfirm after confirmation')
        result = retry
      }
      const copySizeBytes = 'sizeBytes' in result && typeof result.sizeBytes === 'number' ? result.sizeBytes : null
      setPreview({
        asset,
        path: result.path,
        ...((grantedSizeBytes !== null && grantedSizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES)
          || (copySizeBytes !== null && copySizeBytes > PROJECT_FILE_PREVIEW_MAX_BYTES)
          ? { tooLarge: true }
          : {}),
        // The snapshot the gate judged — the local copy's size when the
        // download reported it, else the grant's pre-confirm answer.
        sizeBytes: copySizeBytes ?? grantedSizeBytes,
      })
    } catch (downloadError) {
      // HTML keeps the legacy cloud degradation on THIS path only (D10): the
      // short-lived preview grant, then the bounded text read, then the toast.
      if (asset.current.mime === 'text/html') {
        try {
          let content: string | null = null
          try {
            const grant = await window.electronAPI.pcGetPreviewUrl({
              workspaceId: activeScope.workspaceId,
              productSpaceId: activeScope.productSpaceId,
              projectId: activeScope.projectId,
              assetId: asset.id,
            })
            const response = await fetch(grant.url)
            if (response.ok) content = await response.text()
          } catch {
            content = null
          }
          if (content === null) {
            const read = await window.electronAPI.pcReadAsset({
              workspaceId: activeScope.workspaceId,
              productSpaceId: activeScope.productSpaceId,
              projectId: activeScope.projectId,
              assetId: asset.id,
            })
            content = read.content
          }
          setPreview({
            asset,
            state: { type: 'html', filePath: asset.name, content },
          })
        } catch {
          console.error('Project preview cloud fallback failed:', downloadError)
          toast.error(t(projectContextErrorKey(downloadError)))
        }
      } else {
        console.error('Project preview download failed:', downloadError)
        toast.error(t(projectContextErrorKey(downloadError)))
      }
    } finally {
      setPreviewLoading(false)
    }
  }

  const handleRestore = (asset: PcAssetDto) => {
    const activeScope = scopeRef.current
    void (async () => {
      setBusyAssetId(asset.id)
      try {
        await window.electronAPI.pcRestoreAsset({
          workspaceId: activeScope.workspaceId,
          productSpaceId: activeScope.productSpaceId,
          projectId: activeScope.projectId,
          assetId: asset.id,
          input: { expectedRevision: asset.revision },
        })
        removeTrashAsset(asset.id)
        toast.success(t('projectContext.toast.restored', { name: asset.name }))
        // The restored file rejoins the active library — re-sync it now.
        void refresh()
      } catch (error) {
        if (readRpcErrorCode(error) === 'pc_revision_conflict') {
          toast.error(t('projectContext.errors.revisionConflict'))
          void refreshTrash()
        } else {
          toast.error(t(projectContextErrorKey(error)))
        }
      } finally {
        setBusyAssetId(null)
      }
    })()
  }

  const handleUploadSubmit = async (input: AssetUploadInput) => {
    const activeScope = scopeRef.current
    const result = await window.electronAPI.pcUploadFile({
      workspaceId: activeScope.workspaceId,
      productSpaceId: activeScope.productSpaceId,
      projectId: activeScope.projectId,
      mode: 'create',
      filePath: input.filePath,
      name: input.name,
      // POO-261: the client no longer writes tags (the wire field stays for
      // the frozen contract); every upload lands with the empty set.
      tags: [],
      source: input.source,
      sizeBytes: input.sizeBytes,
      mime: input.mime,
      checksumSha256: input.checksumSha256,
    })
    upsertAsset(result.asset)
    setUploadOpen(false)
    // published=false ⇒ the version is still processing; the status badge
    // shows 处理中 and the next refresh picks up the indexed state.
    toast.success(t(result.published ? 'projectContext.toast.uploaded' : 'projectContext.toast.uploadProcessing'))
    void refresh()
  }

  // POO-210 batch mode: the per-entry write is the SAME create RPC minus the
  // dialog-closing side effects — the checklist keeps running between entries
  // and reports once, via onBatchSettled.
  const handleBatchEntrySubmit = async (input: AssetUploadInput) => {
    const activeScope = scopeRef.current
    const result = await window.electronAPI.pcUploadFile({
      workspaceId: activeScope.workspaceId,
      productSpaceId: activeScope.productSpaceId,
      projectId: activeScope.projectId,
      mode: 'create',
      filePath: input.filePath,
      name: input.name,
      tags: [],
      source: input.source,
      sizeBytes: input.sizeBytes,
      mime: input.mime,
      checksumSha256: input.checksumSha256,
    })
    upsertAsset(result.asset)
  }

  const handleBatchSettled = (totals: { succeeded: number; failed: number }) => {
    if (totals.succeeded > 0) {
      toast.success(t('projectContext.toast.batchUploaded', { count: totals.succeeded }))
    }
    void refresh()
  }

  const handleReplaceSubmit = async (input: import('@polo-ai/shared/protocol').PcUploadFileInput) => {
    const activeScope = scopeRef.current
    const result = await window.electronAPI.pcUploadFile({ ...input, workspaceId: activeScope.workspaceId, productSpaceId: activeScope.productSpaceId, projectId: activeScope.projectId })
    upsertAsset(result.asset)
    setReplaceAsset(null)
    toast.success(t(result.published ? 'projectContext.toast.replaced' : 'projectContext.toast.replaceProcessing'))
    void refresh()
  }

  const handleFiltersChange = (patch: Partial<PcFilters>) => {
    setFilters((prev) => ({ ...prev, ...patch }))
  }

  const filtersActive = filters.factSource !== null || filters.status !== 'all' || debouncedQ.length > 0

  // POO-261 review fix (F8): the 「参考了」 file jump — a jump into a filtered
  // list (只看事实源 on, a search narrowing the view) would highlight a row
  // that is not even rendered. The jump therefore RESETS those two filters
  // first, then highlights the row; the request is consumed immediately (the
  // highlight itself lives HERE until the next jump, so the host can clear
  // its copy and a second click on the same reference fires afresh).
  const [highlightedAssetId, setHighlightedAssetId] = React.useState<string | null>(null)
  const onHighlightConsumedRef = React.useRef(onHighlightConsumed)
  onHighlightConsumedRef.current = onHighlightConsumed
  React.useEffect(() => {
    if (!highlightAssetId) return
    // POO-261 review follow-up: the trash view and the status filter can hide
    // the target row just like the fact-source toggle and search do, so the
    // jump resets all of them (landing on the default active view).
    setFilters((prev) => (prev.factSource === null && prev.q === '' && prev.status === 'all'
      ? prev
      : { ...prev, factSource: null, q: '', status: 'all' }))
    if (view !== 'active') setView('active')
    setHighlightedAssetId(highlightAssetId.id)
    onHighlightConsumedRef.current?.()
  }, [highlightAssetId, view, setView])

  // S-08+E-3: an unusable capability replaces the whole pane with neutral
  // guidance — no error face, no engine words. None of these states offers a
  // retry: each needs an outside action (sign in, admin setup, storage
  // provisioning). The transient unreachable case stays in the pane below as
  // the retryable pc-error banner.
  if (isPcCapabilityBlocked(capabilityState)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col px-3 py-2" data-testid="pc-library-blocked">
        <ProjectCapabilityNotice state={capabilityState} />
        {confirmElement}
      </div>
    )
  }

  if (view === 'trash') {
    return (
      <div className="flex min-h-0 flex-1 flex-col px-3 py-2" data-testid="pc-library-trash">
        <ProjectTrashView
          assets={trashAssets}
          loading={trashLoading}
          errorKey={trashErrorKey}
          busyAssetId={busyAssetId}
          hasMore={trashHasMore}
          loadingMore={trashLoadingMore}
          onLoadMore={() => void loadMoreTrash()}
          onRestore={handleRestore}
          onRefresh={() => void refreshTrash()}
          onBack={() => setView('active')}
        />
        {confirmElement}
      </div>
    )
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-2" data-testid="pc-library">
      {/* Toolbar: search / fact-source toggle / status / upload / trash */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[180px] flex-1">
          <Icons.Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            value={filters.q}
            onChange={(event) => handleFiltersChange({ q: event.target.value })}
            placeholder={t('projectContext.library.searchPlaceholder')}
            className="h-8 pl-8"
            data-testid="pc-search"
          />
        </div>
        {canShare && (
          <Button
            className="h-8 gap-1.5 px-3 text-[12px]"
            onClick={() => setUploadOpen(true)}
            // POO-269 PSP-07 (UI-3): personal gates on canShare only — the
            // library opens with the first upload, so 'ready' never comes.
            disabled={isPersonalSpace ? false : !libraryReady}
            data-testid="pc-upload-button"
          >
            <Icons.Upload className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.library.upload')}
          </Button>
        )}
        <Button
          variant="ghost"
          className="h-8 gap-1.5 px-2 text-[12px] text-muted-foreground"
          onClick={() => setView('trash')}
          data-testid="pc-trash-button"
        >
          <Icons.Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
          {t('projectContext.library.trash')}
        </Button>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" data-testid="pc-filter-row">
        {/* POO-261: the 只看事实源 toggle rides the wire as factSource=true —
            filtering happens BEFORE pagination server-side. */}
        <button
          type="button"
          aria-pressed={filters.factSource === 'true'}
          onClick={() => handleFiltersChange({ factSource: filters.factSource === 'true' ? null : 'true' })}
          data-testid="pc-factsource-filter"
          className={
            filters.factSource === 'true'
              ? 'rounded-full border border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] px-2.5 py-0.5 text-[12px] text-accent'
              : 'rounded-full border border-border px-2.5 py-0.5 text-[12px] text-foreground-70 hover:bg-foreground/5'
          }
        >
          <Icons.Bookmark className="mr-1 inline h-3 w-3 align-[-2px]" aria-hidden="true" />
          {t('projectContext.library.factSourceOnly')}
        </button>
        <div className="mx-1 h-4 w-px bg-border" aria-hidden="true" />
        {STATUS_FILTERS.map((status) => {
          const selected = filters.status === status
          return (
            <button
              key={status}
              type="button"
              aria-pressed={selected}
              onClick={() => handleFiltersChange({ status })}
              data-testid={`pc-status-filter-${status}`}
              className={
                selected
                  ? 'rounded-full bg-foreground/10 px-2.5 py-0.5 text-[12px] font-medium text-foreground'
                  : 'rounded-full px-2.5 py-0.5 text-[12px] text-muted-foreground hover:bg-foreground/5'
              }
            >
              {t(`projectContext.statusFilter.${status}`)}
            </button>
          )
        })}
      </div>

      {errorKey && (
        <div
          className="flex flex-wrap items-center gap-2 rounded-[10px] border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
          role="alert"
          data-testid="pc-error"
        >
          <span className="flex-1">{t(errorKey)}</span>
          <Button variant="ghost" className="h-6 px-2 text-[12px] text-destructive" onClick={() => void refresh()} data-testid="pc-error-retry">
            {t('projectContext.library.retry')}
          </Button>
        </div>
      )}

      {/* Loading / empty / list — the three required faces */}
      {loading && assets.length === 0 && (
        <p className="py-6 text-center text-[13px] text-muted-foreground" role="status" data-testid="pc-loading">
          {t('projectContext.library.loading')}
        </p>
      )}

      {!loading && !errorKey && assets.length === 0 && (
        filtersActive ? (
          <div className="flex flex-col items-center justify-center gap-1 rounded-[16px] border border-dashed border-border px-5 py-10 text-center" data-testid="pc-empty-filtered">
            <Icons.SearchX className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="text-[13px] text-foreground">{t('projectContext.library.noMatchesTitle')}</p>
            <p className="text-[12px] text-muted-foreground">{t('projectContext.library.noMatchesHint')}</p>
          </div>
        ) : (
          <div className="flex flex-col items-center justify-center gap-2 rounded-[16px] border border-dashed border-border px-5 py-10 text-center" data-testid="pc-empty">
            <Icons.FolderOpen className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
            <p className="text-[13px] text-foreground">{t('projectContext.library.emptyTitle')}</p>
            <p className="text-[12px] text-muted-foreground">
              {isPersonalSpace ? t('projectContext.library.emptyHintPersonal') : t('projectContext.library.emptyHint')}
            </p>
            {canShare && (isPersonalSpace || libraryReady) && (
              <Button className="mt-1 h-8 gap-1.5 px-3 text-[12px]" onClick={() => setUploadOpen(true)} data-testid="pc-empty-upload">
                <Icons.Upload className="h-3.5 w-3.5" aria-hidden="true" />
                {t('projectContext.library.upload')}
              </Button>
            )}
          </div>
        )
      )}

      {assets.length > 0 && (
        <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pb-2" data-testid="pc-list">
          {assets.map((asset) => (
            <AssetRow
              key={asset.id}
              asset={asset}
              highlight={highlightedAssetId === asset.id}
              busy={busyAssetId === asset.id || (previewLoading && preview?.asset.id === asset.id)}
              canManage={canManage}
              // POO-261 D4: replace and per-file retry are member actions now
              // — the uploader/manager presentation gates are gone (the admin
              // re-checks authoritatively); canShare still guards replace.
              canReplace={canShare}
              canIndexRetry
              prepTimedOut={timedOutIds.has(asset.id)}
              onRecheck={(target) => recheckAsset(target.id)}
              onPreview={handlePreview}
              onDownload={(target) => void handleDownload(target)}
              onFetchToLocal={(target) => void handleFetchToLocal(target)}
              onReplace={handleReplace}
              onSetConfirmed={handleSetConfirmed}
              onShowVersions={handleShowVersions}
              onDelete={handleDelete}
              onRebuild={handleRebuild}
              onIndexRetry={handleIndexRetry}
            />
          ))}
          {hasMore && (
            <Button
              variant="ghost"
              className="h-8 text-[12px] text-muted-foreground"
              onClick={() => void loadMore()}
              disabled={loadingMore}
              data-testid="pc-load-more"
            >
              {loadingMore ? t('projectContext.library.loadingMore') : t('projectContext.library.loadMore')}
            </Button>
          )}
        </div>
      )}

      <AssetUploadDialog
        open={uploadOpen}
        maxUploadBytes={maxUploadBytes}
        onClose={() => setUploadOpen(false)}
        onSubmit={handleUploadSubmit}
        scope={scopeRef.current}
        parsing={capabilities?.parsing}
        onBatchEntry={handleBatchEntrySubmit}
        onBatchSettled={handleBatchSettled}
      />

      <AssetReplaceDialog
        open={replaceAsset !== null}
        asset={replaceAsset}
        scope={scope}
        maxUploadBytes={maxUploadBytes}
        onClose={() => setReplaceAsset(null)}
        onSubmit={handleReplaceSubmit}
      />

      {/* POO-261 D13: the row menu's 版本记录 overlay (download an old
          version; rollback is a re-upload, per the hint inside). */}
      <AssetVersionsPopover
        scope={scope}
        asset={versionsAsset}
        onClose={() => setVersionsAsset(null)}
      />

      {preview && (
        // S-10 + X20: untrusted shared HTML renders through the hardened
        // overlay (non-relaxable CSP + scripts-only sandbox) on the z-modal
        // token, not a raw absolute layer under real modals.
        // POO-304 (D10 层叠缺陷): the overlay mounts through ViewportPortal —
        // the panel content slot's stacking context (z-0/z-[1]) used to pin
        // the fixed overlay BELOW the session-list column (z-[2] sibling);
        // portaling to the viewport root restores the z-modal contract. The
        // PanelSlot and the session-list column z-order are untouched.
        // POO-304 (D10 U3): the overlay is now the GENERIC no-session host —
        // the local copy renders through the SAME viewer the file tab uses;
        // the cloud HTML fallback keeps its hardened frame.
        <ViewportPortal>
          <ProjectAssetPreviewOverlay
            path={preview.path}
            state={preview.state}
            tooLarge={preview.tooLarge}
            sizeBytes={preview.sizeBytes}
            isDark={isDark}
            onClose={() => setPreview(null)}
          />
        </ViewportPortal>
      )}

      {confirmElement}
    </div>
  )
}
