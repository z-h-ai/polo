/**
 * POO-513 U6 — the owner CLAIM CODE store (main process, pure memory).
 *
 * The one-time bridge for a connected-but-unclaimed messaging connector:
 * the pairing dialog shows a 6-digit code, the user sends it to Polo from the platform
 * chat, the gateway's owner gate redeems it and the sender becomes the row's
 * owner (POO-513 FCHAT-04).
 *
 * Discipline (Plan §3 U6):
 *   - keyed by the INSTANCE scope (accountId × productSpaceId × connectorId);
 *   - 10 minute TTL — expired codes redeem as false;
 *   - ONE-SHOT — a successful redeem consumes the code (同码再用拒);
 *   - rate-limited — at most ONE create per scope per 5 seconds (the card's
 *     auto-refresh cannot hammer a spammable surface);
 *   - memory only — a restart clears everything, which is fine: the code is
 *     a short-lived fallback and the pairing dialog re-requests one via CLAIM_CODE.
 *
 * The code comparison happens GATEWAY-side; this store only judges equality
 * of the STORED code against the presented one. Sender-id normalization
 * (@im.* suffix tolerance) rides the shared owner-gate tools (U4 exports);
 * the store records the RAW presented sender id and the caller decides the
 * owner write shape.
 */

import type { ConnectorId } from '@polo-ai/shared/connectors'

/** Codes live for 10 minutes. */
export const CLAIM_CODE_TTL_MS = 10 * 60 * 1_000
/** At most one create per scope per 5 seconds. */
export const CLAIM_CODE_CREATE_INTERVAL_MS = 5_000
/**
 * P2-3（审查修复轮）: after this many WRONG presents from ONE sender the
 * live code is voided outright — a brute-force guesser can burn the code,
 * but never converge on it (可重签: the card just requests a fresh one).
 */
export const CLAIM_CODE_MAX_WRONG_ATTEMPTS = 5

/** The instance scope a code belongs to (the connectorInstanceKey triple). */
export interface ClaimCodeScope {
  accountId: string
  productSpaceId: string
  connectorId: ConnectorId
}

export interface IssuedClaimCode {
  code: string
  /** Unix-ms expiry. */
  expiresAt: number
}

interface StoredClaimCode {
  code: string
  expiresAt: number
  /** Unix-ms of the create (rate-limit reference). */
  createdAt: number
}

/** A fresh 6-digit code; leading zeros preserved via string handling. */
function generateCode(): string {
  return String(Math.floor(100000 + Math.random() * 900000))
}

const scopeKey = (scope: ClaimCodeScope): string =>
  `${scope.accountId}::${scope.productSpaceId}::${scope.connectorId}`

export class OwnerClaimCodeStore {
  private readonly codes = new Map<string, StoredClaimCode>()
  private readonly lastCreateAt = new Map<string, number>()
  /** Wrong presents per scope+sender (P2-3 的暴力猜测上限计数). */
  private readonly wrongAttempts = new Map<string, number>()
  /** N4（修复轮 2）: scopes whose live code was JUST voided by the cap. */
  private readonly voidedScopes = new Set<string>()
  private readonly now: () => number

  constructor(now: () => number = Date.now) {
    this.now = now
  }

  /**
   * Issue a code for the scope. Throws CLAIM_CODE_RATE_LIMITED when the
   * previous create for this scope is younger than 5 seconds — the caller
   * (the CLAIM_CODE RPC peeks FIRST, so this only fires when the previous
   * code died within the interval); the dialog's null-retry simply skips
   * a beat.
   */
  createFor(scope: ClaimCodeScope): IssuedClaimCode {
    const key = scopeKey(scope)
    const last = this.lastCreateAt.get(key)
    const now = this.now()
    if (last !== undefined && now - last < CLAIM_CODE_CREATE_INTERVAL_MS) {
      throw new Error('CLAIM_CODE_RATE_LIMITED')
    }
    // One live code per scope: a re-issue replaces the old one (the old
    // code in the chat becomes stale — acceptable: the card always shows
    // the freshest code and old codes die with their TTL anyway).
    const stored: StoredClaimCode = {
      code: generateCode(),
      expiresAt: now + CLAIM_CODE_TTL_MS,
      createdAt: now,
    }
    this.codes.set(key, stored)
    this.lastCreateAt.set(key, now)
    // N4（修复轮 2）: a fresh issue is CLEAN — the per-sender attempt
    // counters belong to the code they were presented against; carrying
    // them across a re-sign would kill a fresh code on its first wrong
    // guess (the reviewer's repro-claim case A).
    for (const attemptKey of [...this.wrongAttempts.keys()]) {
      if (attemptKey.startsWith(`${key}::`)) this.wrongAttempts.delete(attemptKey)
    }
    return { code: stored.code, expiresAt: stored.expiresAt }
  }

  /**
   * Redeem `code` on behalf of `senderId` against the scope's live code.
   * False when nothing is issued, the code expired, the sender is empty, or
   * the digits don't match — a wrong code, an expired code and "no code at
   * all" are indistinguishable by design. A SUCCESSFUL redeem consumes the
   * code (one-shot). The sender-id normalization (@im.* tolerance) is the
   * CALLER's concern (U4's owner-gate tools); the store records nothing
   * about the sender — the owner write happens in the channel deps.
   */
  redeem(scope: ClaimCodeScope, senderId: string, code: string): boolean {
    if (!senderId || !senderId.trim()) return false
    const key = scopeKey(scope)
    const stored = this.codes.get(key)
    if (!stored) return false
    const now = this.now()
    if (now >= stored.expiresAt) {
      this.codes.delete(key)
      return false
    }
    if (code.trim() !== stored.code) {
      // P2-3（审查修复轮）+ N4（修复轮 2）: count wrong presents per sender;
      // at the cap the live code is VOIDED — and the counter RESETS, so the
      // next (re-signed) code starts everyone at a fresh budget. The void
      // is flagged for the caller to push connectors:changed (the card then
      // re-requests a fresh code — no deadlock).
      const attemptKey = `${key}::${senderId.trim()}`
      const attempts = (this.wrongAttempts.get(attemptKey) ?? 0) + 1
      this.wrongAttempts.set(attemptKey, attempts)
      if (attempts >= CLAIM_CODE_MAX_WRONG_ATTEMPTS) {
        this.codes.delete(key)
        this.wrongAttempts.clear()
        this.voidedScopes.add(key)
      }
      return false
    }
    this.codes.delete(key)
    this.wrongAttempts.delete(`${key}::${senderId.trim()}`)
    return true
  }

  /**
   * Peek without consuming: the live code for the scope, or null when none
   * is issued or it has expired (or after a redeem consumed it). The
   * CLAIM_CODE handler ALSO checks the row state — peek is the store-level
   * "is there a live code" view.
   */
  peekFor(scope: ClaimCodeScope): IssuedClaimCode | null {
    const stored = this.codes.get(scopeKey(scope))
    if (!stored) return null
    if (this.now() >= stored.expiresAt) {
      this.codes.delete(scopeKey(scope))
      return null
    }
    return { code: stored.code, expiresAt: stored.expiresAt }
  }

  /**
   * N4（修复轮 2）: consume the "this scope's code was just voided by the
   * wrong-attempt cap" flag — the channel deps push connectors:changed when
   * true so the card re-requests a fresh code.
   */
  consumeVoidedFlag(scope: ClaimCodeScope): boolean {
    const key = scopeKey(scope)
    const had = this.voidedScopes.has(key)
    this.voidedScopes.delete(key)
    return had
  }

  /** Test/diagnostic: drop everything (per-test isolation). */
  clear(): void {
    this.codes.clear()
    this.lastCreateAt.clear()
    this.wrongAttempts.clear()
    this.voidedScopes.clear()
  }
}

/** The process-wide store (memory only — a restart clears it by design). */
export const ownerClaimCodeStore = new OwnerClaimCodeStore()
