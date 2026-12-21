/**
 * POO-450 (U9): the transient result-surface orchestration behind the
 * anchored layer — the state machine the result card / compare panel /
 * failure card / plan-mode card / review checklist render from, plus the
 * change-highlight lifecycle and the undo actions.
 *
 * Rules implemented (dispatch scope 1/2/7/8):
 * - a settled `file_edit_result` (applied/partial) opens the result card with
 *   the change highlight; failed/blocked opens the failure card;
 *   nothing-to-do arms the light 「助手没有改文件」 notice (the registry's
 *   no-result rule 2 covers the timeout variant);
 * - the compact card fades after 6000ms, paused while hover/focus stays
 *   inside the card; a pointerdown outside the card or the start of typing
 *   dismisses immediately; card AND highlight fade together over 300ms
 *   (reduced-motion dismisses instantly);
 * - 「没问题」 = collapse the card + clear the highlight (the file stays);
 * - undo = the inverse ops through `file:edit applyEdits` (reason 'undo'),
 *   succeeded records marked in the registry; ⌘Z undoes the latest change
 *   set (the mount's keydown capture calls `undoLatestChangeSet`);
 * - a send in plan (safe) mode swaps the pending card for the plan-mode card
 *   (nothing will ever be written — the pending instruction closes at once).
 *
 * All timers run on the registry's clock seam (deterministic in tests) and
 * are cleaned up on unmount.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FileEditChangeRecord } from '@polo-ai/shared/protocol'
import * as fileEditorRegistry from './fileEditorRegistry'
import type { FileEditorRegistrySnapshot } from './fileEditorRegistry'
import { undoChangeRecords } from './ai-change-undo'
import type { UndoOutcome } from './ai-change-undo'
import { flattenActiveChangeRecords } from './ai-change-model'
import type { FileEditorQueuedEvent, FileEditResultEvent } from './session-events'
import type { FileEditorFormat, FileSelection } from './file-selection'

/** The compact card lingers this long before fading (plan 接口 F). */
export const RESULT_AUTO_FADE_MS = 6000
/** Card AND highlight fade together (plan 接口 F). */
export const RESULT_FADE_OUT_MS = 300

export type AiResultSurface =
  | { kind: 'none' }
  | { kind: 'result'; event: FileEditResultEvent }
  | { kind: 'compare'; event: FileEditResultEvent }
  | { kind: 'failed'; event: FileEditResultEvent }
  | { kind: 'plan-mode' }
  | { kind: 'review' }
  /** U13 礼让: the assistant's write waited for someone else's lease — the
   * status sits in the result position until `appliedAfterWait` lands. */
  | { kind: 'deferred'; event: FileEditResultEvent }

export interface AiChangeHighlightState {
  seq: number
  activeIndex: number
  fading: boolean
  records: FileEditChangeRecord[]
}

export interface AiResultSurfaceController {
  surface: AiResultSurface
  highlight: AiChangeHighlightState | null
  /** The latest send — the failure card's 重试 re-sends it verbatim. */
  lastInstruction: { userText: string; selection: FileSelection | null } | null
  /** ‹ › navigation / checklist row click — reveals that place. */
  setActiveIndex(index: number): void
  /** 对照 — the compare panel for the current place. */
  openComparePanel(): void
  /** The compare panel's ✕ — back to the compact card (still transient). */
  backToResultCard(): void
  /** 安静入口点开 = 清单; also resets the quiet badge. */
  openReviewPanel(): void
  /** 没问题 / Esc / outside pointerdown / typing / auto-fade — collapse + clear. */
  dismissSurface(): void
  /** Hover/focus inside the card pauses the auto-fade (re-arm on resume). */
  setResultFadePaused(paused: boolean): void
  /** Undo the given records (application order) through the U4 engine. */
  undoRecords(records: readonly FileEditChangeRecord[]): Promise<UndoOutcome>
  /** ⌘Z — undo the most recent change set's active records. */
  undoLatestChangeSet(): Promise<boolean>
  /** Failure-card 重试: same words, same target, same selection (不绕模型). */
  retryLastInstruction(): Promise<void>
  /** Whether ⌘Z may intercept for this mount (office/pdf until U10's editors). */
  cmdZEligible: boolean
  /** The send entry reports back after a send resolves (plan-mode card + retry memory). */
  noteInstructionSent(userText: string, selection: FileSelection | null): void
}

interface UseAiResultSurfaceInput {
  realPath: string
  format: FileEditorFormat
  planMode: boolean
  snapshot: FileEditorRegistrySnapshot | null
  /** The send entry (U7's sendInstruction) for the retry. */
  sendInstruction: (input: { userText: string; selection?: FileSelection | null }) => Promise<void>
}

function prefersReducedMotion(): boolean {
  return typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useAiResultSurface(input: UseAiResultSurfaceInput): AiResultSurfaceController {
  const { realPath, format, planMode, snapshot, sendInstruction } = input

  const [surface, setSurface] = useState<AiResultSurface>({ kind: 'none' })
  const [highlight, setHighlight] = useState<AiChangeHighlightState | null>(null)
  const [fadePaused, setFadePaused] = useState(false)
  const [lastInstruction, setLastInstruction] = useState<{ userText: string; selection: FileSelection | null } | null>(null)
  // The live surface kind for timer callbacks (updaters must stay pure).
  const surfaceKindRef = useRef<AiResultSurface['kind']>('none')
  surfaceKindRef.current = surface.kind

  const highlightSeqRef = useRef(0)
  const lastEventRef = useRef<FileEditorQueuedEvent | null>(null)
  // The fade handles live outside React state (registry clock seam).
  const fadeTimerRef = useRef<unknown>(null)
  const fadeOutTimerRef = useRef<unknown>(null)
  const sendRef = useRef(sendInstruction)
  sendRef.current = sendInstruction

  const clearFadeTimer = useCallback(() => {
    fileEditorRegistry.engineTimerClear(fadeTimerRef.current)
    fadeTimerRef.current = null
  }, [])

  const clearFadeOutTimer = useCallback(() => {
    fileEditorRegistry.engineTimerClear(fadeOutTimerRef.current)
    fadeOutTimerRef.current = null
  }, [])

  /** Hide everything at once (reduced-motion path and teardown). */
  const hideNow = useCallback(() => {
    clearFadeTimer()
    clearFadeOutTimer()
    setHighlight(null)
    setSurface({ kind: 'none' })
    setFadePaused(false)
  }, [clearFadeTimer, clearFadeOutTimer])

  /** 没问题 / outside click / typing: the 300ms fade, then gone. */
  const dismissSurface = useCallback(() => {
    if (surfaceKindRef.current === 'none') return
    clearFadeTimer()
    if (prefersReducedMotion()) {
      hideNow()
      return
    }
    setHighlight((currentHighlight) => (currentHighlight ? { ...currentHighlight, fading: true } : null))
    clearFadeOutTimer()
    fadeOutTimerRef.current = fileEditorRegistry.engineTimerSet(() => {
      fadeOutTimerRef.current = null
      setHighlight(null)
      setSurface({ kind: 'none' })
      setFadePaused(false)
    }, RESULT_FADE_OUT_MS)
  }, [clearFadeTimer, clearFadeOutTimer, hideNow])

  /** Arm/re-arm the compact card's 6s auto-fade (paused while hovered). */
  useEffect(() => {
    clearFadeTimer()
    if (surface.kind !== 'result' || fadePaused) return
    fadeTimerRef.current = fileEditorRegistry.engineTimerSet(() => {
      fadeTimerRef.current = null
      dismissSurface()
    }, RESULT_AUTO_FADE_MS)
    return undefined
  }, [surface, fadePaused, dismissSurface, clearFadeTimer])

  // Teardown: every timer dies with the hook (页签卸载不留计时器).
  useEffect(() => {
    return () => {
      fileEditorRegistry.engineTimerClear(fadeTimerRef.current)
      fileEditorRegistry.engineTimerClear(fadeOutTimerRef.current)
    }
  }, [])

  /** Show a highlight batch for the given records (reveal index resets). */
  const showHighlight = useCallback((records: FileEditChangeRecord[]) => {
    if (records.length === 0) {
      setHighlight(null)
      return
    }
    highlightSeqRef.current += 1
    setHighlight({ seq: highlightSeqRef.current, activeIndex: 0, fading: false, records })
  }, [])

  // ── Event intake: the newest queued file_edit_result opens its surface ──
  const queuedEvents = snapshot?.queuedEvents ?? EMPTY_EVENTS
  const newestEvent = queuedEvents.length > 0 ? queuedEvents[queuedEvents.length - 1]! : null
  useEffect(() => {
    if (!newestEvent || newestEvent === lastEventRef.current) return
    lastEventRef.current = newestEvent
    if (newestEvent.type !== 'file_edit_result') return
    const event = newestEvent
    if (event.path !== realPath) return
    // P2: 消费即清 — the surface owns the card state now; the queue must not
    // replay it on a later remount (重新打开页签不弹旧结果卡). Events that
    // arrive while no host is mounted still queue for the next mount. The
    // appliedAfterWait notice reads the event in the same commit (child
    // effects run before this parent hook), so the flash never misses.
    fileEditorRegistry.clearQueuedEvents(realPath)
    if (event.status === 'applied' || event.status === 'partial') {
      const records = event.changes ?? []
      if (records.length === 0) return
      // A fork's changes live on the fork's own tab; the asked-on file shows
      // the fork notice instead (rule 3 routed it in the registry).
      if (event.forkedPath) return
      setSurface({ kind: 'result', event })
      showHighlight(records)
      return
    }
    if (event.status === 'failed' || event.status === 'blocked') {
      setSurface({ kind: 'failed', event })
      setHighlight(null)
      return
    }
    if (event.status === 'deferred') {
      // U13 礼让呈现: 「助手正在改，等她停下我就改」 sits in the result
      // position (no auto-fade — the courtesy wait continues); the settled
      // `appliedAfterWait` result replaces it.
      setSurface({ kind: 'deferred', event })
      setHighlight(null)
      return
    }
    if (event.status === 'nothing-to-do') {
      // The assistant answered without changing anything — rule 2's light
      // notice (the pending instruction is already closed by the queue).
      fileEditorRegistry.markNoResult(realPath)
    }
  }, [newestEvent, realPath, showHighlight])

  // A change set the surface is showing may become fully undone (single-place
  // undo) — collapse the card once nothing is left to present.
  const activeRecordsForSurface = useMemo(() => {
    if (surface.kind !== 'result' && surface.kind !== 'compare') return null
    const changeSets = snapshot?.changeSets ?? []
    return (surface.event.changes ?? []).filter((record) => (
      !changeSets.some((set) => set.undoneIds.includes(record.id))
    ))
  }, [surface, snapshot])

  useEffect(() => {
    if (activeRecordsForSurface === null) return
    if (activeRecordsForSurface.length === 0 && !highlight?.fading) {
      dismissSurface()
    }
  }, [activeRecordsForSurface, highlight?.fading, dismissSurface])

  // ── Outside pointerdown / typing / Esc dismissal (plan 接口 F) ──────────
  useEffect(() => {
    if (surface.kind === 'none') return
    const isInsideCard = (target: EventTarget | null): boolean => (
      target instanceof Element
      && (target.closest('[data-file-editor-ai-card]') !== null
        || target.closest('[data-file-editor-quiet-marker]') !== null)
    )
    const onPointerDown = (event: PointerEvent) => {
      if (isInsideCard(event.target)) return
      dismissSurface()
    }
    const onKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editable = !!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      if (event.key === 'Escape' && !editable) {
        event.preventDefault()
        event.stopPropagation()
        dismissSurface()
        return
      }
      // 开始打字 — a printable key into an editable surface dismisses at once.
      if (editable && event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) {
        dismissSurface()
      }
    }
    document.addEventListener('pointerdown', onPointerDown, { capture: true })
    document.addEventListener('keydown', onKeyDown, { capture: true })
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, { capture: true })
      document.removeEventListener('keydown', onKeyDown, { capture: true })
    }
  }, [surface, dismissSurface])

  // ── Actions ──────────────────────────────────────────────────────────────
  const setActiveIndex = useCallback((index: number) => {
    setHighlight((current) => (current ? { ...current, activeIndex: index } : current))
  }, [])

  const openComparePanel = useCallback(() => {
    setSurface((current) => (current.kind === 'result' ? { kind: 'compare', event: current.event } : current))
  }, [])

  const backToResultCard = useCallback(() => {
    setSurface((current) => (current.kind === 'compare' ? { kind: 'result', event: current.event } : current))
  }, [])

  const openReviewPanel = useCallback(() => {
    clearFadeTimer()
    fileEditorRegistry.markChangeSetsSeen(realPath)
    const changeSets = fileEditorRegistry.getSnapshot(realPath)?.changeSets ?? []
    setSurface({ kind: 'review' })
    showHighlight(flattenActiveChangeRecords(changeSets))
  }, [clearFadeTimer, realPath, showHighlight])

  /** Called by useFileEditor's sendInstruction after the send resolves. */
  const noteInstructionSent = useCallback((userText: string, selection: FileSelection | null) => {
    setLastInstruction({ userText, selection })
    if (planMode) {
      // 计划模式：助手只给方案，不会写文件 — the pending card never resolves;
      // close it and show the plan-mode card in the result position.
      fileEditorRegistry.patchEngineState(realPath, { pendingInstruction: null })
      fileEditorRegistry.engineTimerClear(fileEditorRegistry.__getTimersForTests(realPath).noResult)
      setSurface({ kind: 'plan-mode' })
      setHighlight(null)
    }
  }, [planMode, realPath])

  const setResultFadePaused = useCallback((paused: boolean) => {
    setFadePaused(paused)
  }, [])

  const undoRecords = useCallback(async (records: readonly FileEditChangeRecord[]): Promise<UndoOutcome> => {
    return undoChangeRecords(realPath, records)
  }, [realPath])

  const undoLatestChangeSet = useCallback(async (): Promise<boolean> => {
    const changeSets = fileEditorRegistry.getSnapshot(realPath)?.changeSets ?? []
    for (let index = changeSets.length - 1; index >= 0; index--) {
      const set = changeSets[index]!
      const active = set.records.filter((record) => !set.undoneIds.includes(record.id))
      if (active.length === 0) continue
      const outcome = await undoChangeRecords(realPath, active)
      return outcome.status !== 'failed'
    }
    return false
  }, [realPath])

  const retryLastInstruction = useCallback(async () => {
    const instruction = lastInstruction
    if (!instruction) return
    setSurface({ kind: 'none' })
    await sendRef.current({ userText: instruction.userText, selection: instruction.selection })
  }, [lastInstruction])

  // The format gate for ⌘Z: before the U10 self-undo editors exist, only the
  // office/pdf surfaces intercept (MD/文本 keep their editor's own undo).
  const cmdZEligible = format === 'pptx' || format === 'docx' || format === 'xlsx' || format === 'pdf'

  return {
    surface,
    highlight,
    lastInstruction,
    setActiveIndex,
    openComparePanel,
    backToResultCard,
    openReviewPanel,
    dismissSurface,
    setResultFadePaused,
    undoRecords,
    undoLatestChangeSet,
    retryLastInstruction,
    cmdZEligible,
    noteInstructionSent,
  }
}

const EMPTY_EVENTS: readonly FileEditorQueuedEvent[] = []
