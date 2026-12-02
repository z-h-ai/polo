/**
 * Journey #1 — localizes KNOWN billing errors on the chat error path.
 *
 * The credential proxy / managed broker mark a blocked balance with the
 * explicit `POLO_INSUFFICIENT_CREDIT:` sentinel (a trusted channel marker,
 * matched verbatim — no English-regex guessing of unknown error text). When
 * such an error lands as a chat error event, the technical raw text no longer
 * becomes the visible bubble: the user sees the localized billing copy, and
 * the raw line moves into the collapsible technical details (errorOriginal).
 * Anything not carrying a known sentinel is returned untouched.
 *
 * POO-239: the post-paid in-flight ceiling answers its own
 * `POLO_IN_FLIGHT_LIMIT:` sentinel (HTTP 409) — a definitive but recoverable
 * rejection that localizes like the credit sentinel and never becomes a
 * billing latch.
 */
import { i18n } from '@polo-ai/shared/i18n'
import type { Message } from '@polo-ai/core/types'

export const POLO_INSUFFICIENT_CREDIT_PREFIX = 'POLO_INSUFFICIENT_CREDIT:'
export const POLO_IN_FLIGHT_LIMIT_PREFIX = 'POLO_IN_FLIGHT_LIMIT:'

export interface LocalizedChatBillingError {
  content: string
  errorTitle?: string
  errorOriginal?: string
}

/** Pi includes the HTTP status before the proxy's plain-text body. Match that
 * observed wrapper only; a generic 402/409 is not a Polo billing fact. */
function stripObservedStatusPrefix(raw: string): string {
  return raw.trimStart().replace(/^(402|409)[\t ]+/, '')
}

export function isKnownChatBillingErrorText(raw: string): boolean {
  const body = stripObservedStatusPrefix(raw)
  return body.startsWith(POLO_INSUFFICIENT_CREDIT_PREFIX) || body.startsWith(POLO_IN_FLIGHT_LIMIT_PREFIX)
}

export function localizeChatBillingError(raw: string): LocalizedChatBillingError {
  if (!isKnownChatBillingErrorText(raw)) return { content: raw }
  const inFlightLimit = stripObservedStatusPrefix(raw).startsWith(POLO_IN_FLIGHT_LIMIT_PREFIX)
  return {
    content: i18n.t(inFlightLimit ? 'billing.inFlightLimit' : 'billing.insufficientCredit'),
    errorTitle: i18n.t('chat.billingError.title'),
    errorOriginal: raw,
  }
}

/**
 * Present live typed_error messages and persisted transcripts consistently.
 * Keep stored diagnostics intact and translate at render time so reopening a
 * session (or changing language) does not revive the old English copy/actions.
 * Recharge remains on the existing role- and space-aware payment surface.
 */
export function localizeChatBillingMessage(message: Message): Message {
  if (message.role !== 'error') return message
  const raw = message.errorOriginal ?? message.content
  if (!isKnownChatBillingErrorText(raw)) return message
  return {
    ...message,
    ...localizeChatBillingError(raw),
    errorActions: [],
    errorCanRetry: false,
  }
}
