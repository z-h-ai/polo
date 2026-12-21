/**
 * Unified clipboard helper (POO-449 U4) — every copy affordance routes its
 * write through here (D-GPC-04/05): success is answered by the caller's own
 * visible feedback (the helper only reports `true`), failure surfaces a
 * localized toast that names what happened and what to do instead — a silent
 * console.error is not feedback.
 */

import i18n from 'i18next'
import { toast } from 'sonner'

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
    toast.error(i18n.t('copy.failed.title'), {
      description: i18n.t('copy.failed.body'),
    })
    return false
  }
  try {
    await write(text)
    return true
  } catch (error) {
    console.error('Clipboard write rejected:', error)
    toast.error(i18n.t('copy.failed.title'), {
      description: i18n.t('copy.failed.body'),
    })
    return false
  }
}
