import * as React from 'react'
import { preloadPinyinMatcher } from '@polo-ai/shared/search'

/**
 * POO-414 review round 2 — the pinyin-landing rerun both inline composer
 * triggers share (`useInlineSkillMention` / `useInlineSlashCommand`).
 *
 * While pinyin-pro is still loading, a pinyin-only filter (`$fb` / `/zlbz`)
 * screens to zero rows and the entry hook's no-hits branch closes the panel
 * with the filter reset — so the panel-side `usePinyinMatcherRefresh` retry
 * never activates for exactly the query that needs the module, and nothing
 * re-evaluates the open decision once the chunk arrives. This hook owns the
 * fix: `armLandingRerun()` (call from the zero-row branch) records the
 * closed-by-no-hits state and kicks the idempotent preload, and a landing
 * tick re-runs the input through the entry hook's `handleInputChange` so the
 * panel opens without another keystroke. A still-nonmatching query
 * re-closes honestly; a failed preload re-arms, so every zero-row keystroke
 * behind a trigger retries a failed startup prefetch.
 *
 * The rerun reads the LIVE input — preferring the editor's rendered input
 * (DOM text + caret), then the handle's `value`/`selectionStart`, then the
 * hook's last-handled snapshot: the host rewrites the draft WITHOUT
 * notifying the hooks (send clears it via `setInput('')`, session switches /
 * `craft:insert-text` write it directly), and rerunning the stale snapshot
 * popped a ghost panel over the emptied draft after the message went out.
 * The rendered read matters because the committed refs LAG composition:
 * mid-IME-frame only the DOM shows the composing query.
 */
/** The read-only element shape both entry hooks' inputRef exposes. */
export interface PinyinLandingInputElement {
  value: string
  selectionStart: number
  /** POO-414 review round 2: what the editor draws RIGHT NOW (DOM text +
   * caret) — during IME composition `value`/`selectionStart` still hold the
   * last COMMITTED frame, so the rerun prefers this reader when present
   * (real RichTextInputHandle exposes it; plain fixtures may omit it). */
  getRenderedInput?: () => { value: string; selectionStart: number }
}

/** The entry hook's last-handled input snapshot (the rerun's fallback). */
export interface PinyinLandingInputSnapshot {
  value: string
  cursorPosition: number
}

export type PinyinLandingInputHandler = (value: string, cursorPosition: number) => void

export interface UsePinyinLandingRerunOptions {
  /** Live editable element — the rerun prefers element.value/selectionStart. */
  inputRef: React.RefObject<PinyinLandingInputElement | null>
  /** The entry hook's last-handled input snapshot (fallback when no live element). */
  lastInputRef: React.RefObject<PinyinLandingInputSnapshot>
}

export interface UsePinyinLandingRerunReturn {
  /** Call from the zero-row trigger branch: arms the rerun and kicks the preload. */
  armLandingRerun: () => void
  /** Call on hits, on a no-trigger input, and from close() — an explicit
   * dismiss (Esc / click-outside) must survive the landing rerun. */
  disarmLandingRerun: () => void
  /** The entry hook keeps this ref pointing at its freshest handleInputChange
   * closure — the rerun fires from an effect gated on the landing tick only,
   * so it must not capture a stale handler. */
  handleInputChangeRef: React.MutableRefObject<PinyinLandingInputHandler>
}

export function usePinyinLandingRerun({ inputRef, lastInputRef }: UsePinyinLandingRerunOptions): UsePinyinLandingRerunReturn {
  // POO-414 review item: "in flight or landed" — set when a kick starts and
  // reset ONLY on failure, so a landed module never re-kicks while every
  // zero-row keystroke behind a failed startup prefetch retries.
  const preloadInFlightRef = React.useRef(false)
  const closedByNoHitsRef = React.useRef(false)
  const [pinyinLandedTick, setPinyinLandedTick] = React.useState(0)

  const kickPinyinPreload = React.useCallback(() => {
    if (preloadInFlightRef.current) return
    preloadInFlightRef.current = true
    void preloadPinyinMatcher()
      .then(() => setPinyinLandedTick((tick) => tick + 1))
      .catch(() => {
        preloadInFlightRef.current = false
      })
  }, [])

  const armLandingRerun = React.useCallback(() => {
    closedByNoHitsRef.current = true
    kickPinyinPreload()
  }, [kickPinyinPreload])

  const disarmLandingRerun = React.useCallback(() => {
    closedByNoHitsRef.current = false
  }, [])

  // Latest-ref handoff: the rerun consumes the no-hits flag exactly once per
  // landing tick, and reads the handler through this ref so it always
  // re-runs the closure the entry hook rendered last.
  const handleInputChangeRef = React.useRef<PinyinLandingInputHandler>(() => {})

  // The matcher landed after a zero-row query closed the panel: re-run the
  // input through the entry hook's handler so the open decision upgrades
  // without another keystroke. Gated on the no-hits flag so an explicit
  // dismiss (Esc → close(), which disarms) stays respected; a
  // still-nonmatching query re-closes honestly and re-arms.
  React.useEffect(() => {
    if (pinyinLandedTick === 0 || !closedByNoHitsRef.current) return
    closedByNoHitsRef.current = false
    const element = inputRef.current
    // POO-414 review round 2: `element.value/selectionStart` hold the last
    // COMMITTED frame and lag IME composition — during a composing frame the
    // editor only exposes the query through getRenderedInput() (the DOM
    // truth handleInput draws). Read rendered → value → snapshot.
    const rendered = element?.getRenderedInput?.()
    const snapshot = lastInputRef.current ?? { value: '', cursorPosition: 0 }
    const value = rendered?.value ?? element?.value ?? snapshot.value
    const cursorPosition = rendered
      ? rendered.selectionStart
      : element
        ? element.selectionStart
        : snapshot.cursorPosition
    handleInputChangeRef.current(value, cursorPosition)
  }, [pinyinLandedTick, inputRef, lastInputRef])

  return { armLandingRerun, disarmLandingRerun, handleInputChangeRef }
}
