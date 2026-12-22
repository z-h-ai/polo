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
import { toast } from 'sonner'
import { Loader2 } from 'lucide-react'
import { legacyOfficeKind, usePlatform } from '@polo-ai/ui'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import { FileOsActionButtons } from './FileOsActionButtons'

/**
 * Review P2-3: 「只问一次」keys on the TAB ID (fallback: the path) at MODULE
 * level — the ask must not refire when the face remounts within the same
 * tab (cancel → tab switch → back, or a ⌘1 roundtrip re-mounts the
 * project surface with the tab still there). Tab ids are unique per tab, so
 * an entry never aliases another tab's ask; the FIFO cap keeps a long
 * session bounded (the same discipline as the viewer-state store).
 */
const askedTabKeys = new Set<string>()
const ASKED_KEY_LIMIT = 200
const rememberAskedKey = (key: string): void => {
  if (askedTabKeys.has(key)) return
  askedTabKeys.add(key)
  if (askedTabKeys.size > ASKED_KEY_LIMIT) {
    const oldest = askedTabKeys.values().next().value
    if (oldest !== undefined) askedTabKeys.delete(oldest)
  }
}

/** Test seam (the `resetBodyLayersForTests` discipline): the per-tab ask
 * memory is module-level by design, so suites mounting several faces clear
 * it between cases. */
export function resetLegacyConvertAskMemoryForTests(): void {
  askedTabKeys.clear()
}

/** Review P2-2: the PROJECT file's resting states (cancel / unavailable /
 * too-large / failed) keep the rule-10 exits even before any local copy
 * exists — the caller wires the SAME open-external / fetch-to-local
 * choreography the plain unsupported face uses. */
export interface LegacyConvertProjectExits {
  onOpen?: () => void
  onDownload?: () => void
}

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
  /**
   * Review P2-2: the PROJECT variant's rule-10 exits (用默认应用打开 /
   * 下载到本机) for the resting states — shown whenever the OS exit buttons
   * have no local path to act on (`osPath: null`), wired by the caller to
   * the same pcFetchProjectFile choreography the plain unsupported face
   * uses. The exits must not require a completed fetch (a CANCELLED ask has
   * no copy yet, and rule 10 promises the exits on every resting state).
   */
  projectExits?: LegacyConvertProjectExits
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
  projectExits,
  testIdPrefix = 'browser-area-file-legacy',
}: LegacyOfficeConvertFaceProps) {
  const { t } = useTranslation()
  const platform = usePlatform()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  const [phase, setPhase] = useState<LegacyConvertPhase>('idle')
  // The ask fires ONCE PER TAB (review P2-3: the module-level Set keys on
  // the tab id — remounts of the same tab never re-ask; a NEW tab for the
  // same file gets a fresh id and asks again).
  const runIdRef = useRef(0)
  const askKey = closeTabId ?? path
  // The OS exits' target: `path` by default, an override (the fetched local
  // copy), or hidden entirely (null — nothing local to open/reveal yet; the
  // projectExits buttons take over, review P2-2).
  const osTarget = osPath === undefined ? path : osPath
  const hasProjectExits = Boolean(projectExits && (projectExits.onOpen || projectExits.onDownload))

  /** The project exits rendered when no local path exists (P2-2). */
  const projectExitButtons = hasProjectExits && !osTarget ? (
    <div className="flex items-center gap-2">
      {projectExits?.onOpen && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-open-default-app`}
          onClick={projectExits.onOpen}
          className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {t('browserArea.file.openWithDefaultApp')}
        </button>
      )}
      {projectExits?.onDownload && (
        <button
          type="button"
          data-testid={`${testIdPrefix}-download`}
          onClick={projectExits.onDownload}
          className="flex h-7 items-center gap-1.5 rounded-[6px] border px-2.5 text-[12px] hover:bg-foreground/[0.04] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
        >
          {t('browserArea.file.downloadToLocal')}
        </button>
      )}
    </div>
  ) : null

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
        // Review P3-4: a non-opened result also SURFACES — the ProjectFileViewer
        // path closes this face before the result lands, so the in-face state
        // alone would vanish unheard; the toast rides the session's Toaster.
        const ext = sourceExt ?? legacyOfficeKind(path) ?? ''
        if (result.status === 'unavailable') {
          toast.error(t('browserArea.file.legacy.unavailableTitle', { ext }), {
            description: t('browserArea.file.legacy.unavailableBody'),
          })
        } else if (result.status === 'too-large') {
          toast.error(t('browserArea.file.tooLarge'))
        } else {
          toast.error(t('browserArea.file.legacy.failedTitle'), {
            description: t('browserArea.file.legacy.failedBody'),
          })
        }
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
    if (askedTabKeys.has(askKey)) return
    rememberAskedKey(askKey)
    void requestConfirm({
      testId: 'file-legacy-convert-confirm',
      title: t('browserArea.file.legacy.askTitle'),
      description: t('browserArea.file.legacy.askBody', { target: legacyTargetName(path, sourceExt) }),
      confirmLabel: t('browserArea.file.legacy.askConfirm'),
      destructive: false,
    }).then((confirmed) => {
      if (confirmed) void runConversion()
      // A cancel (dismiss / Esc / unmount) stays HERE — the explanation face
      // below is the resting state; this tab is never auto-asked again.
    })
    // The ask is once-per-tab by contract; the closures above are stable.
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
          {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : projectExitButtons}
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
          {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : projectExitButtons}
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
        {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : projectExitButtons}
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
        {osTarget ? <FileOsActionButtons path={osTarget} testIdPrefix={testIdPrefix} /> : projectExitButtons}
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
