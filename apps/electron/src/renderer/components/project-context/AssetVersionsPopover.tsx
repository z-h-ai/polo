import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { X } from 'lucide-react'
import { toast } from 'sonner'
import type { PcAssetDto, PcAssetVersionHistoryItem } from '@polo-ai/shared/protocol'
// POO-449 U2: the SUBPATH import — the root barrel is stubbed wholesale
// in many component-test harnesses; the context module is pure React and
// safe to load real everywhere (same discipline as the drawer shim).
import { useRegisterBodyLayer } from '@polo-ai/ui/context'
import { ViewportPortal } from '@/components/ui/viewport-portal'
import { cn } from '@/lib/utils'
import { basenameOfPath, formatAssetBytes } from './asset-upload-prep'
import { formatAssetDate } from './AssetRow'
import { fileCopyInterpolation } from './project-failure-copy'
import { projectContextErrorKey, type PcScope } from './useProjectAssets'

/**
 * POO-261 D13: the version-history overlay (「版本记录」), opened from a file
 * row's 「⋯」 menu. The wire answers newest-first (`PcAssetVersionsResponse`)
 * and the overlay lists each version with 谁放的 · 时间 · 大小 plus a
 * per-version 下载 that rides `pcDownloadAsset`'s version parameter — an old
 * version is downloaded, never auto-restored (the replace-hint at the top
 * names the only rollback path: 下载旧版后再上传即为新版本).
 *
 * Rendering follows the AssetMentionPopover floating-layer pattern
 * (ViewportPortal + fixed panel, the repo's unanchored-overlay base) with the
 * popover-styled surface classes.
 */

export interface AssetVersionsPopoverProps {
  scope: PcScope
  /** Non-null opens the overlay for that row; null renders nothing. */
  asset: PcAssetDto | null
  onClose: () => void
}

/** One version's download → the user's Downloads folder (the same no-clobber
 * destination the row-level 下载 uses; the trusted side never overwrites). */
async function downloadVersion(scope: PcScope, asset: PcAssetDto, version: number, t: (key: string, options?: Record<string, unknown>) => string): Promise<void> {
  const homeDir = await window.electronAPI.getHomeDir()
  const safeName = asset.name.replace(/[/\\:]+/g, '_')
  const targetPath = `${homeDir.replace(/\/+$/, '')}/Downloads/${safeName}`
  try {
    const result = await window.electronAPI.pcDownloadAsset({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      assetId: asset.id,
      version,
      targetPath,
    })
    toast.success(t('projectContext.toast.downloaded', { name: basenameOfPath(result.savedPath) }), {
      action: {
        label: t('projectContext.toast.reveal'),
        onClick: () => void window.electronAPI.showInFolder(result.savedPath),
      },
    })
  } catch (error) {
    // POO-383 review F2: pc_download_failed keeps its dedicated Downloads copy
    // (the code override); other classified keys render with the asset name.
    toast.error(t(projectContextErrorKey(error), fileCopyInterpolation(asset.name)))
  }
}

export function AssetVersionsPopover({ scope, asset, onClose }: AssetVersionsPopoverProps) {
  const { t } = useTranslation()
  const [loading, setLoading] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [versions, setVersions] = React.useState<PcAssetVersionHistoryItem[]>([])
  const [currentVersion, setCurrentVersion] = React.useState(0)
  const [downloadingVersion, setDownloadingVersion] = React.useState<number | null>(null)

  // POO-449 U2: the overlay (ViewportPortal body float) registers for the
  // whole mount window (asset non-null) — the surface owner closes through
  // this component's own onClose.
  useRegisterBodyLayer(asset !== null, onClose, 'AssetVersionsPopover')

  // One fetch per open (the overlay is cheap to re-open; no polling needed —
  // a new version arrives via the library refresh the row already re-syncs).
  React.useEffect(() => {
    if (!asset) return
    let cancelled = false
    setLoading(true)
    setErrorKey(null)
    setVersions([])
    window.electronAPI.pcListAssetVersions({
      workspaceId: scope.workspaceId,
      productSpaceId: scope.productSpaceId,
      projectId: scope.projectId,
      assetId: asset.id,
    }).then((response) => {
      if (cancelled) return
      setCurrentVersion(response.currentVersion)
      setVersions(response.versions)
    }).catch((error: unknown) => {
      if (cancelled) return
      setErrorKey(projectContextErrorKey(error))
    }).finally(() => {
      if (!cancelled) setLoading(false)
    })
    return () => { cancelled = true }
  }, [asset, scope.workspaceId, scope.productSpaceId, scope.projectId])

  // Esc closes; the outside-pointer click is caught by the transparent
  // backdrop (same contract as the other floating layers).
  React.useEffect(() => {
    if (!asset) return
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation()
        onClose()
      }
    }
    window.addEventListener('keydown', handleKeyDown, true)
    return () => window.removeEventListener('keydown', handleKeyDown, true)
  }, [asset, onClose])

  if (!asset) return null

  const handleDownload = (version: number) => {
    if (downloadingVersion !== null) return
    setDownloadingVersion(version)
    void downloadVersion(scope, asset, version, t).finally(() => setDownloadingVersion(null))
  }

  return (
    <ViewportPortal>
      <div className="fixed inset-0 z-dropdown" role="dialog" aria-modal="true" data-testid="pc-versions-overlay">
        <button
          type="button"
          aria-label={t('common.cancel')}
          tabIndex={-1}
          onClick={onClose}
          className="absolute inset-0 cursor-default border-0 bg-transparent p-0"
        />
        <div
          className="absolute left-1/2 top-1/2 flex max-h-[70vh] w-[440px] max-w-[calc(100vw-32px)] -translate-x-1/2 -translate-y-1/2 flex-col gap-2 rounded-[12px] border border-border bg-surface p-4 shadow-modal-small"
          data-testid="pc-versions-popover"
        >
          <div className="flex items-center justify-between gap-2">
            <h3 className="m-0 truncate text-[13px] font-medium text-foreground" title={asset.name}>
              {t('projectContext.versions.title')}
            </h3>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.cancel')}
              className="shrink-0 rounded-[8px] p-1 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
              data-testid="pc-versions-close"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
          {/* The only rollback path is a re-upload: say so up front instead of
              letting an old-version download read as 「restore this one」. */}
          <p className="m-0 text-[11px] text-muted-foreground" data-testid="pc-versions-hint">
            {t('projectContext.versions.replaceHint')}
          </p>

          {loading && (
            <p className="m-0 py-4 text-center text-[12px] text-muted-foreground" role="status" data-testid="pc-versions-loading">
              {t('projectContext.library.loading')}
            </p>
          )}
          {errorKey && (
            <p className="m-0 rounded-[10px] border border-destructive/25 bg-destructive/10 px-3 py-2 text-[12px] text-destructive" role="alert" data-testid="pc-versions-error">
              {/* POO-383 review F2: the overlay has the asset in hand — the
                  file-family copy renders with the real name, never the raw
                  `{{name}}` placeholder. */}
              {t(errorKey, fileCopyInterpolation(asset.name))}
            </p>
          )}

          {!loading && !errorKey && (
            <div className="flex min-h-0 flex-col overflow-y-auto" data-testid="pc-versions-list">
              {versions.map((entry) => (
                <div
                  key={entry.version}
                  className={cn(
                    'flex items-center gap-2 rounded-[8px] px-2 py-1.5 text-[12px]',
                    entry.version === currentVersion ? 'bg-foreground/[0.03]' : '',
                  )}
                  data-testid={`pc-versions-row-${entry.version}`}
                  data-current={entry.version === currentVersion ? 'true' : 'false'}
                >
                  <span className={cn('shrink-0 font-medium tabular-nums', entry.version === currentVersion ? 'text-accent' : 'text-foreground')}>
                    {t('projectContext.row.version', { version: entry.version })}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {entry.createdByName ?? entry.createdById}
                    <span aria-hidden="true"> · </span>
                    {formatAssetDate(entry.createdAt)}
                    <span aria-hidden="true"> · </span>
                    {formatAssetBytes(t, entry.sizeBytes)}
                  </span>
                  <button
                    type="button"
                    disabled={downloadingVersion !== null}
                    onClick={() => handleDownload(entry.version)}
                    className="shrink-0 rounded-[8px] border border-border px-2 py-0.5 text-[11px] text-foreground transition-colors hover:bg-foreground/5 disabled:cursor-not-allowed disabled:opacity-60"
                    data-testid={`pc-versions-download-${entry.version}`}
                  >
                    {t('projectContext.actions.download')}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </ViewportPortal>
  )
}
