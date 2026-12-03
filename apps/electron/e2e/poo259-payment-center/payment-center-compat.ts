/**
 * POO-259 U7 seam module — BASELINE (before) tree build. build.mjs swaps this
 * in for payment-center-prod.ts when the production payment modules are absent
 * (base 949e1b473). Export SHAPES match the prod module; behavior is a safe
 * no-op: the before-mode never drives the payment tab path (the baseline
 * useAdminPaymentHandoff falls back to the browser flow), so these bodies are
 * never on a live scenario path — they only keep the build and the module
 * graph green.
 */
/** Local structural twin of the U2 `PaymentCenterEntryResolution` type — the
 * baseline shared/types.ts predates the card and must not be imported here.
 * (No src imports in this file at all: the baseline lacks those modules.) */
type PaymentCenterEntryResolution = { mode: 'direct'; url: string } | { mode: 'handoff' }

export function installPaymentCenterPolicy(): void {}

export async function resolvePaymentCenterEntry(): Promise<PaymentCenterEntryResolution> {
  return { mode: 'handoff' }
}

export async function setPaymentCenterTheme(): Promise<void> {}

export function registerPaymentCenterPartition(): void {}

export async function revokePaymentCenterSessions(): Promise<void> {}

export function registerPaymentCenterHandlers(): void {}

/** Baseline twin of the U2 partition helper (same length-prefixed SHA-256
 * encoding as tabAppPartitionForScope, payment prefix). The before-mode never
 * gates on it — launch info only. */
const PAYMENT_CENTER_PARTITION_PREFIX = 'persist:payment-center-'
export function paymentCenterPartitionForScope(input: {
  accountId: string
  productSpaceId: string
  workspaceId: string
}): string {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { sha256HexFromUtf8 } = require('../../src/shared/sha256') as typeof import('../../src/shared/sha256')
  const encoded = [
    input.accountId.length, input.accountId,
    input.productSpaceId.length, input.productSpaceId,
    input.workspaceId.length, input.workspaceId,
  ].join('\u0000')
  return `${PAYMENT_CENTER_PARTITION_PREFIX}${sha256HexFromUtf8(encoded).slice(0, 32)}`
}

/** Byte-identical copy of the production probe script (payment-center-session.ts)
 * so the before-mode can still classify a guest page if one ever appears. */
export const PAYMENT_CENTER_PROBE_SCRIPT = `(() => {
  let expired = false
  try {
    const meta = document.querySelector('meta[name="polo-session-state"]')
    if (meta && meta.getAttribute('content') === 'expired') expired = true
    if (!expired && document.querySelector('[data-testid="payment-session-entry"]')) expired = true
  } catch { expired = false }
  return { expired, path: String(location.pathname || ''), hash: String(location.hash || '') }
})()`

export interface PaymentCenterProbeSnapshot {
  expired: boolean
  path: string
  hash: string
}

export type PaymentCenterSessionState = 'expired' | 'ok' | 'unknown'

export function parsePaymentCenterProbeSnapshot(raw: unknown): PaymentCenterProbeSnapshot | null {
  if (typeof raw !== 'object' || raw === null) return null
  const candidate = raw as Record<string, unknown>
  if (typeof candidate.expired !== 'boolean') return null
  if (typeof candidate.path !== 'string' || typeof candidate.hash !== 'string') return null
  return { expired: candidate.expired, path: candidate.path, hash: candidate.hash }
}

export function classifyPaymentCenterProbe(
  snapshot: PaymentCenterProbeSnapshot | null,
  landedOnce: boolean,
): PaymentCenterSessionState {
  if (!snapshot) return 'unknown'
  if (snapshot.expired) return 'expired'
  if (landedOnce && snapshot.path === '/pay/handoff' && snapshot.hash === '') return 'expired'
  return 'ok'
}
