import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import { Archive, Bookmark, BookmarkCheck, Clock, FolderOpen, Info, MoreHorizontal, Plus, RotateCcw, Search, SearchX, Trash2, Upload, FileUp } from 'lucide-react'
import { toast } from 'sonner'
import type { PcAssetDto, PcEntryDto, PcEntrySummaryDto } from '@polo-ai/shared/protocol'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { StyledDropdownMenuContent, StyledDropdownMenuItem } from '@/components/ui/styled-dropdown'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { ViewportPortal } from '@/components/ui/viewport-portal'
import { useAppShellContext } from '@/context/AppShellContext'
import { useOptionalProductSpaceContext } from '@/context/ProductSpaceContext'
import { useRegisterDismissibleLayer } from '@/context/DismissibleLayerContext'
import { browserAreaMirrorsAtom, resolveSessionArea } from '@/atoms/browser-area'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { useTheme } from '@/hooks/useTheme'
import type { FilePreviewState } from '@/hooks/useLinkInterceptor'
import { readRpcErrorCode } from '../../../shared/rpc-error-bridge'
import { PROJECT_FILE_PREVIEW_MAX_BYTES } from '@/hooks/use-project-file-source'
import { AssetRow } from './AssetRow'
import { basenameOfPath, prepareAssetUploadFile } from './asset-upload-prep'
import { AssetUploadDialog, projectContextUploadErrorKey, type AssetUploadInput } from './AssetUploadDialog'
import { fileCopyInterpolation } from './project-failure-copy'
import { AssetReplaceDialog } from './AssetReplaceDialog'
import { AssetVersionsPopover } from './AssetVersionsPopover'
import { ProjectAssetPreviewOverlay } from './ProjectAssetPreviewOverlay'
import { ProjectCapabilityNotice } from './ProjectCapabilityNotice'
import { ProjectTrashView } from './ProjectTrashView'
import { FactDetailPanel } from './FactDetailPanel'
import { FactListItem } from './FactListItem'
import { ProjectFactsTrashSection } from './ProjectFactsTrashSection'
import { ProjectLibraryFilterBar, PROJECT_LIBRARY_CHIP_IDLE, PROJECT_LIBRARY_CHIP_SELECTED, type ProjectLibraryKindFilter } from './ProjectLibraryFilterBar'
import { mergeLibraryRows, type FactEntryItem } from './merge-library-rows'
import { factsErrorKey, useProjectFacts, type FactItem } from './useProjectFacts'
import {
  isPcCapabilityBlocked,
  isPcError,
  projectContextErrorKey,
  refetchProjectCapabilities,
  useProjectAssets,
  type PcFilters,
  type PcScope,
  type PcStatusFilter,
} from './useProjectAssets'

/**
 * The library page of the project surface (POO-196 → POO-328 → POO-456):
 * files and fact entries live in SEPARATE newest-first lists behind ONE
 * search box — the type filter is the 「资料 | 事实」 chip pair (default
 * 资料; POO-456 收一层), the toolbar keeps ONLY 搜索 / 上传 / the right-end
 * 「更多」 menu (新建事实 / 回收站 / 仅看事实源 / the 正在准备·处理失败 status
 * narrows / the 已归档 view all live in that menu, copy unchanged), and the
 * archived view still rides the production filter bar (its pressed 已归档
 * toggle is the way out). The old facts page is gone (POO-328 D2): its hook
 * (useProjectFacts) and its row/detail components carry over — a fact-entry
 * click opens the 380px detail column beside the list (a list-covering
 * detail layer when the shell is compact), a file click opens the
 * browser-area preview as before. Every server mutation is permission-
 * checked server-side; this surface renders outcomes and maps `pc_*`
 * failures to user copy via the shared error tables.
 *
 * POO-456 page-level drag & drop (Plan 决策 5): while the pane is ACTIVE
 * and the viewer holds the write bit, dropping FILES on the page uploads
 * them directly through the SAME prepared write the upload dialog's
 * confirmed submit makes (one plain file, no dialog); a FOLDER or a zip
 * (and any mixed/multi drop) opens the existing upload dialog so the batch
 * flows keep their confirm. A read-only member (and a hidden pane, and an
 * open dialog) leaves every drag event untouched — the takeover is fully
 * inert, and the handlers stop propagation so the parent layers (top bar /
 * composer) keep their own takeovers exclusive.
 *
 * A disabled/unusable capability (consensus S-08+E-3) replaces the whole pane
 * with neutral guidance instead of an error face.
 */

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
   * the request over (reset its filters and highlighted the row), so the host
   * can clear its own jump state.
   */
  onHighlightConsumed?: () => void
  /**
   * POO-328 D10: the 「参考了」 fact-entry jump (carried over from the deleted
   * facts pane). The library resets the page (type 事实, search/status/archived
   * cleared), waits for the re-read, and opens the entry's detail; when the
   * target is not on the loaded pages it is fetched directly (pcGetEntry) —
   * no more waiting forever.
   */
  initialEntryId?: { id: string } | null
  /**
   * POO-328 D10: acknowledges the jump — the library has taken the request
   * over, so the host can clear its own jump state.
   */
  onInitialEntryConsumed?: () => void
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

/** What the visible list shows, derived from the filter row (D3/D6). */
type LibraryDisplayMode =
  | 'merged'      // 全部, no status: files + entries, watermark-merged
  | 'files-only'  // 文件 / 事实源文件, or 全部 with a status chip
  | 'facts-only'  // 事实
  | 'archived'    // the 已归档 toggle

/** POO-456 page drop: the same archive test the upload dialog's pick
 * entries use (its helper is module-private there) — an archive routes to
 * the dialog's unpack flow, never to a direct page write. */
function pageDropLooksLikeZip(path: string): boolean {
  return path.toLowerCase().endsWith('.zip')
}

// POO-421 B2 (rule 06): memoized with the DEFAULT shallow comparison — the
// ChatPage mounts re-render per streamed text delta (session atom), and the
// library's props there are all stable between real changes (scope memo,
// consumed-callbacks, ids), so pure text streaming no longer re-renders it.
// The unmemoised base stays exported for render-count tests.
export function ProjectFileLibraryBase({ scope, active = true, uploadSignal = 0, onUploadSignalConsumed, sessionId, highlightAssetId, onHighlightConsumed, initialEntryId, onInitialEntryConsumed }: ProjectFileLibraryProps) {
  const { t } = useTranslation()
  const { isDark } = useTheme()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const appShell = useAppShellContext()
  const isCompactMode = appShell.isCompactMode ?? false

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
    prepDeadlineFloors,
    recheckAsset,
    upsertAsset,
    removeAsset,
    refreshTrash,
    upsertTrashAsset,
    removeTrashAsset,
    // POO-368 U4 contract (rule 13): the SWR防跳变 fields the list face wires.
    isDegraded,
    isValidating,
    validatingSince,
    staleError,
  } = library

  const [busyAssetId, setBusyAssetId] = React.useState<string | null>(null)
  const [uploadOpen, setUploadOpen] = React.useState(false)
  const [replaceAsset, setReplaceAsset] = React.useState<PcAssetDto | null>(null)
  const [versionsAsset, setVersionsAsset] = React.useState<PcAssetDto | null>(null)
  const [preview, setPreview] = React.useState<PreviewState | null>(null)
  const [previewLoading, setPreviewLoading] = React.useState(false)

  // POO-449 U2: the no-session preview overlay (ViewportPortal body float)
  // registers while `preview` is open — the surface owner closes through the
  // same `setPreview(null)` the overlay's own onClose runs. The close callback
  // is useCallback-stable: the body-layer registration effect keys on it, and
  // a fresh closure per render re-registered (and re-rendered consumers) every
  // pass — breaking the POO-421 memo bail-out for this component
  // (ChatDisplay.static-siblings isolated caught it on the release merge).
  const closePreviewForBodyLayer = React.useCallback(() => setPreview(null), [])
  useRegisterBodyLayer(preview !== null, closePreviewForBodyLayer, 'ProjectFileLibraryPreview')

  /* ── POO-328: the merged facts half (hook + filter state) ─────────────── */

  // POO-456 收一层: the chip pair defaults to 资料 — files and facts are no
  // longer merged into one list (the merged branch below survives the port
  // untouched but nothing routes to kind 'all' anymore).
  const [kindFilter, setKindFilter] = React.useState<ProjectLibraryKindFilter>('files')
  const [archivedOpen, setArchivedOpen] = React.useState(false)
  const [trashKind, setTrashKind] = React.useState<'files' | 'facts'>('files')
  const [selected, setSelected] = React.useState<FactItem | null>(null)
  const [creating, setCreating] = React.useState(false)

  // D3: the files hook stays on for the upload capability; the FACTS hook
  // only issues requests (and polls) when entries are needed — 全部 without a
  // status chip and 事实 need entries; 文件 / 事实源文件 and 全部-with-status
  // don't; the archived view is entries-only again. One search box (D5) feeds
  // both hooks; each keeps its own 300ms debounce.
  const factsWanted = archivedOpen
    || kindFilter === 'facts'
    || (kindFilter === 'all' && filters.status === 'all')
  const facts = useProjectFacts({ scope, enabled: factsWanted, active, initialKind: 'entries' })
  const { setView: setFactsView } = facts

  // The 已归档 toggle rides the hook's view (the wire answers archived
  // entries only; the toggle itself closes the entry filter row).
  React.useEffect(() => {
    setFactsView(archivedOpen ? 'archived' : 'active')
  }, [archivedOpen, setFactsView])

  // D3: the 事实源文件 type rides the assets wire as `factSource=true` (the
  // param of the retired 只看事实源 toggle); every other type clears it.
  React.useEffect(() => {
    const want = kindFilter === 'factsource' ? 'true' : null
    setFilters((prev) => (prev.factSource === want ? prev : { ...prev, factSource: want }))
  }, [kindFilter, setFilters])

  // The facts trash section mounts its own hook instance (view: trash) — this
  // main instance never enters trash.
  React.useEffect(() => {
    if (view === 'trash') setTrashKind('files')
  }, [view])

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
  // POO-358 review fix (B3 + review round 2 N1): the member read-only face
  // is decided by the REFRESHED capability answer — role member + the
  // server's own !canShare — never by a local policy snapshot, and NEVER for
  // an enterprise-wide READ-ONLY space (accessMode read_only keeps its own
  // 只读 copy; labeling it 仅管理员可编辑 would name the wrong remedy). After
  // a pc_forbidden write anywhere on the surface, the unconditional
  // invalidation + refetch lands the new answer here, so the precise policy
  // notice and the read-only face take over without a reload (PFC-09), and a
  // policy back to everyone restores the write face on the same mount
  // (PFC-10). A capabilities READ failure keeps its own faces (the blocked
  // guidance / the retryable banner), and pc_read_only errors keep their
  // dedicated copy — neither ever shows the policy notice. Every write entry
  // below ALSO gates on `canShare` (the server's own bit).
  const spaceAccessMode = useOptionalProductSpaceContext()?.activeProductSpace?.accessMode ?? null
  const managersOnlyForMe = !isPersonalSpace
    && spaceAccessMode !== 'read_only'
    && !isPcCapabilityBlocked(capabilityState)
    && capabilities?.role === 'member'
    && capabilities?.canShare === false

  const scopeRef = React.useRef(scope)
  scopeRef.current = scope
  // Read LIVE inside the async refusal classifier (stable callbacks never go
  // stale).
  const isPersonalSpaceRef = React.useRef(isPersonalSpace)
  isPersonalSpaceRef.current = isPersonalSpace
  const spaceAccessModeRef = React.useRef(spaceAccessMode)
  spaceAccessModeRef.current = spaceAccessMode

  /**
   * POO-358 (PFC-09, review round 2 必改 2): the refusal copy + convergence
   * for EVERY write classifier on the page. A `pc_forbidden` WRITE
   * invalidates the shared capability store unconditionally and AWAITS the
   * refreshed answer; the copy is then judged by that NEW verdict:
   * member + !canShare + a writable (non-personal, non-read-only) space →
   * the precise 仅管理员可编辑 key; anything else (enterprise read-only, a
   * manager viewer, a failed re-read) keeps the caller's shared pc_* table
   * copy. `fallbackKey` lets the FACTS-side writes keep their own table.
   */
  const writeRefusalCopyKey = React.useCallback(async (error: unknown, fallbackKey: string): Promise<string> => {
    if (!isPcError(error, 'pc_forbidden')) return fallbackKey
    const refreshed = await refetchProjectCapabilities(scopeRef.current)
    if (!isPersonalSpaceRef.current
      && spaceAccessModeRef.current !== 'read_only'
      && refreshed?.role === 'member'
      && refreshed?.canShare === false) {
      return 'projectContext.errors.fileEditPolicyForbidden'
    }
    return fallbackKey
  }, [])

  /** The confirm-dialog write handlers (delete / rebuild / restore throw the
   * KEY into the dialog's error face) — shared pc_* table fallback. */
  const pcForbiddenWriteKey = React.useCallback(
    (error: unknown) => writeRefusalCopyKey(error, projectContextErrorKey(error)),
    [writeRefusalCopyKey],
  )

  /** Same classifier for the FACTS-side writes (quick archive/delete) whose
   * shared table is `factsErrorKey`. */
  const factsWriteErrorCopy = React.useCallback(
    (error: unknown) => writeRefusalCopyKey(error, factsErrorKey(error)),
    [writeRefusalCopyKey],
  )

  /**
   * POO-358 review round 3 (R1): the DIALOG-path classifier — the upload,
   * batch-entry and replace submits rethrow with the judged copy key riding
   * the error (`pcErrorCopyKey`), which `projectContextUploadErrorKey` picks
   * up for the dialog face. A non-policy error travels UNCHANGED so the
   * mapper's own tables (prep failures, revision conflicts, …) keep working.
   */
  const uploadRefusalError = React.useCallback(async (error: unknown): Promise<unknown> => {
    if (!isPcError(error, 'pc_forbidden')) return error
    const key = await writeRefusalCopyKey(error, projectContextErrorKey(error))
    return Object.assign(new Error(key), { pcErrorCopyKey: key })
  }, [writeRefusalCopyKey])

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

  /**
   * POO-358 (PFC-09, review round 2 必改 2): one write-failure classifier for
   * the whole page. A `pc_forbidden` toast waits for the REFRESHED answer
   * (writeRefusalCopyKey) and names the policy ONLY when the new verdict says
   * member+!canShare on a writable space; everything else keeps the shared
   * pc_* table copy.
   */
  /** POO-383 review F2: the classified file-family copy carries `{{name}}` —
   * the toast always renders with the interpolation params (the asset's name
   * when the caller has it in hand; the empty-name banner form otherwise),
   * so the placeholder never reaches the screen verbatim. */
  const handleWriteFailure = React.useCallback(async (error: unknown, assetName?: string) => {
    toast.error(t(await writeRefusalCopyKey(error, projectContextErrorKey(error)), fileCopyInterpolation(assetName ?? '')))
  }, [writeRefusalCopyKey, t])

  const withBusy = async (asset: PcAssetDto, write: () => Promise<PcAssetDto | null>): Promise<boolean> => {
    setBusyAssetId(asset.id)
    try {
      const updated = await write()
      if (updated) upsertAsset(updated)
      return true
    } catch (error) {
      void handleWriteFailure(error, asset.name)
      return false
    } finally {
      setBusyAssetId(null)
    }
  }

  const handleSetConfirmed = (asset: PcAssetDto, confirmed: boolean) => {
    const activeScope = scopeRef.current
    void withBusy(asset, async () => {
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
          throw new Error(t(await pcForbiddenWriteKey(error)))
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
          // A WRITE refusal: same refreshed-answer copy judgment as delete.
          throw new Error(t(await pcForbiddenWriteKey(error)))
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
        void handleWriteFailure(error, asset.name)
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
      // POO-383 review F2: pc_download_failed keeps its dedicated Downloads
      // copy (the code override); every other classified key renders with the
      // asset name so `{{name}}` never reaches the screen verbatim.
      toast.error(t(projectContextErrorKey(error), fileCopyInterpolation(asset.name)))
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
      // POO-383 review F2: the asset is in hand — pass the interpolation so
      // the file-family copy names the file instead of the raw placeholder.
      toast.error(t(projectContextErrorKey(error), fileCopyInterpolation(asset.name)))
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
        toast.error(t(projectContextErrorKey(error), fileCopyInterpolation(asset.name)))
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
          toast.error(t(projectContextErrorKey(downloadError), fileCopyInterpolation(asset.name)))
        }
      } else {
        console.error('Project preview download failed:', downloadError)
        toast.error(t(projectContextErrorKey(downloadError), fileCopyInterpolation(asset.name)))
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
          // A WRITE refusal: same refreshed-answer copy judgment as delete.
          toast.error(t(await pcForbiddenWriteKey(error)))
        }
      } finally {
        setBusyAssetId(null)
      }
    })()
  }

  const handleUploadSubmit = async (input: AssetUploadInput) => {
    const activeScope = scopeRef.current
    let result: Awaited<ReturnType<typeof window.electronAPI.pcUploadFile>>
    try {
      result = await window.electronAPI.pcUploadFile({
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
        // POO-385: the prep-registered control token (progress + cancel).
        uploadToken: input.uploadToken,
      })
    } catch (error) {
      // R1: a policy refusal awaits the refreshed answer and throws the
      // judged copy key to the dialog; the page behind flips read-only via
      // the store's write-through.
      throw await uploadRefusalError(error)
    }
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
    let result: Awaited<ReturnType<typeof window.electronAPI.pcUploadFile>>
    try {
      result = await window.electronAPI.pcUploadFile({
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
        // POO-385: the prep-registered control token (progress + cancel —
        // the batch cancel path aborts in-flight entries through it).
        uploadToken: input.uploadToken,
      })
    } catch (error) {
      // R1: same dialog-copy judgment as the single upload (the batch row
      // shows the judged key; a refusal mid-batch also flips the page).
      throw await uploadRefusalError(error)
    }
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
    let result: Awaited<ReturnType<typeof window.electronAPI.pcUploadFile>>
    try {
      result = await window.electronAPI.pcUploadFile({ ...input, workspaceId: activeScope.workspaceId, productSpaceId: activeScope.productSpaceId, projectId: activeScope.projectId })
    } catch (error) {
      // R1: same dialog-copy judgment as the upload (the replace dialog
      // shows the judged key; the page behind flips read-only).
      throw await uploadRefusalError(error)
    }
    upsertAsset(result.asset)
    setReplaceAsset(null)
    toast.success(t(result.published ? 'projectContext.toast.replaced' : 'projectContext.toast.replaceProcessing'))
    void refresh()
  }

  const handleFiltersChange = (patch: Partial<PcFilters>) => {
    setFilters((prev) => ({ ...prev, ...patch }))
  }

  /** D5: the ONE search box feeds both hooks (each debounces its own wire). */
  const handleSearchChange = (value: string) => {
    handleFiltersChange({ q: value })
    facts.setQ(value)
  }

  // POO-456 收一层: the DEFAULT 资料 kind is not a user filter — an empty
  // list on a fresh library must read as the PLAIN empty face (the empty
  // card), not 「没有匹配的文件」. (Pre-POO-456 this was exactly
  // `!filtersActive`; the simplified chrome replaces it outright.)
  const pllEmptyFaceIdle = debouncedQ.length === 0 && filters.status === 'all' && kindFilter === 'files'

  // POO-261 review fix (F8): the 「参考了」 file jump — a jump into a filtered
  // list (a narrowed type filter, a search) would highlight a row that is not
  // even rendered. The jump therefore RESETS the page first (POO-456: type
  // 资料, archived closed, search/status cleared), then highlights the row;
  // the request is consumed immediately (the highlight itself lives HERE until
  // the next jump, so the host can clear its copy and a second click on the
  // same reference fires afresh).
  const [highlightedAssetId, setHighlightedAssetId] = React.useState<string | null>(null)
  const onHighlightConsumedRef = React.useRef(onHighlightConsumed)
  onHighlightConsumedRef.current = onHighlightConsumed
  React.useEffect(() => {
    if (!highlightAssetId) return
    // The trash view can hide the target row just like the filters do, so the
    // jump lands on the default active view.
    setKindFilter('files')
    setArchivedOpen(false)
    setFilters((prev) => (prev.q === '' && prev.status === 'all' ? prev : { ...prev, q: '', status: 'all' }))
    if (facts.q !== '') facts.setQ('')
    if (view !== 'active') setView('active')
    setHighlightedAssetId(highlightAssetId.id)
    onHighlightConsumedRef.current?.()
  }, [highlightAssetId, view, setView, facts])

  /* ── POO-328: merged list, detail, quick actions ───────────────────────── */

  const entryItems = React.useMemo(
    () => facts.items.filter((item): item is FactEntryItem => item.kind === 'entry'),
    [facts.items],
  )

  // D4: the watermark merge — only the 全部 view (no status chip) shows both
  // sources at once; the other modes render a single source straight through.
  const displayMode: LibraryDisplayMode = archivedOpen
    ? 'archived'
    : kindFilter === 'facts'
      ? 'facts-only'
      : (kindFilter === 'all' && filters.status === 'all') ? 'merged' : 'files-only'
  const mergedPage = React.useMemo(
    () => mergeLibraryRows(assets, entryItems, { assetsHasMore: hasMore, entriesHasMore: facts.hasMore }),
    [assets, entryItems, hasMore, facts.hasMore],
  )
  // Local safety net for the 事实源文件 type (same rationale as the hook's
  // local status filter): the wire filters factSource BEFORE pagination, but
  // a locally upserted row (e.g. a processing poll answer for a non-marked
  // file) would otherwise sneak back into the filtered view.
  const visibleAssets = React.useMemo(
    () => (kindFilter === 'factsource' ? assets.filter((asset) => asset.current.confirmedAt !== null) : assets),
    [assets, kindFilter],
  )
  const visibleRowCount = displayMode === 'merged'
    ? mergedPage.rows.length
    : displayMode === 'files-only' ? visibleAssets.length : entryItems.length
  const pendingLoad = loading || (factsWanted && facts.loading)

  const closeDetail = React.useCallback(() => {
    setCreating(false)
    setSelected(null)
  }, [])
  const detailOpen = creating || selected !== null

  // Compact: the detail covers the list, so it owns Esc through the shared
  // dismissible-layer bridge — the action registry's projectContextBack
  // yields while the layer is open (PanelStackContainer's overlay contract),
  // and the history popover's own capture-phase listener still wins first.
  useRegisterDismissibleLayer(
    isCompactMode && active && detailOpen
      ? { id: 'pc-library-compact-detail', type: 'custom' as const, isOpen: true, close: closeDetail }
      : null,
  )

  // A display-mode switch re-targets the list — the open detail may no longer
  // belong to what is shown (e.g. an entry selected under 全部, now on 文件).
  React.useEffect(() => {
    closeDetail()
  }, [displayMode, closeDetail])

  /* ── POO-368 rule 09/11: the right-pane mirror ─────────────────────────── */

  // The conversation's browser-area mirror drives BOTH the file rows'
  // activation outline (rule 09: the outline marks the file whose tab the
  // EXPANDED pane really shows) and the detail-column mutex (rule 11). The
  // AppShell-resident sync owns the subscription; these reads are pure.
  const mirrors = useAtomValue(browserAreaMirrorsAtom)
  const areaMirror = React.useMemo(
    () => (sessionId ? resolveSessionArea(mirrors, sessionId, scope.workspaceId, null) : null),
    [mirrors, sessionId, scope.workspaceId],
  )
  const activePaneAssetId = React.useMemo(() => {
    if (!areaMirror) return null
    // A collapsed pane and a carried-away popout show nothing (rule 05: while
    // the popout hosts the tabs the pane never lights a row).
    if (areaMirror.info.collapsed || areaMirror.info.popout !== null) return null
    const activeTab = areaMirror.info.tabs.find((tab) => tab.id === areaMirror.info.activeTabId) ?? null
    return activeTab?.file?.state === 'project' ? activeTab.file.assetId : null
  }, [areaMirror])

  // POO-368 rule 11 (Q9-A): UNCONDITIONAL mutual exclusion — the wide fact
  // detail column and the right pane are never visible together. ONE effect
  // executes both directions by the most recent action: opening the detail
  // collapses the pane; the pane (re-)appearing under an open detail closes
  // the detail; the detail closing by ANY means (×, Esc, filter change,
  // displayMode switch) restores the pane if — and only if — THIS mutex was
  // what collapsed it. A popped-out area is exempt (rule 05) and the compact
  // overlay form never participates.
  const mutexCollapsedPaneRef = React.useRef(false)
  const pendingPaneCollapseRef = React.useRef(false)
  // FIX3 复查 (P1-4): set when the mutex SENDS a restore; cleared when the
  // mirror is observed `collapsed === false`. While it is up, a detail that
  // re-opens (a 「参考了」 jump re-opened the wide column after the close that
  // triggered the restore) is the most recent action — the landing re-sends
  // the collapse instead of closing the detail (the old code left the pane
  // expanding under the open detail, or closed the re-opened detail).
  const pendingPaneRestoreRef = React.useRef(false)
  // FIX3 复查 (P2-10): per-handover bookkeeping — the session that owns the
  // mutex collapse (also read by the unmount cleanup), the compact state on
  // the previous run (compact→wide hand-off), and whether this session's
  // mirror has EVER been observed (the first arrival must not read as a
  // user re-expand).
  const mutexSessionRef = React.useRef<string | null>(null)
  const prevCompactRef = React.useRef(isCompactMode)
  const mirrorObservedRef = React.useRef(false)
  const prevDetailOpenRef = React.useRef(false)
  // FIX3 复查 (P2-10 b): the library remounts on a session switch (the
  // AppShell keys it) — with OUR mutex collapse still up the old session's
  // pane would stay collapsed forever. The cleanup undoes it. (The ref is
  // read into a local first — narrowing does not cross the closure.)
  React.useEffect(() => () => {
    const session = mutexSessionRef.current
    if (mutexCollapsedPaneRef.current && session) {
      void window.electronAPI?.browserArea?.setCollapsed?.({ sessionId: session, collapsed: false })?.catch(() => {})
    }
  }, [])
  React.useEffect(() => {
    const justOpened = detailOpen && !prevDetailOpenRef.current
    const justClosed = !detailOpen && prevDetailOpenRef.current
    prevDetailOpenRef.current = detailOpen
    if (!sessionId) return
    const paneCollapsed = areaMirror?.info.collapsed
    const popoutOpen = (areaMirror?.info.popout ?? null) !== null
    const compactToWide = prevCompactRef.current && !isCompactMode
    prevCompactRef.current = isCompactMode
    // P2-10 b) (prop-change variant): the session switched while the mutex
    // held the OLD session's pane — restore it before judging the new one.
    const mutexSessionSwitched = mutexSessionRef.current !== null && mutexSessionRef.current !== sessionId
    if (mutexSessionSwitched) {
      const previousSession = mutexSessionRef.current
      if (mutexCollapsedPaneRef.current && previousSession) {
        mutexCollapsedPaneRef.current = false
        pendingPaneRestoreRef.current = false
        void window.electronAPI?.browserArea?.setCollapsed?.({ sessionId: previousSession, collapsed: false })?.catch(() => {})
      }
      pendingPaneCollapseRef.current = false
    }
    mutexSessionRef.current = sessionId
    const mirrorFirstArrival = areaMirror !== null && !mirrorObservedRef.current
    mirrorObservedRef.current = areaMirror !== null
    if (paneCollapsed === true) pendingPaneCollapseRef.current = false
    const restoreLanded = paneCollapsed === false && pendingPaneRestoreRef.current
    if (paneCollapsed === false) pendingPaneRestoreRef.current = false
    // The detail closed: undo OUR collapse — but only when the pane really
    // still is collapsed (a user re-expand already did the work). The
    // restore is TRACKED (P1-4): if the detail re-opens before the mirrored
    // truth lands, the landing re-judges by the most recent action.
    if (justClosed) {
      if (mutexCollapsedPaneRef.current) {
        mutexCollapsedPaneRef.current = false
        if (paneCollapsed === true) {
          pendingPaneRestoreRef.current = true
          void window.electronAPI?.browserArea?.setCollapsed?.({ sessionId, collapsed: false })?.catch(() => {})
        }
      }
      return
    }
    if (isCompactMode || popoutOpen) return
    if (restoreLanded) {
      // P1-4: OUR restore landed — the detail re-opened meanwhile (the
      // 「参考了」 jump), so the detail is the most recent action: re-send
      // the collapse. Never closeDetail here (the landing is not a user
      // re-expand).
      if (detailOpen) {
        mutexCollapsedPaneRef.current = true
        pendingPaneCollapseRef.current = true
        void window.electronAPI?.browserArea?.setCollapsed?.({ sessionId, collapsed: true })?.catch(() => {})
      }
      return
    }
    if (
      detailOpen
      && paneCollapsed === false
      && (justOpened || compactToWide || mutexSessionSwitched || mirrorFirstArrival)
    ) {
      // P2-10 a)/b)/c): the detail's yield was never sent (the mirror was
      // absent at open, the session handed over, or the mutex was compact-
      // exempt) — the DETAIL is the most recent action: collapse the pane
      // rather than punishing the detail.
      mutexCollapsedPaneRef.current = true
      pendingPaneCollapseRef.current = true
      void window.electronAPI?.browserArea?.setCollapsed?.({ sessionId, collapsed: true })?.catch(() => {})
      return
    }
    // The pane (re-)expanded under an OPEN detail without this mutex having
    // a collapse in flight — the pane is the most recent action, so the
    // detail yields (永不同现). Our own collapse's broadcast race is shielded
    // by pendingPaneCollapseRef.
    if (detailOpen && paneCollapsed === false && !pendingPaneCollapseRef.current) {
      closeDetail()
    }
  }, [detailOpen, isCompactMode, sessionId, areaMirror, closeDetail])

  /* ── POO-368 U4 contract wiring (rule 13④⑤⑦, rule 17⑥) ─────────────────── */

  // The 2px revalidation line appears only when the revalidation outlives the
  // threshold (rule 13④: 300ms; a degraded miss shows it sooner, rule 13⑤:
  // 150ms). The threshold is a plain timer deciding VISIBILITY — the sweep
  // itself is the only animation, a CSS keyframe the global reduced-motion
  // rule stops into a static highlight bar (rule 17⑥).
  const listValidating = isValidating || (factsWanted && facts.isValidating)
  const listValidatingSince = isValidating ? validatingSince : facts.isValidating ? facts.validatingSince : null
  // FIX3 复查 (P1-3): the FACTS hook's borrow flag must not degrade the
  // list once no view needs facts (切到「文件」) — a disabled hook keeps its
  // last `isDegraded`, and the un-gated OR locked the whole file list inert
  // behind a borrow that no longer applies to it.
  const listDegraded = isDegraded || (factsWanted && facts.isDegraded)
  const [progressLineVisible, setProgressLineVisible] = React.useState(false)
  React.useEffect(() => {
    if (!listValidating || listValidatingSince == null) {
      setProgressLineVisible(false)
      return
    }
    const timer = window.setTimeout(() => setProgressLineVisible(true), listDegraded ? 150 : 300)
    return () => window.clearTimeout(timer)
  }, [listValidating, listValidatingSince, listDegraded])
  // POO-358 review fix (M3): the trash surface is WRITE affordances (恢复,
  // 清理). A viewer that lost the write permission while sitting INSIDE the
  // trash view (the policy flipped under us — PFC-09's invalidation just
  // landed canShare=false) falls back to the list face with the read-only
  // notice; no restore button or purge entry can render there. The view
  // state normalizes back below so the hook's lazy trash loads stop too.
  const trashViewAllowed = canShare
  React.useEffect(() => {
    if (view === 'trash' && !trashViewAllowed) setView('active')
  }, [view, trashViewAllowed, setView])

  const factsRefresh = React.useCallback(() => {
    void facts.refresh()
  }, [facts])

  // Entry quick actions (row 「⋯」 menu; active entries only — archived/trash
  // rows are bare): same writes and copy the old facts pane used.
  const handleQuickArchive = (entry: PcEntrySummaryDto) => {
    const activeScope = scopeRef.current
    window.electronAPI.pcArchiveEntry({
      workspaceId: activeScope.workspaceId,
      productSpaceId: activeScope.productSpaceId,
      projectId: activeScope.projectId,
      entryId: entry.id,
      input: { expectedRevision: entry.revision },
    }).then(() => {
      toast.success(t('projectContext.toast.entryArchived'))
      factsRefresh()
    }).catch(async (error: unknown) => {
      toast.error(t(await factsWriteErrorCopy(error)))
    })
  }

  const handleQuickDelete = (entry: PcEntrySummaryDto) => {
    const activeScope = scopeRef.current
    void requestConfirm({
      testId: 'pc-entry-delete-confirm',
      title: t('projectContext.entryDelete.title', { title: entry.title }),
      description: t('projectContext.entryDelete.description'),
      confirmLabel: t('projectContext.entryDelete.confirm'),
      cancelLabel: t('projectContext.entry.cancel'),
      onConfirm: async () => {
        try {
          await window.electronAPI.pcDeleteEntry({
            workspaceId: activeScope.workspaceId,
            productSpaceId: activeScope.productSpaceId,
            projectId: activeScope.projectId,
            entryId: entry.id,
            input: { expectedRevision: entry.revision },
          })
          toast.success(t('projectContext.toast.trashed'))
          factsRefresh()
        } catch (error) {
          throw new Error(t(await factsWriteErrorCopy(error)))
        }
      },
    })
  }

  const handleEntryCreated = (created: PcEntryDto) => {
    // The created entry becomes the open detail; the list re-syncs.
    setCreating(false)
    setSelected({ kind: 'entry', entry: created })
    factsRefresh()
  }

  const selectedRef = React.useRef(selected)
  selectedRef.current = selected

  // D8: 「在文件页查看」 stays on THIS page — type 文件, search cleared, detail
  // closed; the source file (when known) gets the row highlight.
  const handleOpenSourceInFiles = React.useCallback((assetId?: string) => {
    const target = assetId ?? (selectedRef.current?.kind === 'asset' ? selectedRef.current.asset.id : undefined)
    setKindFilter('files')
    setFilters((prev) => (prev.q === '' && prev.status === 'all' ? prev : { ...prev, q: '', status: 'all' }))
    if (facts.q !== '') facts.setQ('')
    if (target) setHighlightedAssetId(target)
    closeDetail()
  }, [closeDetail, facts])

  /* ── POO-328 D10: the 「参考了」 entry jump ─────────────────────────────── */

  const [pendingEntryRequest, setPendingEntryRequest] = React.useState<{ id: string } | null>(null)
  const lastHandledRequestRef = React.useRef<{ id: string } | null>(null)
  const onInitialEntryConsumedRef = React.useRef(onInitialEntryConsumed)
  onInitialEntryConsumedRef.current = onInitialEntryConsumed
  /** True while the post-reset re-read has not STARTED-FINISHED yet: the
   * loaded list is still the pre-reset one, so it cannot be trusted for the
   * in-page lookup. */
  const awaitFactsSettleRef = React.useRef(false)
  /** The direct-fetch fallback fires at most once per request. */
  const entryFallbackAttemptedRef = React.useRef(false)

  React.useEffect(() => {
    if (!initialEntryId || initialEntryId === lastHandledRequestRef.current) return
    lastHandledRequestRef.current = initialEntryId
    entryFallbackAttemptedRef.current = false
    setPendingEntryRequest(initialEntryId)
    // D10 reset: type 事实, search & status cleared, archived closed, any open
    // detail dismissed. The list must be re-trusted only after the re-read the
    // reset triggers has come and gone — a refetch follows whenever the facts
    // hook was idle (type flips), the committed query narrows the view, or the
    // archived view was open (view flips).
    awaitFactsSettleRef.current = !factsWanted || debouncedQ.length > 0 || archivedOpen
    closeDetail()
    setArchivedOpen(false)
    setKindFilter('facts')
    setFilters((prev) => (prev.q === '' && prev.status === 'all' ? prev : { ...prev, q: '', status: 'all' }))
    if (facts.q !== '') facts.setQ('')
    onInitialEntryConsumedRef.current?.()
  }, [initialEntryId, factsWanted, debouncedQ, archivedOpen, closeDetail, facts])

  // Honor the pending jump once the (re-read) list has settled and carries the
  // entry. A later list refresh never re-opens it — the pending state clears.
  // NOT on the loaded pages: fetch this entry directly and open its detail
  // without a row highlight (the old facts page just waited forever here).
  React.useEffect(() => {
    if (!pendingEntryRequest || !factsWanted) return
    if (awaitFactsSettleRef.current) {
      // POO-368 U4 handoff (verified 15/15): the SWR cache-hit path settles
      // WITHOUT ever entering `loading` — `isValidating` alone marks the
      // silent revalidation, so the settle gate must clear on either.
      if (facts.loading || facts.isValidating) awaitFactsSettleRef.current = false
      return
    }
    const hit = entryItems.find((item) => item.entry.id === pendingEntryRequest.id)
    if (hit) {
      setPendingEntryRequest(null)
      setCreating(false)
      setSelected(hit)
      return
    }
    if (entryFallbackAttemptedRef.current) return
    entryFallbackAttemptedRef.current = true
    const activeScope = scopeRef.current
    window.electronAPI.pcGetEntry({
      workspaceId: activeScope.workspaceId,
      productSpaceId: activeScope.productSpaceId,
      projectId: activeScope.projectId,
      entryId: pendingEntryRequest.id,
    }).then((response) => {
      setPendingEntryRequest(null)
      setCreating(false)
      setSelected({ kind: 'entry', entry: response.entry })
    }).catch((error: unknown) => {
      // The entry vanished (or the fetch failed): the shared facts-error copy
      // toasts; no new face is invented for it.
      setPendingEntryRequest(null)
      toast.error(t(factsErrorKey(error)))
    })
  }, [pendingEntryRequest, factsWanted, facts.loading, facts.isValidating, entryItems, t])

  /* ── POO-456 (Plan 决策 5): page-level drag & drop ──────────────────────── */

  const [pageDragActive, setPageDragActive] = React.useState(false)
  const pageDragDepthRef = React.useRef(0)
  // A hidden pane must not keep a lit drop overlay (the same reason the
  // preview drops on deactivate).
  React.useEffect(() => {
    if (!active) {
      setPageDragActive(false)
      pageDragDepthRef.current = 0
    }
  }, [active])

  // The takeover only arms for a WRITER on the LIVE pane. While the upload
  // (or replace) dialog is open the dialog owns its own drop zone — the page
  // stands down so a drop inside the dialog never double-routes. Read-only
  // members get the fully inert face: no preventDefault, no stopPropagation,
  // no state — the event travels exactly as before this code existed.
  const pageDropArmed = active && canShare && !uploadOpen && replaceAsset === null

  /**
   * Routes one page drop (Plan 决策 5): exactly one PLAIN file uploads
   * directly through the SAME prepared write the dialog's confirmed submit
   * makes (`prepareAssetUploadFile` → `handleUploadSubmit`); a folder, a
   * zip, and any mixed/multi drop open the EXISTING upload dialog instead —
   * the batch checklists keep their confirm, the page never batch-writes on
   * its own. A refused/failed write surfaces the mapped pc_* copy as a
   * toast (the page's shared error table; no dialog face to fill).
   */
  const routePageDrop = (dirPaths: string[], filePaths: string[]) => {
    if (dirPaths.length === 0 && filePaths.length === 1 && !pageDropLooksLikeZip(filePaths[0]!)) {
      void (async () => {
        try {
          const prepared = await prepareAssetUploadFile(filePaths[0]!, maxUploadBytes)
          await handleUploadSubmit({
            filePath: prepared.filePath,
            name: prepared.name,
            source: undefined,
            sizeBytes: prepared.sizeBytes,
            mime: prepared.mime,
            checksumSha256: prepared.digestSha256,
            uploadToken: prepared.uploadToken,
          })
        } catch (error) {
          toast.error(t(projectContextUploadErrorKey(error), fileCopyInterpolation(basenameOfPath(filePaths[0]!))))
        }
      })()
      return
    }
    if (dirPaths.length > 0 || filePaths.length > 0) setUploadOpen(true)
  }

  const handlePageDragEnter = (event: React.DragEvent) => {
    if (!pageDropArmed) return
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    pageDragDepthRef.current += 1
    setPageDragActive(true)
  }
  const handlePageDragOver = (event: React.DragEvent) => {
    if (!pageDropArmed) return
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
  }
  const handlePageDragLeave = (event: React.DragEvent) => {
    if (!pageDropArmed) return
    event.preventDefault()
    event.stopPropagation()
    pageDragDepthRef.current -= 1
    if (pageDragDepthRef.current <= 0) {
      pageDragDepthRef.current = 0
      setPageDragActive(false)
    }
  }
  const handlePageDrop = (event: React.DragEvent) => {
    if (!pageDropArmed) return
    if (!event.dataTransfer.types.includes('Files')) return
    event.preventDefault()
    event.stopPropagation()
    pageDragDepthRef.current = 0
    setPageDragActive(false)
    // Folder detection rides dataTransfer.items (webkitGetAsEntry) and must
    // run SYNCHRONOUSLY in the drop handler — the items die after an await
    // (the same constraint the dialog's drop documents).
    const dirPaths: string[] = []
    const filePaths: string[] = []
    for (const item of Array.from(event.dataTransfer.items)) {
      if (item.kind !== 'file') continue
      const entry = (item as unknown as {
        webkitGetAsEntry?: () => { isDirectory: boolean } | null
      }).webkitGetAsEntry?.()
      const file = item.getAsFile()
      const path = file ? (window.electronAPI.getFilePath?.(file) ?? null) : null
      if (!path) continue
      if (entry?.isDirectory) dirPaths.push(path)
      else filePaths.push(path)
    }
    routePageDrop(dirPaths, filePaths)
  }

  /* ── faces ─────────────────────────────────────────────────────────────── */

  const loadMoreVisible = displayMode === 'merged'
    ? mergedPage.hasMore
    : displayMode === 'files-only' ? hasMore : facts.hasMore
  const handleLoadMore = () => {
    // D4: 加载更多 gives EVERY still-paginating source one more page (at most
    // two requests), then the rows re-merge.
    if (displayMode === 'merged') {
      void loadMore()
      void facts.loadMore()
    } else if (displayMode === 'files-only') {
      void loadMore()
    } else {
      void facts.loadMore()
    }
  }

  const renderAssetRow = (asset: PcAssetDto) => (
    <AssetRow
      key={asset.id}
      asset={asset}
      highlight={highlightedAssetId === asset.id}
      // POO-368 rule 09: the activation outline, derived from the pane mirror
      // (the file whose tab the expanded pane shows).
      activeInPane={activePaneAssetId === asset.id}
      // FIX3 复查 (P1-2): the borrow-degraded state reaches the row so its
      // click entry can stand down with the list's pointer-events:none.
      degraded={listDegraded}
      busy={busyAssetId === asset.id || (previewLoading && preview?.asset.id === asset.id)}
      canManage={canManage}
      // POO-261 D4: replace and per-file retry are member actions under the
      // everyone policy — the admin re-checks authoritatively. POO-358
      // (rules 08/14): under 仅管理员可编辑 the per-file retry travels WITH
      // the write permission (canShare), replace too; the space-wide rebuild
      // stays canManage in both tiers.
      canReplace={canShare}
      canIndexRetry={canShare}
      prepTimedOut={timedOutIds.has(asset.id)}
      // POO-384 U6a/U6b: the per-asset 处理中 countdown and the 仅存储 hint
      // both quote the server-advertised parsing block (optional on older
      // admins — both faces degrade honestly without it). F4 review fix: the
      // countdown's deadline carries the hook's first-seen floor, so the
      // badge never shows expired for a row the hook still waits on.
      expectedParsingSeconds={capabilities?.parsing?.expectedParsingSeconds ?? null}
      deadlineFloorAt={prepDeadlineFloors.get(asset.id) ?? null}
      storeOnlyFormats={capabilities?.parsing?.storeOnly ?? null}
      onRecheck={(target) => recheckAsset(target.id)}
      onPreview={handlePreview}
      onDownload={(target) => void handleDownload(target)}
      onFetchToLocal={(target) => void handleFetchToLocal(target)}
      onReplace={handleReplace}
      onSetConfirmed={canShare ? handleSetConfirmed : undefined}
      onShowVersions={handleShowVersions}
      onDelete={canShare ? handleDelete : undefined}
      onRebuild={handleRebuild}
      onIndexRetry={handleIndexRetry}
    />
  )

  const renderFactRow = (item: FactEntryItem) => (
    <FactListItem
      key={`entry-${item.entry.id}`}
      item={item}
      selected={selected !== null
        && item.kind === selected.kind
        && (item.kind === 'entry' ? item.entry.id === selected.entry.id : false)}
      onSelect={(next) => {
        setCreating(false)
        setSelected(next)
      }}
      // POO-358 (rule 15): a read-only member's rows lose the quick
      // archive/trash menu with the rest of the write affordances.
      onArchive={displayMode === 'archived' || !canShare ? undefined : handleQuickArchive}
      onDelete={displayMode === 'archived' || !canShare ? undefined : handleQuickDelete}
    />
  )

  const detailPanel = (variant: 'wide' | 'compact') => (
    <FactDetailPanel
      scope={scope}
      selection={selected}
      createMode={creating}
      // POO-358 (rule 15): the read-only member gets the pure READING face —
      // no edit/archive/trash/restore buttons in the detail.
      canWrite={canShare}
      onWriteForbidden={pcForbiddenWriteKey}
      onBack={variant === 'compact' ? closeDetail : undefined}
      onClose={variant === 'wide' ? closeDetail : undefined}
      onChanged={factsRefresh}
      onCreated={handleEntryCreated}
      onOpenInFiles={handleOpenSourceInFiles}
    />
  )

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

  if (view === 'trash' && trashViewAllowed) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-2" data-testid="pc-library-trash">
        {/* D7: ONE trash entry; inside, the 「文件 | 事实」 switch (default
            文件). Each page keeps its own rows, restore and (entries) purge. */}
        <div className="flex flex-wrap items-center gap-1.5">
          <button
            type="button"
            aria-pressed={trashKind === 'files'}
            onClick={() => setTrashKind('files')}
            data-testid="pc-trash-kind-files"
            className={trashKind === 'files' ? PROJECT_LIBRARY_CHIP_SELECTED : PROJECT_LIBRARY_CHIP_IDLE}
          >
            {t('projectContext.tabs.files')}
          </button>
          <button
            type="button"
            aria-pressed={trashKind === 'facts'}
            onClick={() => setTrashKind('facts')}
            data-testid="pc-trash-kind-facts"
            className={trashKind === 'facts' ? PROJECT_LIBRARY_CHIP_SELECTED : PROJECT_LIBRARY_CHIP_IDLE}
          >
            {t('projectContext.tabs.facts')}
          </button>
        </div>
        {trashKind === 'files' ? (
          <ProjectTrashView
            assets={trashAssets}
            loading={trashLoading}
            errorKey={trashErrorKey}
            busyAssetId={busyAssetId}
            // F8 review fix: the trash rows' 仅存储 hint reads the SAME
            // storeOnly list as the library rows (same capabilities source).
            storeOnlyFormats={capabilities?.parsing?.storeOnly ?? null}
            hasMore={trashHasMore}
            loadingMore={trashLoadingMore}
            onLoadMore={() => void loadMoreTrash()}
            onRestore={handleRestore}
            onRefresh={() => void refreshTrash()}
            onBack={() => setView('active')}
          />
        ) : (
          <ProjectFactsTrashSection
            scope={scope}
            active={active}
            onBack={() => setView('active')}
            onEntryMutated={factsRefresh}
          />
        )}
        {confirmElement}
      </div>
    )
  }

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col gap-2 px-3 py-2"
      data-testid="pc-library"
      onDragEnter={handlePageDragEnter}
      onDragOver={handlePageDragOver}
      onDragLeave={handlePageDragLeave}
      onDrop={handlePageDrop}
    >
      {pageDragActive && (
        /* The drag takeover's face — the dialog's drop overlay vocabulary
           (POO-456): pointer-events-none so the drop lands on the page. */
        <div
          className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl border-2 border-dashed border-accent bg-background/80"
          data-testid="pc-library-drop-overlay"
        >
          <span className="flex items-center gap-2 text-[13px] font-medium text-accent">
            <FileUp className="h-4 w-4" aria-hidden="true" />
            {t('projectContext.upload.dropHint')}
          </span>
        </div>
      )}
      {/* Toolbar (POO-456 收一层): search / upload / the right-end 「更多」
          menu — 新建事实 and 回收站 moved INTO that menu with the copy and
          the WRITE-side canShare gate they carried as toolbar buttons
          (POO-358 POL-379 rules 14/15: a viewer who cannot share never sees
          them — the trash LIST answers 403 for a member under
          managers-only, so the entry goes with it). The filter-type items
          (仅看事实源 / 正在准备 / 处理失败 / 已归档) keep the old filter
          bar's ungated visibility. */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[180px] flex-1">
          <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input
            value={filters.q}
            onChange={(event) => handleSearchChange(event.target.value)}
            placeholder={t('projectContext.library.searchPlaceholderMerged')}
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
            <Upload className="h-3.5 w-3.5" aria-hidden="true" />
            {t('projectContext.library.upload')}
          </Button>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={t('common.more')}
              data-testid="pll-more-button"
              className="relative ml-auto shrink-0 rounded-lg p-1.5 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
            >
              <MoreHorizontal className="h-4 w-4" />
            </button>
          </DropdownMenuTrigger>
          <StyledDropdownMenuContent align="end" sideOffset={6}>
            {canShare && (
              <StyledDropdownMenuItem onClick={() => { closeDetail(); setCreating(true) }} data-testid="pll-more-new-fact">
                <Plus className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.facts.newEntry')}</span>
              </StyledDropdownMenuItem>
            )}
            {canShare && (
              <StyledDropdownMenuItem onClick={() => setView('trash')} data-testid="pll-more-trash">
                <Trash2 className="h-3.5 w-3.5" />
                <span className="flex-1">{t('projectContext.library.trash')}</span>
              </StyledDropdownMenuItem>
            )}
            <StyledDropdownMenuItem
              onClick={() => setKindFilter(kindFilter === 'factsource' ? 'files' : 'factsource')}
              data-testid="pll-more-factsource"
            >
              <Bookmark className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectContext.library.factSourceOnly')}</span>
            </StyledDropdownMenuItem>
            <StyledDropdownMenuItem
              onClick={() => handleFiltersChange({ status: filters.status === 'processing' ? 'all' : 'processing' })}
              data-testid="pll-more-processing"
            >
              <Clock className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectContext.statusFilter.processing')}</span>
            </StyledDropdownMenuItem>
            <StyledDropdownMenuItem
              onClick={() => handleFiltersChange({ status: filters.status === 'failed' ? 'all' : 'failed' })}
              data-testid="pll-more-failed"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectContext.statusFilter.failed')}</span>
            </StyledDropdownMenuItem>
            <StyledDropdownMenuItem onClick={() => setArchivedOpen(true)} data-testid="pll-more-archived">
              <Archive className="h-3.5 w-3.5" />
              <span className="flex-1">{t('projectContext.facts.archivedView')}</span>
            </StyledDropdownMenuItem>
          </StyledDropdownMenuContent>
        </DropdownMenu>
      </div>

      {/* Filter row (POO-456 收一层): the 「资料 | 事实」 chip pair ONLY —
          the two kinds render SEPARATE lists (default 资料, no merged view).
          The archived view — reached from the 「更多」 menu — still rides the
          production bar, whose pressed 已归档 toggle stays the way out. */}
      {!archivedOpen ? (
        <div className="flex flex-wrap items-center gap-1.5" data-testid="pll-kind-row">
          <button
            type="button"
            aria-pressed={kindFilter !== 'facts'}
            onClick={() => setKindFilter('files')}
            data-testid="pll-kind-files"
            className={kindFilter !== 'facts' ? PROJECT_LIBRARY_CHIP_SELECTED : PROJECT_LIBRARY_CHIP_IDLE}
          >
            {t('projectContext.kindFilter.files')}
          </button>
          <button
            type="button"
            aria-pressed={kindFilter === 'facts'}
            onClick={() => setKindFilter('facts')}
            data-testid="pll-kind-facts"
            className={kindFilter === 'facts' ? PROJECT_LIBRARY_CHIP_SELECTED : PROJECT_LIBRARY_CHIP_IDLE}
          >
            {t('projectContext.tabs.facts')}
          </button>
        </div>
      ) : (
        <ProjectLibraryFilterBar
          kind={kindFilter}
          onKindChange={setKindFilter}
          status={filters.status}
          onStatusChange={(status) => handleFiltersChange({ status })}
          archived={archivedOpen}
          onArchivedToggle={() => setArchivedOpen((open) => !open)}
        />
      )}

      {isCompactMode && detailOpen ? (
        /* Compact (PFMERGE-14): the detail covers the list — back + Esc out. */
        <div className="flex min-h-0 flex-1 flex-col" data-testid="pc-facts-detail-overlay">
          {detailPanel('compact')}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 gap-2">
          {/* D9: the list column MUST be shrinkable (min-w-0) — a long entry
              preview must never push the 380px detail column off screen. */}
          <div className="flex min-h-0 flex-1 flex-col min-w-0">
            {/* POO-358 (rules 14/18): the ONE light notice for a member of a
                managers-only project — the settings read-only bar's exact
                color/size language, non-blocking, above the list. The
                enterprise-wide read-only keeps its own copy (rule 18 边界):
                this shows ONLY on the precise manager-only-for-me verdict. */}
            {managersOnlyForMe && (
              <p
                role="note"
                data-testid="pc-readonly-notice"
                className="m-0 mb-1 flex shrink-0 items-start gap-[8px] rounded-xl bg-foreground-5 px-[12px] py-[10px] text-[12px] leading-[1.55] text-muted-foreground"
              >
                <Info className="mt-[2px] h-[14px] w-[14px] shrink-0" aria-hidden="true" />
                <span>{t('projectContext.readOnlyNotice')}</span>
              </p>
            )}
            {errorKey && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
                role="alert"
                data-testid="pc-error"
              >
                <span className="flex-1">{t(errorKey, fileCopyInterpolation(''))}</span>
                <Button variant="ghost" className="h-6 px-2 text-[12px] text-destructive" onClick={() => void refresh()} data-testid="pc-error-retry">
                  {t('projectContext.library.retry')}
                </Button>
              </div>
            )}

            {factsWanted && facts.errorKey && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-xl border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive"
                role="alert"
                data-testid="pc-facts-error"
              >
                <span className="flex-1">{t(facts.errorKey, fileCopyInterpolation(''))}</span>
                <Button variant="ghost" className="h-6 px-2 text-[12px] text-destructive" onClick={factsRefresh} data-testid="pc-facts-error-retry">
                  {t('projectContext.library.retry')}
                </Button>
              </div>
            )}

            {/* POO-368 rule 13④⑤ + rule 17⑥: the 2px SWR revalidation line —
                visible only while the revalidation outlives the threshold
                (300ms; a degraded miss 150ms); the sweep stops into a static
                highlight bar under reduced motion. */}
            {progressLineVisible && (
              <div
                aria-hidden="true"
                className="h-0.5 w-full shrink-0 overflow-hidden rounded-full bg-foreground/10"
                data-testid="pc-list-progress-line"
              >
                <div className="animate-pc-list-progress-sweep h-full w-1/3 rounded-full bg-accent" />
              </div>
            )}

            {/* POO-368 rule 13⑦ + FIX3 复查 (P2-7): the revalidation failed
                but the kept data stays — the inline staleness bar with the
                retry. The facts half is gated like the error bar above: a
                stale flag carried by the disabled facts hook must not hang
                over the 文件 view. */}
            {(staleError || (factsWanted && facts.staleError)) && (
              <div
                className="flex flex-wrap items-center gap-2 rounded-xl border border-info/30 bg-info/10 px-3 py-2 text-[12px] text-info-text"
                role="status"
                data-testid="pc-stale-banner"
              >
                <span className="flex-1">{t('projectContext.library.staleListTitle')} ·</span>
                <Button
                  variant="ghost"
                  className="h-6 px-2 text-[12px] text-info-text"
                  data-testid="pc-stale-retry"
                  onClick={() => {
                    staleError?.retry()
                    facts.staleError?.retry()
                  }}
                >
                  {t('projectContext.library.retry')}
                </Button>
              </div>
            )}

            {/* Loading / empty / list — the three required faces. FIX3 复查
                (rule 13⑤ 骨架行): the first load (no borrowed content to
                show) renders fixed-height skeleton rows instead of the
                「加载中」 text — same rhythm as the rows they become; the
                global reduced-motion rule stops the pulse. */}
            {pendingLoad && visibleRowCount === 0 && (
              <div className="flex flex-col gap-1.5 py-1" role="status" data-testid="pc-loading">
                {Array.from({ length: 5 }, (_, index) => (
                  <div
                    key={index}
                    aria-hidden="true"
                    className="h-[52px] animate-pulse rounded-xl bg-foreground/[0.04]"
                  />
                ))}
              </div>
            )}

            {!pendingLoad && visibleRowCount === 0 && !errorKey && !(factsWanted && facts.errorKey) && (
              displayMode === 'archived' ? (
                <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border px-5 py-10 text-center" data-testid="pc-facts-empty">
                  <Archive className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  <p className="text-[13px] text-foreground">{t('projectContext.facts.archivedEmptyTitle')}</p>
                  <p className="text-[12px] text-muted-foreground">{t('projectContext.facts.archivedEmptyHint')}</p>
                </div>
              ) : displayMode === 'facts-only' ? (
                debouncedQ.length > 0 ? (
                  <div className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-border px-5 py-10 text-center" data-testid="pc-facts-empty-filtered">
                    <SearchX className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                    <p className="text-[13px] text-foreground">{t('projectContext.facts.noMatchesTitle')}</p>
                    <p className="text-[12px] text-muted-foreground">{t('projectContext.facts.noMatchesHint')}</p>
                  </div>
                ) : (
                  <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border px-5 py-10 text-center" data-testid="pc-facts-empty">
                    <BookmarkCheck className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                    <p className="text-[13px] text-foreground">{t('projectContext.facts.emptyTitle')}</p>
                    <p className="text-[12px] text-muted-foreground">{t('projectContext.facts.emptyHint')}</p>
                  </div>
                )
              // POO-456 收一层: the DEFAULT 资料 kind is not a user filter
              // (see pllEmptyFaceIdle) — a truly empty library reads as the
              // plain empty card, not 「没有匹配的文件」.
              ) : !pllEmptyFaceIdle ? (
                <div className="flex flex-col items-center justify-center gap-1 rounded-2xl border border-dashed border-border px-5 py-10 text-center" data-testid="pc-empty-filtered">
                  <SearchX className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  <p className="text-[13px] text-foreground">{t('projectContext.library.noMatchesTitle')}</p>
                  <p className="text-[12px] text-muted-foreground">{t('projectContext.library.noMatchesHint')}</p>
                </div>
              ) : (
                <div className="flex flex-col items-center justify-center gap-2 rounded-2xl border border-dashed border-border px-5 py-10 text-center" data-testid="pc-empty">
                  <FolderOpen className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                  <p className="text-[13px] text-foreground">{t('projectContext.library.emptyTitle')}</p>
                  {/* POO-358 review round 4 (缺陷 5): a viewer WITHOUT the
                      write permission gets the neutral read-only hint — the
                      upload/drag guidance would steer an impossible action.
                      The write-guidance button below stays canShare-gated
                      (never renders here). POO-456: 新建事实 lives in the
                      「更多」 menu — the empty card follows the same rule. */}
                  <p className="text-[12px] text-muted-foreground">
                    {!canShare
                      ? t('projectContext.library.emptyHintMergedReadOnly')
                      : isPersonalSpace
                        ? t('projectContext.library.emptyHintMergedPersonal')
                        : t('projectContext.library.emptyHint')}
                  </p>
                  {canShare && (isPersonalSpace || libraryReady) && (
                    <Button className="mt-1 h-8 gap-1.5 px-3 text-[12px]" onClick={() => setUploadOpen(true)} data-testid="pc-empty-upload">
                      <Upload className="h-3.5 w-3.5" aria-hidden="true" />
                      {t('projectContext.library.upload')}
                    </Button>
                  )}
                </div>
              )
            )}

            {visibleRowCount > 0 && (
              <div
                className={`flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto pb-2${listDegraded ? ' pointer-events-none select-none opacity-60' : ''}`}
                data-testid="pc-list"
                aria-busy={listDegraded ? 'true' : undefined}
              >
                {displayMode === 'merged' && mergedPage.rows.map((row) =>
                  row.kind === 'asset' ? renderAssetRow(row.asset) : renderFactRow(row.fact))}
                {displayMode === 'files-only' && visibleAssets.map((asset) => renderAssetRow(asset))}
                {(displayMode === 'facts-only' || displayMode === 'archived') && entryItems.map((item) => renderFactRow(item))}
                {loadMoreVisible && (
                  <Button
                    variant="ghost"
                    className="h-8 text-[12px] text-muted-foreground"
                    onClick={handleLoadMore}
                    disabled={loadingMore || facts.loadingMore}
                    data-testid="pc-load-more"
                  >
                    {loadingMore || facts.loadingMore ? t('projectContext.library.loadingMore') : t('projectContext.library.loadMore')}
                  </Button>
                )}
              </div>
            )}
          </div>

          {/* Wide (PFMERGE-06): the entry detail opens beside the list. */}
          {!isCompactMode && detailOpen && (
            <div
              className="flex w-[380px] shrink-0 flex-col rounded-xl border border-border p-3"
              data-testid="pc-facts-detail-column"
            >
              {detailPanel('wide')}
            </div>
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
            // POO-450 (U8): the 指着说 mount binds the asset's identity +
            // lifecycle verdicts; with no conversation bound on this overlay
            // the first send creates a visible session in this workspace.
            project={{
              productSpaceId: scopeRef.current.productSpaceId,
              projectId: scopeRef.current.projectId,
              assetId: preview.asset.id,
            }}
            fileEditorPolicy={{
              projectPolicy: {
                assetStatus: preview.asset.status,
                trashedAt: preview.asset.trashedAt ?? null,
              },
              workspaceId: scopeRef.current.workspaceId,
            }}
            isDark={isDark}
            onClose={() => setPreview(null)}
          />
        </ViewportPortal>
      )}

      {confirmElement}
    </div>
  )
}

export const ProjectFileLibrary = React.memo(ProjectFileLibraryBase)
ProjectFileLibrary.displayName = 'ProjectFileLibrary'
