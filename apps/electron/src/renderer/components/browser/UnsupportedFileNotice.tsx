/**
 * POO-368 rule 10 (Q8+P1-8+D) — the ONE 「无法预览」 face. The three former
 * faces (ProjectFileViewer's cannot-render face, FileTabContent's viewer-tab
 * face, and the not-previewable project file's explanation page) all render
 * through this component with the unified copy (拍板 D):
 *
 *   title    「无法在这里预览此文件」   (browserArea.file.unsupportedTitle)
 *   subtitle 「用默认应用打开，或下载到本机后查看」
 *                                     (browserArea.file.unsupportedBody)
 *   primary  「用默认应用打开」 → the platform openFileExternal bridge
 *   second   「下载到本机」 → the caller's existing download action when it
 *            can name one (the project reference tab's pcFetchProjectFile
 *            fetch); faces whose bytes are ALREADY local have no download
 *            channel, so they keep the reveal action as the second exit
 *            rather than losing reachability.
 *
 * Each mount keeps its own assertion hooks via `testId` + `testIdPrefix`
 * (the legacy ids ride along unchanged — the e2e DOM probes keep working).
 */

import { useTranslation } from 'react-i18next'
import { ExternalLink, FolderDown, FolderOpen } from 'lucide-react'
import { usePlatform } from '@polo-ai/ui'
import { getFileManagerName } from '@/lib/platform'

export interface UnsupportedFileNoticeProps {
  /** The local path the primary exit opens with the default app. */
  path: string
  /** FIX3 复查 (P1-1): override for the primary exit's click. The
   * not-previewable PROJECT tab's explanation page passes one — its `path`
   * is an unbound `polo-ref://` marker that validateFilePath would reject,
   * so the caller fetches the local copy first and opens the fetched
   * ABSOLUTE path. Absent → the default `onOpenFileExternal(path)`. */
  onOpen?: () => void
  /** The 「下载到本机」 action (POO-261's fetch-to-local). Omitted → the
   * reveal action renders as the second exit instead. */
  onDownload?: () => void
  /** The container's assertion hook (each face keeps its legacy id). */
  testId: string
  /** The buttons' assertion-hook prefix (the FileOsActionButtons shape). */
  testIdPrefix: string
}

export function UnsupportedFileNotice({ path, onOpen, onDownload, testId, testIdPrefix }: UnsupportedFileNoticeProps) {
  const { t } = useTranslation()
  const platform = usePlatform()
  return (
    <div
      role="status"
      data-testid={testId}
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-foreground">{t('browserArea.file.unsupportedTitle')}</p>
      <p className="text-[12px] text-muted-foreground">{t('browserArea.file.unsupportedBody')}</p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid={`${testIdPrefix}-open-default-app`}
          onClick={() => {
            if (onOpen) {
              onOpen()
              return
            }
            platform.onOpenFileExternal?.(path)
          }}
          className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          <ExternalLink className="size-3.5" aria-hidden="true" />
          {t('browserArea.file.openWithDefaultApp')}
        </button>
        {onDownload ? (
          <button
            type="button"
            data-testid={`${testIdPrefix}-download-local`}
            onClick={onDownload}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <FolderDown className="size-3.5" aria-hidden="true" />
            {t('browserArea.file.downloadToLocal')}
          </button>
        ) : (
          <button
            type="button"
            data-testid={`${testIdPrefix}-reveal`}
            onClick={() => platform.onRevealInFinder?.(path)}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            <FolderOpen className="size-3.5" aria-hidden="true" />
            {t('browserArea.file.revealInFolder', { fileManager: getFileManagerName() })}
          </button>
        )}
      </div>
    </div>
  )
}
