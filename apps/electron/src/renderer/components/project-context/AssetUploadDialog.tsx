import * as React from 'react'
import { useTranslation } from 'react-i18next'
import { useAtomValue } from 'jotai'
import * as Icons from 'lucide-react'
import {
  PC_CONTROLLED_TAG_ID,
  PC_PRESET_TAG_IDS,
  PC_TAG_MAX_CHARS,
  PC_TAG_MAX_COUNT,
  normalizeTagId,
  type PcAssetDto,
  type PcCapabilitiesCompat,
  type PcUploadFileInput,
} from '@polo-ai/shared/protocol'
import { i18n } from '@polo-ai/shared/i18n'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { committedSpaceKindAtom } from '@/atoms/tab-browser'
import { useConfirmDialog } from '@/components/ui/confirm-dialog'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import {
  clientWorkbenchDialogClassName,
  clientWorkbenchOverlayClassName,
  useClientWorkbenchStyle,
} from '@/components/ui/client-workbench'
import { cn } from '@/lib/utils'
import {
  AssetUploadPrepError,
  formatAssetBytes,
  prepareAssetUploadFile,
  type AssetUploadPrepPhase,
  type PreparedAssetUpload,
} from './asset-upload-prep'
import { projectContextErrorKey, type PcScope } from './useProjectAssets'
import { useBatchUpload, type BatchUploadController, type BatchUploadTotals } from './batch-upload/useBatchUpload'
import { BatchUploadView } from './batch-upload/BatchUploadView'

/**
 * The project file upload dialog, create mode (POO-196). One local file per
 * submission: pick → measure + integrity digest → name/tags/source → the
 * single pcUploadFile RPC (the renderer never sees a transfer URL). The same
 * form drives AssetReplaceDialog in replace mode.
 *
 * POO-210 adds the BATCH mode (decision D4): the same dialog routes a
 * multi-pick, a folder pick or a zip pick into the checklist view
 * (batch-upload/), while a single non-zip pick keeps the original form —
 * one surface, no second dialog to learn. The per-entry write is the same
 * `pcUploadFile` RPC; the admin wire never sees a batch.
 */

export interface AssetUploadInput {
  filePath: string
  name: string
  tags: string[]
  source?: { kind: 'file'; note?: string }
  sizeBytes: number
  mime: string
  checksumSha256: string
}

export interface AssetUploadDialogProps {
  open: boolean
  /** Server-advertised per-file ceiling (`capabilities.limits.maxUploadBytes`). */
  maxUploadBytes: number
  onClose: () => void
  /**
   * The mode-specific write. Throws to surface a mapped error inline; a
   * resolved promise closes the dialog (the parent refreshes its list).
   */
  onSubmit: (input: AssetUploadInput) => Promise<void>
  /**
   * POO-210 batch mode: the project scope the staging/scan RPCs run under.
   * The batch entries disappear when it is absent (a caller that cannot
   * upload batch entries has no use for the checklist either).
   */
  scope?: PcScope
  /**
   * POO-215 U6: the admin's parsing capability block — which formats the
   * pipeline makes searchable vs. stores only, and the parse budget the
   * processing copy quotes. Absent from an older admin
   * (poo196-contract-r2): the hint degrades to the static conservative copy
   * instead of naming formats we do not actually know.
   */
  parsing?: PcCapabilitiesCompat['parsing']
  /**
   * The batch's per-entry write — deliberately SEPARATE from `onSubmit`:
   * the single-file write closes the dialog on success, a batch entry must
   * not (the checklist keeps running).
   */
  onBatchEntry?: (input: AssetUploadInput) => Promise<void>
  /** Fired once when the whole checked batch settled (parent refreshes). */
  onBatchSettled?: (totals: BatchUploadTotals) => void
}

/** Upload-write failures map through the shared pc_* table; prep failures get their own copy. */
export function projectContextUploadErrorKey(error: unknown): string {
  if (error instanceof AssetUploadPrepError) {
    return error.failure === 'too_large'
      ? 'projectContext.errors.uploadTooLarge'
      : 'projectContext.upload.readFailed'
  }
  return projectContextErrorKey(error)
}

/** The tag chip caption: preset ids render their i18n name, customs their label. */
export function uploadTagCaption(tag: string, t: (key: string) => string): string {
  return (PC_PRESET_TAG_IDS as readonly string[]).includes(tag)
    ? t(`projectContext.tags.${tag}`)
    : tag
}

/** Locale-neutral m:ss rendering for the staged upload feedback. */
export function formatElapsedSeconds(seconds: number): string {
  const minutes = Math.floor(seconds / 60)
  const secs = seconds % 60
  return `${minutes}:${String(secs).padStart(2, '0')}`
}

/**
 * Seconds since `active` turned true (reset on every re-activation). The
 * upload RPC has NO progress events (a single request/response call), so a
 * ticking clock plus the stage label is the honest feedback a beginner needs
 * to tell 「慢」 from 「卡死」 — shared by the single form and the batch view.
 */
export function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = React.useState(0)
  React.useEffect(() => {
    if (!active) return
    const startedAt = Date.now()
    setSeconds(0)
    const timer = window.setInterval(() => {
      setSeconds(Math.floor((Date.now() - startedAt) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [active])
  return seconds
}

/**
 * The shared pick → digest → fields form. Both create and replace dialogs
 * render this; only the submit write and copy differ.
 *
 * Close discipline (consensus X7+X8): the form reports its submitting/draft
 * state upward (`onProgress`) and offers an explicit Cancel; the owning dialog
 * turns those into the guarded close (no close during the write, an explicit
 * confirm before dropping a valid draft). The prep read/hash runs under an
 * AbortController so a cancel/re-pick stops the wasted work.
 */
export function AssetUploadForm({
  maxUploadBytes,
  initialName,
  initialTags,
  submitLabel,
  busyLabel,
  pickLabel,
  repickLabel,
  onSubmit,
  testIdPrefix = 'pc-upload',
  onCancel,
  onProgress,
  hidePickZone = false,
  presetPath,
}: {
  maxUploadBytes: number
  initialName?: string
  initialTags?: string[]
  submitLabel: string
  busyLabel: string
  pickLabel: string
  repickLabel: string
  onSubmit: (input: AssetUploadInput) => Promise<void>
  testIdPrefix?: string
  /** Rendered as the secondary footer action; routes to the guarded close. */
  onCancel?: () => void
  /** Reports the state the owning dialog needs to guard closing. */
  onProgress?: (state: { submitting: boolean; hasDraft: boolean }) => void
  /**
   * POO-210: when set, the dialog owns the pick zone (its smart entry
   * routes multi-pick / folder / zip), so the form hides its own.
   */
  hidePickZone?: boolean
  /**
   * POO-210: a path the dialog's smart entry decided belongs to THIS form
   * (a single plain-file pick). Ingested like a native pick on change.
   */
  presetPath?: string | null
}) {
  const { t } = useTranslation()
  const [picked, setPicked] = React.useState<PreparedAssetUpload | null>(null)
  const [preparing, setPreparing] = React.useState(false)
  /** Which prep stage is running (read → digest) for the staged feedback. */
  const [prepPhase, setPrepPhase] = React.useState<AssetUploadPrepPhase>('reading')
  const [submitting, setSubmitting] = React.useState(false)
  const [errorKey, setErrorKey] = React.useState<string | null>(null)
  const [name, setName] = React.useState(initialName ?? '')
  const [tags, setTags] = React.useState<string[]>(initialTags ?? [])
  const [customTag, setCustomTag] = React.useState('')
  const [tagErrorKey, setTagErrorKey] = React.useState<string | null>(null)
  const [sourceNote, setSourceNote] = React.useState('')
  // The integrity digest is noise for a beginner: folded to a preview until
  // asked for (consensus: 防错优于报错 applies to visual noise too).
  const [digestRevealed, setDigestRevealed] = React.useState(false)
  const [digestCopied, setDigestCopied] = React.useState(false)
  const digestCopiedTimerRef = React.useRef<number | null>(null)

  // E-1: the state flag alone cannot stop a double click (React batches it),
  // so the write is also guarded by a ref that flips SYNCHRONOUSLY.
  const submittingRef = React.useRef(false)
  const prepAbortRef = React.useRef<AbortController | null>(null)

  React.useEffect(() => () => {
    // A gone dialog must not keep hashing a file nobody will upload.
    prepAbortRef.current?.abort()
    if (digestCopiedTimerRef.current !== null) window.clearTimeout(digestCopiedTimerRef.current)
  }, [])

  const ingestPath = React.useCallback(async (filePath: string) => {
    prepAbortRef.current?.abort()
    const controller = new AbortController()
    prepAbortRef.current = controller
    setPreparing(true)
    setPrepPhase('reading')
    setErrorKey(null)
    setDigestRevealed(false)
    setDigestCopied(false)
    try {
      const prepared = await prepareAssetUploadFile(filePath, maxUploadBytes, {
        signal: controller.signal,
        onPhase: setPrepPhase,
      })
      if (controller.signal.aborted) return
      setPicked(prepared)
      setName(initialName ?? prepared.name)
    } catch (error) {
      if (controller.signal.aborted) return
      setPicked(null)
      setErrorKey(projectContextUploadErrorKey(error))
    } finally {
      if (!controller.signal.aborted) setPreparing(false)
      if (prepAbortRef.current === controller) prepAbortRef.current = null
    }
  }, [maxUploadBytes, initialName])

  // POO-210: the dialog's smart entry can hand THIS form a single pick —
  // ingest it exactly like a native pick whenever it changes.
  React.useEffect(() => {
    if (presetPath) void ingestPath(presetPath)
  }, [presetPath, ingestPath])

  const handlePickButton = React.useCallback(async () => {
    setErrorKey(null)
    // The shared electron file dialog answers absolute local paths.
    const paths = await window.electronAPI.openFileDialog()
    const filePath = paths?.[0]
    if (!filePath) return
    await ingestPath(filePath)
  }, [ingestPath])

  const addCustomTag = React.useCallback(() => {
    const label = customTag.trim()
    if (!label) {
      setTagErrorKey(null)
      return
    }
    const id = normalizeTagId(label)
    // A rejected tag keeps its input with the reason inline (consensus X22);
    // only a valid entry clears the field and lands as a chip.
    if (!id) {
      setTagErrorKey('projectContext.upload.tagInvalid')
      return
    }
    if (id.length > PC_TAG_MAX_CHARS) {
      setTagErrorKey('projectContext.upload.tagTooLong')
      return
    }
    // The controlled tag is version-state, not a member tag — refuse it here
    // exactly like the contract's parseTagList does server-side.
    if (id === PC_CONTROLLED_TAG_ID) {
      setTagErrorKey('projectContext.upload.tagReserved')
      return
    }
    if (tags.some((existing) => normalizeTagId(existing) === id)) {
      setTagErrorKey('projectContext.upload.tagDuplicate')
      return
    }
    if (tags.length >= PC_TAG_MAX_COUNT) {
      setTagErrorKey('projectContext.upload.tagLimit')
      return
    }
    setTags((prev) => (prev.some((existing) => normalizeTagId(existing) === id) ? prev : [...prev, label]))
    setCustomTag('')
    setTagErrorKey(null)
  }, [customTag, tags])

  const togglePreset = React.useCallback((id: string) => {
    setTags((prev) => {
      if (prev.includes(id)) return prev.filter((existing) => existing !== id)
      if (prev.length >= PC_TAG_MAX_COUNT) return prev
      return [...prev, id]
    })
    setTagErrorKey(null)
  }, [])

  const copyDigest = React.useCallback(async () => {
    if (!picked) return
    try {
      await navigator.clipboard.writeText(picked.digestSha256)
      setDigestCopied(true)
      if (digestCopiedTimerRef.current !== null) window.clearTimeout(digestCopiedTimerRef.current)
      digestCopiedTimerRef.current = window.setTimeout(() => {
        setDigestCopied(false)
        digestCopiedTimerRef.current = null
      }, 2000)
    } catch {
      // Clipboard unavailable: the reveal toggle keeps the value selectable.
    }
  }, [picked])

  const canSubmit = !!picked && name.trim().length > 0 && !preparing && !submitting
  const busyElapsed = useElapsedSeconds(preparing || submitting)

  const handleSubmit = React.useCallback(async () => {
    if (submittingRef.current) return
    if (!picked || !canSubmit) return
    submittingRef.current = true
    setSubmitting(true)
    setErrorKey(null)
    try {
      await onSubmit({
        filePath: picked.filePath,
        name: name.trim(),
        tags,
        source: sourceNote.trim()
          ? { kind: 'file', note: sourceNote.trim() }
          : undefined,
        sizeBytes: picked.sizeBytes,
        mime: picked.mime,
        checksumSha256: picked.digestSha256,
      })
    } catch (error) {
      setErrorKey(projectContextUploadErrorKey(error))
    } finally {
      submittingRef.current = false
      setSubmitting(false)
    }
  }, [picked, canSubmit, onSubmit, name, tags, sourceNote])

  // Anything the user CHANGED counts as a draft the guarded close must ask
  // about before dropping (consensus X7). Prefilled replace-mode values are
  // not user input — Esc there closes without an ask.
  const initialNameValue = initialName ?? ''
  const hasDraft = picked !== null
    || name.trim() !== initialNameValue.trim()
    || tags.length !== (initialTags?.length ?? 0)
    || tags.some((tag, index) => tag !== initialTags?.[index])
    || sourceNote.trim().length > 0
  React.useEffect(() => {
    onProgress?.({ submitting, hasDraft })
  }, [submitting, hasDraft, onProgress])

  return (
    <div className="flex min-w-0 flex-col gap-3" data-testid={`${testIdPrefix}-form`}>
      <button
        type="button"
        onClick={() => void handlePickButton()}
        disabled={preparing || submitting}
        className={cn(
          'flex flex-col items-center justify-center gap-1 rounded-[12px] border border-dashed border-border px-4 py-6 text-center transition-colors hover:bg-foreground/[0.03]',
          'disabled:cursor-not-allowed disabled:opacity-60',
          hidePickZone && 'hidden',
        )}
        data-testid={`${testIdPrefix}-pick`}
      >
        <Icons.FileUp className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
        <span className="text-[13px] text-foreground">
          {picked ? repickLabel : pickLabel}
        </span>
        <span className="text-[11px] text-muted-foreground">
          {formatAssetBytes(t, maxUploadBytes)}
        </span>
      </button>

      {picked && (
        <dl
          className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 rounded-[10px] border border-border bg-foreground/[0.02] px-3 py-2 text-[12px]"
          data-testid={`${testIdPrefix}-file-summary`}
        >
          <dt className="text-muted-foreground">{t('projectContext.upload.size')}</dt>
          <dd className="text-foreground-80" data-testid={`${testIdPrefix}-size`}>
            {formatAssetBytes(t, picked.sizeBytes)}
          </dd>
          <dt className="text-muted-foreground">{t('projectContext.upload.digest')}</dt>
          <dd className="flex min-w-0 items-start gap-1 font-mono text-foreground-80" data-testid={`${testIdPrefix}-digest`}>
            <span className={cn('min-w-0 flex-1', digestRevealed ? 'break-all' : 'truncate')}>
              {digestRevealed ? picked.digestSha256 : `${picked.digestSha256.slice(0, 12)}…`}
            </span>
            <button
              type="button"
              className="mt-px shrink-0 rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
              aria-label={t(digestRevealed ? 'projectContext.upload.digestHide' : 'projectContext.upload.digestShow')}
              title={t(digestRevealed ? 'projectContext.upload.digestHide' : 'projectContext.upload.digestShow')}
              onClick={() => setDigestRevealed((value) => !value)}
              data-testid={`${testIdPrefix}-digest-toggle`}
            >
              {digestRevealed
                ? <Icons.EyeOff className="h-3.5 w-3.5" aria-hidden="true" />
                : <Icons.Eye className="h-3.5 w-3.5" aria-hidden="true" />}
            </button>
            <button
              type="button"
              className="mt-px shrink-0 rounded-sm p-0.5 text-muted-foreground transition-colors hover:bg-foreground/5 hover:text-foreground"
              aria-label={t('projectContext.upload.digestCopy')}
              title={t('projectContext.upload.digestCopy')}
              onClick={() => void copyDigest()}
              data-testid={`${testIdPrefix}-digest-copy`}
            >
              {digestCopied
                ? <Icons.Check className="h-3.5 w-3.5 text-emerald-600" aria-hidden="true" />
                : <Icons.Copy className="h-3.5 w-3.5" aria-hidden="true" />}
            </button>
          </dd>
        </dl>
      )}
      {preparing && (
        <div
          className="flex items-center gap-2 text-[12px] text-muted-foreground"
          role="status"
          data-testid={`${testIdPrefix}-preparing`}
        >
          <Icons.Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
          <span>
            {t(prepPhase === 'verifying' ? 'projectContext.upload.verifying' : 'projectContext.upload.preparing')}
          </span>
          {busyElapsed > 0 && (
            <span className="shrink-0 tabular-nums">
              {t('projectContext.upload.elapsed', { time: formatElapsedSeconds(busyElapsed) })}
            </span>
          )}
        </div>
      )}

      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-foreground-80">{t('projectContext.upload.name')}</span>
        <Input
          value={name}
          onChange={(event) => setName(event.target.value)}
          placeholder={t('projectContext.upload.namePlaceholder')}
          maxLength={512}
          data-testid={`${testIdPrefix}-name`}
        />
      </label>

      <div className="flex flex-col gap-1.5">
        <span className="text-[12px] font-medium text-foreground-80">{t('projectContext.upload.tags')}</span>
        <div className="flex flex-wrap gap-1.5" data-testid={`${testIdPrefix}-preset-tags`}>
          {PC_PRESET_TAG_IDS.map((id) => {
            const active = tags.includes(id)
            return (
              <button
                key={id}
                type="button"
                aria-pressed={active}
                onClick={() => togglePreset(id)}
                disabled={tags.length >= PC_TAG_MAX_COUNT && !active}
                data-testid={`${testIdPrefix}-preset-tag-${id}`}
                className={cn(
                  'rounded-full border px-2.5 py-0.5 text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-50',
                  active
                    ? 'border-accent bg-[color-mix(in_srgb,var(--accent)_14%,transparent)] text-accent'
                    : 'border-border text-foreground-70 hover:bg-foreground/5',
                )}
              >
                {t(`projectContext.tags.${id}`)}
              </button>
            )
          })}
        </div>
        <Input
          value={customTag}
          onChange={(event) => setCustomTag(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault()
              addCustomTag()
            }
          }}
          onBlur={addCustomTag}
          placeholder={t('projectContext.upload.tagPlaceholder')}
          maxLength={PC_TAG_MAX_CHARS}
          aria-invalid={tagErrorKey ? true : undefined}
          aria-describedby={tagErrorKey ? `${testIdPrefix}-tag-error` : undefined}
          data-testid={`${testIdPrefix}-tag-input`}
        />
        {tagErrorKey && (
          <p
            className="text-[12px] text-destructive"
            role="alert"
            id={`${testIdPrefix}-tag-error`}
            data-testid={`${testIdPrefix}-tag-error`}
          >
            {t(tagErrorKey, { count: PC_TAG_MAX_COUNT })}
          </p>
        )}
        {tags.length > 0 && (
          <div className="flex flex-wrap gap-1" data-testid={`${testIdPrefix}-selected-tags`}>
            {tags.map((tag) => (
              <button
                key={tag}
                type="button"
                onClick={() => setTags((prev) => prev.filter((existing) => existing !== tag))}
                className="inline-flex items-center gap-0.5 rounded-full border border-border px-2 py-0.5 text-[11px] text-foreground-70 hover:bg-foreground/5"
                aria-label={t('projectContext.upload.removeTag', { tag })}
              >
                {uploadTagCaption(tag, t)}
                <Icons.X className="h-3 w-3" aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
      </div>

      <label className="flex flex-col gap-1">
        <span className="text-[12px] font-medium text-foreground-80">{t('projectContext.upload.source')}</span>
        <Input
          value={sourceNote}
          onChange={(event) => setSourceNote(event.target.value)}
          placeholder={t('projectContext.upload.sourcePlaceholder')}
          maxLength={512}
          data-testid={`${testIdPrefix}-source`}
        />
      </label>

      {errorKey && (
        <p className="text-[12px] text-destructive" role="alert" data-testid={`${testIdPrefix}-error`}>
          {t(errorKey)}
        </p>
      )}
      {submitting && (
        <div
          className="flex flex-col gap-0.5 text-[12px] text-muted-foreground"
          role="status"
          data-testid={`${testIdPrefix}-submitting-note`}
        >
          <span className="flex items-center gap-2">
            <Icons.Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" aria-hidden="true" />
            <span>{t('projectContext.upload.submitting')}</span>
            {busyElapsed > 0 && (
              <span className="shrink-0 tabular-nums">
                {t('projectContext.upload.elapsed', { time: formatElapsedSeconds(busyElapsed) })}
              </span>
            )}
          </span>
          <span>{t('projectContext.upload.submittingNote')}</span>
        </div>
      )}

      <div className="flex justify-end gap-2">
        {onCancel && (
          <Button
            type="button"
            variant="outline"
            disabled={submitting}
            onClick={onCancel}
            data-testid={`${testIdPrefix}-cancel`}
          >
            {t('common.cancel')}
          </Button>
        )}
        <Button
          type="button"
          disabled={!canSubmit}
          onClick={() => void handleSubmit()}
          data-testid={`${testIdPrefix}-submit`}
        >
          {submitting ? busyLabel : submitLabel}
        </Button>
      </div>
    </div>
  )
}

/**
 * The one close path for BOTH dialogs (consensus X7+X8): a write in flight
 * never closes (Esc/outside/✕ are all refused and the wait is stated), a valid
 * unsubmitted draft needs an explicit discard confirm, everything else closes
 * immediately. Success closes via the parent's `onSubmit` resolving.
 */
export function useUploadDialogCloseGuard(onClose: () => void) {
  const { t } = useTranslation()
  const { requestConfirm, confirmElement } = useConfirmDialog()
  // The ref answers SYNCHRONOUSLY (an Esc keystroke must not race a just-fired
  // submit); the state mirror is what the render and Radix handlers read.
  const formStateRef = React.useRef({ submitting: false, hasDraft: false })
  const [formState, setFormState] = React.useState({ submitting: false, hasDraft: false })

  const handleProgress = React.useCallback((state: { submitting: boolean; hasDraft: boolean }) => {
    formStateRef.current = state
    setFormState(state)
  }, [])

  const attemptClose = React.useCallback(() => {
    // The bytes are being written; closing now would orphan the user's view of
    // the write (it would still finish server-side). Refuse and explain.
    if (formStateRef.current.submitting) return
    if (formStateRef.current.hasDraft) {
      void requestConfirm({
        testId: 'pc-upload-discard-confirm',
        title: t('projectContext.upload.discardTitle'),
        description: t('projectContext.upload.discardDescription'),
        confirmLabel: t('projectContext.upload.discardConfirm'),
        cancelLabel: t('common.cancel'),
        onConfirm: () => {
          formStateRef.current = { submitting: false, hasDraft: false }
          setFormState({ submitting: false, hasDraft: false })
          onClose()
        },
      })
      return
    }
    onClose()
  }, [onClose, requestConfirm, t])

  return { attemptClose, handleProgress, confirmElement, formState }
}

/** A picked path routes to the batch unpack flow when it names an archive. */
function looksLikeZipPath(path: string): boolean {
  return path.toLowerCase().endsWith('.zip')
}

/**
 * POO-215 U6: the locale-aware join for the capability token lists ("pdf,
 * docx and txt" / "pdf、docx、txt"). `unit` type keeps extension lists
 * natural — the tokens are bare extensions, never sentences.
 */
export function formatParsingTokens(tokens: readonly string[]): string {
  return new Intl.ListFormat(i18n.resolvedLanguage, { type: 'unit' }).format(tokens)
}

/**
 * The two-tier format explanation (POO-215 U6): what the pipeline parses into
 * full-text search, what it only stores, and how long parsing usually takes —
 * straight from `capabilities.parsing`. When the block is absent (an older
 * admin), the hint degrades to one conservative sentence that names no
 * format at all: promising "pdf is searchable" we cannot verify is worse than
 * saying nothing specific.
 */
export function AssetParsingHint({ parsing }: { parsing?: PcCapabilitiesCompat['parsing'] }) {
  const { t } = useTranslation()
  if (!parsing) {
    return (
      <p className="text-[11px] text-muted-foreground" data-testid="pc-upload-parsing-hint">
        {t('projectContext.upload.parsing.fallback')}
      </p>
    )
  }
  return (
    <div
      className="flex flex-col gap-0.5 rounded-[10px] border border-border bg-foreground/[0.02] px-3 py-2 text-[11px] text-muted-foreground"
      data-testid="pc-upload-parsing-hint"
    >
      {parsing.searchable.length > 0 && (
        <span data-testid="pc-upload-parsing-searchable">
          {t('projectContext.upload.parsing.searchable', { formats: formatParsingTokens(parsing.searchable) })}
        </span>
      )}
      {parsing.storeOnly.length > 0 && (
        <span data-testid="pc-upload-parsing-store-only">
          {t('projectContext.upload.parsing.storeOnly', { formats: formatParsingTokens(parsing.storeOnly) })}
        </span>
      )}
      <span data-testid="pc-upload-parsing-budget">
        {t('projectContext.upload.parsing.budget', { seconds: parsing.expectedParsingSeconds })}
      </span>
    </div>
  )
}

export function AssetUploadDialog({
  open,
  maxUploadBytes,
  onClose,
  onSubmit,
  scope,
  parsing,
  onBatchEntry,
  onBatchSettled,
}: AssetUploadDialogProps) {
  const { t } = useTranslation()
  const workbenchStyle = useClientWorkbenchStyle()
  // POO-269 (UI-3): the personal-space upload drops the「供整个团队使用」
  // clause — a personal project has no team. The BATCH description already
  // carries no team phrasing and stays shared. Absent/null kind keeps the
  // enterprise copy.
  const committedSpaceKind = useAtomValue(committedSpaceKindAtom)
  const isPersonalSpace = committedSpaceKind === 'personal'
  const [batchMode, setBatchMode] = React.useState(false)
  const [batchErrorKey, setBatchErrorKey] = React.useState<string | null>(null)
  /** A single plain-file pick from the smart zone, handed to the form. */
  const [singlePickPath, setSinglePickPath] = React.useState<string | null>(null)
  const batchAvailable = !!scope && !!onBatchEntry

  // The controller mounts with the dialog (hooks are unconditional) and
  // idles until a batch source lands. `stopForClose` is a no-op while
  // nothing is staged or queued, so the single-file close path pays nothing.
  const batch = useBatchUpload({
    scope: scope ?? null,
    maxUploadBytes,
    onSubmit: onBatchEntry ?? (async () => {}),
    onSettled: onBatchSettled,
  })
  const batchActive = batchAvailable && batchMode

  // The dialog component stays mounted across open/close; the checklist
  // state must not survive a close (staging was already dropped on the way
  // out), or the next open would resurrect a stale list.
  React.useEffect(() => {
    if (open) return
    setBatchMode(false)
    setBatchErrorKey(null)
    setSinglePickPath(null)
  }, [open])

  // Every dialog close funnels through here so a zip batch's staging
  // directory dies with the dialog on ALL paths (done button, guarded
  // discard, unmount backstop inside the hook).
  const closeWithCleanup = React.useCallback(async () => {
    await batch.stopForClose()
    onClose()
  }, [batch, onClose])

  const { attemptClose, handleProgress, confirmElement, formState } = useUploadDialogCloseGuard(closeWithCleanup)

  // The batch checklist reports its own guarded-close state: an upload in
  // flight refuses to close; a staged/checked batch is a draft to discard.
  React.useEffect(() => {
    if (!batchActive) return
    handleProgress({ submitting: batch.uploading, hasDraft: true })
  }, [batchActive, batch.uploading, handleProgress])

  const exitBatch = React.useCallback(() => {
    setBatchErrorKey(null)
    setBatchMode(false)
  }, [])

  /* ---- Drag & drop entry (same routing as the three pick buttons) ---- */

  const [dragActive, setDragActive] = React.useState(false)
  const dragDepthRef = React.useRef(0)
  // A drop must never re-route a write that is already talking to the wire.
  const dropBlocked = formState.submitting || batch.uploading || batch.scanning

  React.useEffect(() => {
    if (open) return
    setDragActive(false)
    dragDepthRef.current = 0
  }, [open])

  /** Routes one drop through the SAME decision tree as pickSmart/pickFolder/
   * pickZip: one folder → folder scan, one zip → unpack staging, one plain
   * file → the single form, several files → the batch checklist. Folder
   * detection uses dataTransfer.items (webkitGetAsEntry) exactly like the
   * chat composer's drop — and must run SYNCHRONOUSLY in the drop handler,
   * before any await invalidates the items. */
  const ingestDrop = React.useCallback(async (dataTransfer: DataTransfer) => {
    setBatchErrorKey(null)
    const dirPaths: string[] = []
    const filePaths: string[] = []
    for (const item of Array.from(dataTransfer.items)) {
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
    if (dirPaths.length > 0) {
      if (!batchAvailable || dirPaths.length > 1 || filePaths.length > 0) {
        // Refuse loudly instead of scanning an arbitrary subset.
        setBatchErrorKey('projectContext.upload.dropOneFolder')
        return
      }
      try {
        setBatchMode(true)
        await batch.beginFolderBatch(dirPaths[0]!)
      } catch (error) {
        setBatchMode(false)
        setBatchErrorKey(projectContextUploadErrorKey(error))
      }
      return
    }
    if (filePaths.length === 0) return
    if (!batchAvailable) {
      // The single-file form (no batch capability): one file ingests, more is
      // a clear refusal — never a silent partial pick.
      if (filePaths.length > 1) {
        setBatchErrorKey('projectContext.upload.dropSingleOnly')
        return
      }
      setSinglePickPath(filePaths[0]!)
      return
    }
    if (filePaths.length === 1 && looksLikeZipPath(filePaths[0]!)) {
      try {
        setBatchMode(true)
        await batch.beginZipBatch(filePaths[0]!)
      } catch (error) {
        setBatchMode(false)
        setBatchErrorKey(projectContextUploadErrorKey(error))
      }
      return
    }
    if (filePaths.length === 1) {
      setSinglePickPath(filePaths[0]!)
      return
    }
    batch.beginFilesBatch(filePaths)
    setBatchMode(true)
  }, [batch, batchAvailable])

  const handleDragEnter = React.useCallback((event: React.DragEvent) => {
    event.preventDefault()
    if (!event.dataTransfer.types.includes('Files')) return
    dragDepthRef.current += 1
    if (!dropBlocked) setDragActive(true)
  }, [dropBlocked])

  const handleDragOver = React.useCallback((event: React.DragEvent) => {
    event.preventDefault()
  }, [])

  const handleDragLeave = React.useCallback((event: React.DragEvent) => {
    event.preventDefault()
    dragDepthRef.current -= 1
    if (dragDepthRef.current <= 0) {
      dragDepthRef.current = 0
      setDragActive(false)
    }
  }, [])

  const handleDrop = React.useCallback((event: React.DragEvent) => {
    event.preventDefault()
    dragDepthRef.current = 0
    setDragActive(false)
    if (dropBlocked) return
    void ingestDrop(event.dataTransfer)
  }, [dropBlocked, ingestDrop])

  /* ---- The three batch entries (D4) ---- */

  const pickSmart = React.useCallback(async () => {
    setBatchErrorKey(null)
    const paths = await window.electronAPI.openFileDialog()
    if (!paths || paths.length === 0) return
    // One plain file keeps the original form; one zip unpacks; several
    // files (zips included — they upload as plain files there) batch up.
    if (paths.length === 1 && looksLikeZipPath(paths[0])) {
      try {
        setBatchMode(true)
        await batch.beginZipBatch(paths[0])
      } catch (error) {
        setBatchMode(false)
        setBatchErrorKey(projectContextUploadErrorKey(error))
      }
      return
    }
    if (paths.length === 1) {
      setSinglePickPath(paths[0])
      return
    }
    batch.beginFilesBatch(paths)
    setBatchMode(true)
  }, [batch])

  const pickFolder = React.useCallback(async () => {
    if (!batchAvailable) return
    setBatchErrorKey(null)
    const folderPath = await window.electronAPI.openFolderDialog()
    if (!folderPath) return
    try {
      setBatchMode(true)
      await batch.beginFolderBatch(folderPath)
    } catch (error) {
      setBatchMode(false)
      setBatchErrorKey(projectContextUploadErrorKey(error))
    }
  }, [batchAvailable, batch])

  const pickZip = React.useCallback(async () => {
    if (!batchAvailable) return
    setBatchErrorKey(null)
    const paths = await window.electronAPI.openFileDialog()
    const zipPath = paths?.find((path) => looksLikeZipPath(path))
    if (!zipPath) {
      // No archive in the pick: say so instead of silently doing nothing.
      setBatchErrorKey(paths?.length ? 'projectContext.upload.batch.notZip' : null)
      return
    }
    try {
      setBatchMode(true)
      await batch.beginZipBatch(zipPath)
    } catch (error) {
      setBatchMode(false)
      setBatchErrorKey(projectContextUploadErrorKey(error))
    }
  }, [batchAvailable, batch])

  const handleBatchDone = React.useCallback(() => {
    void closeWithCleanup()
  }, [closeWithCleanup])

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => { if (!next) attemptClose() }}>
        <DialogContent
          style={workbenchStyle}
          overlayStyle={workbenchStyle}
          overlayClassName={clientWorkbenchOverlayClassName}
          className={`${clientWorkbenchDialogClassName} max-w-[520px] sm:max-w-[520px]`}
          // The write owns the window until it settles (consensus X7).
          onEscapeKeyDown={(event) => { if (formState.submitting) event.preventDefault() }}
          onInteractOutside={(event) => { if (formState.submitting) event.preventDefault() }}
          showCloseButton={!formState.submitting}
          onDragEnter={handleDragEnter}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          data-testid="pc-upload-dialog"
        >
          {dragActive && (
            <div
              className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[inherit] border-2 border-dashed border-accent bg-background/80"
              data-testid="pc-upload-drop-overlay"
            >
              <span className="flex items-center gap-2 text-[13px] font-medium text-accent">
                <Icons.FileUp className="h-4 w-4" aria-hidden="true" />
                {t('projectContext.upload.dropHint')}
              </span>
            </div>
          )}
          <DialogHeader>
            <DialogTitle>{t(batchActive ? 'projectContext.upload.batch.title' : 'projectContext.upload.title')}</DialogTitle>
            <DialogDescription>
              {batchActive
                ? t('projectContext.upload.batch.description')
                : t(isPersonalSpace ? 'projectContext.upload.descriptionPersonal' : 'projectContext.upload.description')}
            </DialogDescription>
          </DialogHeader>
          <div className="max-h-[70vh] overflow-y-auto px-[20px] pb-[18px]">
            {batchErrorKey && (
              <p className="mb-3 text-[12px] text-destructive" role="alert" data-testid="pc-upload-batch-error">
                {t(batchErrorKey)}
              </p>
            )}
            {batchActive ? (
              <BatchUploadView
                controller={batch}
                onBack={() => { void batch.stopForClose(); exitBatch() }}
                onClose={handleBatchDone}
              />
            ) : (
              <div className="flex flex-col gap-3">
                <AssetUploadForm
                  maxUploadBytes={maxUploadBytes}
                  submitLabel={t('projectContext.upload.submit')}
                  busyLabel={t('projectContext.upload.submitting')}
                  pickLabel={t('projectContext.upload.pick')}
                  repickLabel={t('projectContext.upload.repick')}
                  onSubmit={onSubmit}
                  onCancel={attemptClose}
                  onProgress={handleProgress}
                  hidePickZone={batchAvailable}
                  presetPath={singlePickPath}
                />
                {/* POO-215 U6: the two-tier format explanation sits under the
                    form so it is readable at pick time; the static fallback
                    covers an admin without the parsing block. */}
                <AssetParsingHint parsing={parsing} />
                {batchAvailable && (
                  <div className="flex flex-col gap-2" data-testid="pc-upload-batch-entries">
                    {/* The dialog's smart pick zone (POO-210 D4): one button
                        per source shape — files (multi), folder, zip unpack. */}
                    <button
                      type="button"
                      className="flex flex-col items-center justify-center gap-1 rounded-[12px] border border-dashed border-border px-4 py-6 text-center transition-colors hover:bg-foreground/[0.03]"
                      onClick={() => void pickSmart()}
                      data-testid="pc-upload-pick-smart"
                    >
                      <Icons.FileUp className="h-5 w-5 text-muted-foreground" aria-hidden="true" />
                      <span className="text-[13px] text-foreground">{t('projectContext.upload.batch.pickFiles')}</span>
                      <span className="text-[11px] text-muted-foreground">{t('projectContext.upload.batch.pickFilesHint')}</span>
                    </button>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[10px] border border-border px-3 py-1.5 text-[12px] text-foreground-70 transition-colors hover:bg-foreground/5"
                        onClick={() => void pickFolder()}
                        data-testid="pc-upload-pick-folder"
                      >
                        <Icons.FolderOpen className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('projectContext.upload.batch.pickFolder')}
                      </button>
                      <button
                        type="button"
                        className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-[10px] border border-border px-3 py-1.5 text-[12px] text-foreground-70 transition-colors hover:bg-foreground/5"
                        onClick={() => void pickZip()}
                        data-testid="pc-upload-pick-zip"
                      >
                        <Icons.FileArchive className="h-3.5 w-3.5" aria-hidden="true" />
                        {t('projectContext.upload.batch.pickZip')}
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </DialogContent>
      </Dialog>
      {confirmElement}
    </>
  )
}

/** Shape a replace-mode RPC input (CAS against the revision the caller saw). */
export function replaceUploadInput(
  input: AssetUploadInput,
  asset: PcAssetDto,
  scope: { workspaceId: string; productSpaceId: string; projectId: string },
): PcUploadFileInput {
  return {
    workspaceId: scope.workspaceId,
    productSpaceId: scope.productSpaceId,
    projectId: scope.projectId,
    mode: 'replace',
    filePath: input.filePath,
    name: input.name,
    tags: input.tags,
    source: input.source,
    sizeBytes: input.sizeBytes,
    mime: input.mime,
    checksumSha256: input.checksumSha256,
    assetId: asset.id,
    expectedRevision: asset.revision,
  }
}
