import { useEffect } from 'react'
import { toast } from 'sonner'

/**
 * POO-420 review item 6 — the boot-time copy for the lazy-pack failure path is
 * hardcoded bilingual BY CONSTRUCTION — the preferred language's pack just
 * failed to load, so a locale key could not be trusted to resolve it.
 */
export const FELL_BACK_TO_ENGLISH_NOTICE =
  '界面语言包加载失败，已临时使用英文。The UI language pack failed to load. English is used for now.'

/** One notice per session — boot happens once; a remount (StrictMode in dev)
 * must not stack a second copy of it. */
let noticeShown = false

/**
 * POO-420 review — the one-time bilingual notice for a session that fell back
 * to English at boot. Rendered as the SIBLING right after `<Toaster />` and
 * fires its toast in an effect. The effect placement is load-bearing: sonner's
 * `publish` only notifies its CURRENT subscribers, and the Toaster subscribes
 * in its own mount effect — React flushes sibling mount effects in tree
 * order, so by the time this effect runs the Toaster is already subscribed
 * and the toast reaches the DOM. The previous implementation called
 * `toast.warning()` in the same synchronous segment as `root.render()`, i.e.
 * before ANY subscriber existed, and sonner dropped it silently.
 */
export function BootFallbackNotice({ fellBackToEnglish }: { fellBackToEnglish: boolean }): null {
  useEffect(() => {
    if (!fellBackToEnglish || noticeShown) return
    noticeShown = true
    toast.warning(FELL_BACK_TO_ENGLISH_NOTICE)
  }, [fellBackToEnglish])
  return null
}

/** Test isolation only: lets a fresh test case exercise the notice again. */
export function __resetBootFallbackNoticeForTests(): void {
  noticeShown = false
}
