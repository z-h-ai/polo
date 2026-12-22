/**
 * Unified clipboard helper (POO-449 U4) — every copy affordance routes its
 * write through here (D-GPC-04/05): success is answered by the caller's own
 * visible feedback (the helper only reports `true`), failure surfaces a
 * localized toast that names what happened and what to do instead — a silent
 * console.error is not feedback.
 *
 * Review P2-5: sonner is an OPTIONAL peer. The toast rides a dynamic import
 * so hosts that do not carry sonner (e.g. apps/viewer, which mounts no
 * `<Toaster/>`) neither hard-depend on it at load time nor crash at copy
 * failure — the failure degrades to a console warning (with the same
 * localized copy) instead of an unhandled module error.
 */

import i18n from 'i18next'

/** The localized failure toast, through sonner when the host provides it. */
async function surfaceCopyFailure(): Promise<void> {
  const title = i18n.t('copy.failed.title')
  const body = i18n.t('copy.failed.body')
  try {
    const { toast } = await import('sonner')
    toast.error(title, { description: body })
  } catch (importError) {
    // No sonner in this host (optional peer): the failure still surfaces —
    // once per session on the console, not as an unhandled rejection.
    console.warn(`[clipboard] ${title}: ${body} (no Toaster host:`, importError, ')')
  }
}

/**
 * Writes `text` to the system clipboard.
 *
 * Resolves `true` when the clipboard accepted the text; `false` when the
 * write was rejected (or no clipboard bridge exists — non-secure contexts),
 * in which case the localized failure toast is shown.
 */
export async function copyTextWithFeedback(text: string): Promise<boolean> {
  const write = navigator.clipboard?.writeText?.bind(navigator.clipboard)
  if (!write) {
    await surfaceCopyFailure()
    return false
  }
  try {
    await write(text)
    return true
  } catch (error) {
    console.error('Clipboard write rejected:', error)
    await surfaceCopyFailure()
    return false
  }
}
