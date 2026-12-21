/**
 * POO-449 (U10 / UEV-12) — the legacy Office tab's face: a .doc / .xls / .ppt
 * the app refuses to preview (rule 12 — they are never marked previewable)
 * gets the 「转成新格式后打开」 choreography instead:
 *
 *   mount → ask ONCE (the shared confirm dialog): convert to the modern
 *           format and open?
 *   confirm → converting face → `file:convert-legacy-office` → on `ok`
 *             open the product as a NEW area file tab and close THIS tab.
 *             The original file is never modified (the converter only reads
 *             it; products live in the app data dir).
 *   cancel → stay on the explanation face; the ask NEVER auto-fires again
 *            (the primary button converts on explicit click only).
 *   `unavailable` / `failed` → the status copy + 重试 + the OS exits
 *            (FileOsActionButtons — the file is on disk either way).
 *
 * Project files pass `resolveSourcePath` (the pcFetchProjectFile fetch with
 * its >50 MB confirm — the caller owns the choreography): the resolver runs
 * AFTER the user confirms, and the conversion targets the fetched local
 * copy.
 */

import { useCallback, useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Loader2 } from 'lucide-react'
import { legacyOfficeKind, usePlatform } from '@polo-ai/ui'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { FileOsActionButtons } from './FileOsActionButtons'

/** The conversion states the face renders. */
type LegacyConvertPhase =
  | 'idle' // on the tab, waiting for the ask / showing the explanation face
  | 'converting'
  | 'unavailable'
  | 'failed'
  | 'too-large'

export interface LegacyOfficeConvertFaceProps {
  /** The LOCAL legacy file path to convert (ready on disk). With
   * `resolveSourcePath` this is only the face's identity (the resolver
   * supplies the actual source). */
  path: string
  /** The conversation whose area opens the product tab / closes this tab. */
  sessionId?: string
  /** This tab's id — after the product opened as a new tab, THIS tab closes. */
  closeTabId?: string
  /**
   * Project-file variant: resolves (fetches) the local source copy AFTER the
   * user confirms. Throws on failure; its >50 MB confirm rides inside. When
   * absent, `path` itself converts.
   */
  resolveSourcePath?: () => Promise<string>
  /** The .doc/.xls/.ppt kind when `path` cannot carry it (an unbound
   * project tab's `polo-ref://` marker has no extension). */
  sourceExt?: 'doc' | 'xls' | 'ppt'
  /**
   * The path the OS exits (open with default app / reveal) act on. Defaults
   * to `path`; `null` hides them (an unbound project tab has no local file
   * to reveal yet).
   */
  osPath?: string | null
  /** Override the product-open behavior (viewers map their own close). */
  onOpenProduct?: (newPath: string) => void
  /** The buttons' assertion-hook prefix. */
  testIdPrefix?: string
}

export function LegacyOfficeConvertFace({
  path,
  sessionId,
  closeTabId,
  resolveSourcePath,
  sourceExt,
  osPath,
  onOpenProduct,
  testIdPrefix = 'browser-area-file-legacy',
}: LegacyOfficeConvertFaceProps) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const [phase, setPhase] = useState<LegacyConvertPhase>('idle')
  // The ask fires ONCE per mount (U10 contract: cancel keeps the explanation
  // face and never auto-asks again — the button remains the explicit exit).
  const askedRef = useRef(false)
  const runIdRef = useRef(0)
  // The OS exits' target: `path` by default, an override (the fetched local
  // copy), or hidden entirely (null — nothing local to open/reveal yet).
  const osTarget = osPath === undefined ? path : osPath

  const openProduct = useCallback((newPath: string) => {
    if (onOpenProduct) {
      onOpenProduct(newPath)
      return
    }
    if (!sessionId) return
    void window.electronAPI?.browserArea?.openFile?.({ sessionId, path: newPath })
      ?.then((result) => {
        // Close THIS tab only when the product actually opened as a tab —
        // a fallback must never strand the user tab-less.
        if (result?.status === 'opened' && closeTabId) {
          void window.electronAPI?.browserArea?.closeTab?.({ sessionId, tabId: closeTabId }).catch(() => {})
        }
      })
      ?.catch((error: unknown) => {
        console.error('Legacy Office product open rejected:', error)
      })
  }, [onOpenProduct, sessionId, closeTabId])

  const runConversion = useCallback(async () => {
    const run = ++runIdRef.current
    setPhase('converting')
    try {
      const sourcePath = resolveSourcePath ? await resolveSourcePath() : path
      if (run !== runIdRef.current) return
      const result = await window.electronAPI?.convertLegacyOffice?.(sourcePath)
      if (run !== runIdRef.current) return
      if (!result) {
        setPhase('failed')
        return
      }
      if (result.status === 'ok') {
        openProduct(result.path)
        // The tab close (when wired) unmounts this face; until then show the
        // explanation face again rather than a stale converting spinner.
        setPhase('idle')
      } else {
        setPhase(result.status === 'unavailable' || result.status === 'too-large' ? result.status : 'failed')
      }
    } catch (error) {
      if (run !== runIdRef.current) return
      // Fetch (project variant) or IPC rejection — the original file is
      // untouched either way; the face keeps the OS exits.
      console.error('Legacy Office conversion rejected:', error)
      setPhase('failed')
    }
  }, [path, resolveSourcePath, openProduct])

  useEffect(() => {
    if (askedRef.current) return
    askedRef.current = true
    void requestConfirm({
      testId: 'file-legacy-convert-confirm',
      title: t('browserArea.file.legacy.askTitle'),
      description: t('browserArea.file.legacy.askBody', { target: legacyTargetName(path, sourceExt) }),
      confirmLabel: t('browserArea.file.legacy.askConfirm'),
      destructive: false,
    }).then((confirmed) => {
      if (confirmed) void runConversion()
      // A cancel (dismiss / Esc / unmount) stays HERE — the explanation face
      // below is the resting state; no second ask.
    })
    // The ask is once-per-mount by contract; the closures above are stable.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  if (phase === 'converting') {
    return (
      <div
        role="status"
        aria-busy="true"
        data-testid="file-legacy-converting"
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <Loader2 className="size-5 animate-spin motion-reduce:animate-none text-muted-foreground" aria-label={t('browserArea.file.legacy.converting')} />
        <p className="text-[12px] text-muted-foreground">{t('browserArea.file.legacy.converting')}</p>
      </div>
    )
  }

  if (phase === 'unavailable') {
    const ext = sourceExt ?? legacyOfficeKind(path) ?? ''
    return (
      <div
        role="status"
        data-testid={`${testIdPrefix}-unavailable`}
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] text-foreground">{t('browserArea.file.legacy.unavailableTitle', { ext })}</p>
        <p className="text-[12px] text-muted-foreground">{t('browserArea.file.legacy.unavailableBody')}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid={`${testIdPrefix}-retry`}
            onClick={() => void runConversion()}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {t('common.retry')}
          </button>
          {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : null}
        </div>
      </div>
    )
  }

  if (phase === 'failed') {
    return (
      <div
        role="status"
        data-testid={`${testIdPrefix}-failed`}
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] text-foreground">{t('browserArea.file.legacy.failedTitle')}</p>
        <p className="text-[12px] text-muted-foreground">{t('browserArea.file.legacy.failedBody')}</p>
        <div className="flex items-center gap-2">
          <button
            type="button"
            data-testid={`${testIdPrefix}-retry`}
            onClick={() => void runConversion()}
            className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          >
            {t('common.retry')}
          </button>
          {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : null}
        </div>
      </div>
    )
  }

  if (phase === 'too-large') {
    return (
      <div
        role="status"
        data-testid={`${testIdPrefix}-too-large`}
        className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
      >
        <p className="text-[13px] text-muted-foreground">{t('browserArea.file.tooLarge')}</p>
        {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : null}
      </div>
    )
  }

  // idle — the explanation face (also the resting state after a cancel).
  return (
    <div
      role="status"
      data-testid="file-legacy-convert-face"
      className="flex h-full flex-col items-center justify-center gap-3 p-6 text-center"
    >
      <p className="text-[13px] text-foreground">{t('browserArea.file.legacy.askTitle')}</p>
      <p className="text-[12px] text-muted-foreground">
        {t('browserArea.file.legacy.askBody', { target: legacyTargetName(path, sourceExt) })}
      </p>
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="file-legacy-convert-button"
          onClick={() => void runConversion()}
          className="flex h-7 items-center gap-1.5 rounded-[6px] bg-primary px-2.5 text-[12px] text-primary-foreground hover:bg-primary/90 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {t('browserArea.file.legacy.convertAction')}
        </button>
        {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : null}
      </div>
      {confirmElement}
    </div>
  )
}

/** The conversion target's display extension for the ask copy (`docx` …). */
function legacyTargetName(path: string, sourceExt?: 'doc' | 'xls' | 'ppt'): string {
  const kind = sourceExt ?? legacyOfficeKind(path)
  return kind ? `${kind}x` : ''
}
