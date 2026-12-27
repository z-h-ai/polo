/**
 * OwnerGate — pure admission decisions for CONNECTOR-MANAGED platforms
 * (POO-512/513 U4, the gateway half of the 主人门).
 *
 * The gate NEVER touches sessions, bindings, command dispatch, or the
 * pending-senders store — it only classifies one inbound message into one of
 * three verdicts, and the gateway acts on the verdict:
 *
 *   pass     — the sender is a recognized owner; the message routes on.
 *   claim    — the channel has NO owner yet and the text carries a claim
 *              code (6 digits, bare or `/claim <6 digits>`); the gateway
 *              redeems it through `deps.redeemClaimCode` (the GATE does not
 *              know the issued codes). Redeem success promotes the sender;
 *              redeem failure degrades to the stranger treatment.
 *   stranger — everyone else. The gateway replies the package's fixed
 *              stranger sentence at most once per sender per hour (see
 *              {@link StrangerReplyCooldown}), records NO pending request,
 *              creates NO session, and runs NO commands — so a stranger
 *              cannot reach `/pair` or any other slash command on a managed
 *              platform.
 *
 * Owner-id comparison tolerates platform address shapes: ids compare equal
 * verbatim OR after stripping one `@im.*` suffix (`wx_a@im.wechat` ≡
 * `wx_a`). The same helper is exported for the claim-code side (U6) so the
 * "typed id vs issued id" comparison cannot drift.
 */

import type { IncomingMessage, PlatformType } from './types'

/** The host-supplied owner knowledge (§1.3 ConnectorChannelDeps members). */
export interface OwnerGateDeps {
  /** [] = the channel is not claimed by anyone yet. */
  getOwnerIds(workspaceId: string, platform: PlatformType): Promise<string[]>
  /** Redeems a claim code; false = wrong/expired/unknown code. */
  redeemClaimCode(workspaceId: string, platform: PlatformType, senderId: string, code: string): Promise<boolean>
}

/** Three-state verdict — the gateway maps each to its own action. */
export type OwnerGateVerdict =
  | { action: 'pass' }
  | { action: 'claim'; code: string }
  | { action: 'stranger' }

/** Exactly 6 digits, optionally after a leading `/claim ` command. */
const CLAIM_CODE_RE = /^\/claim\s+(\d{6})$/

/**
 * Extract the claim code from an inbound text, or return null when the text
 * is not a claim attempt. Accepts the bare 6-digit form (`123456`) and the
 * command form (`/claim 123456`); anything else (7 digits, words, `/claim`
 * with junk) is NOT a claim attempt.
 */
export function parseClaimCodeText(text: string): string | null {
  const trimmed = text.trim()
  if (/^\d{6}$/.test(trimmed)) return trimmed
  const m = trimmed.match(CLAIM_CODE_RE)
  return m ? m[1]! : null
}

/** Strip one trailing `@im.*` suffix (`wx_a@im.wechat` → `wx_a`). */
export function stripImSuffix(id: string): string {
  return id.replace(/@im\.[^.]+$/, '')
}

/**
 * Owner-id equality: verbatim equal, or equal after stripping the platform
 * address suffix on BOTH sides. Exported so the claim-code side (U6) and
 * the gate share one comparison rule.
 */
export function senderIdMatches(a: string, b: string): boolean {
  if (a === b) return true
  return stripImSuffix(a) === stripImSuffix(b) && stripImSuffix(a).length > 0
}

/** How long a stranger stays silently ignored after one fixed reply. */
export const STRANGER_REPLY_COOLDOWN_MS = 60 * 60 * 1000

/**
 * In-memory per-sender reply cooldown for the stranger sentence. Keyed by
 * `platform:senderId` (normalized via {@link stripImSuffix} so the suffixed
 * and bare forms of one id share the budget). Memory-only by design — a
 * restart resets it, which costs at most one extra fixed reply per stranger.
 */
export class StrangerReplyCooldown {
  private readonly until = new Map<string, number>()

  /**
   * True when a stranger reply may be sent now (and records the send).
   * False → still within the 1h window: stay silent.
   */
  shouldReply(platform: PlatformType, senderId: string, now: number = Date.now()): boolean {
    const key = `${platform}:${stripImSuffix(senderId)}`
    const activeUntil = this.until.get(key)
    if (activeUntil !== undefined && now < activeUntil) return false
    this.until.set(key, now + STRANGER_REPLY_COOLDOWN_MS)
    return true
  }
}

export class OwnerGate {
  private readonly cooldown = new StrangerReplyCooldown()

  /** Exposed so the gateway uses ONE cooldown instance across messages. */
  get strangerCooldown(): StrangerReplyCooldown {
    return this.cooldown
  }

  /**
   * Classify one inbound message on a managed platform. NEVER throws for
   * business reasons — a `getOwnerIds` failure is logged by the caller and
   * must fail CLOSED (treated as stranger), so the promise rejects only for
   * the caller to convert.
   */
  async verdict(
    workspaceId: string,
    platform: PlatformType,
    msg: IncomingMessage,
    deps: OwnerGateDeps,
  ): Promise<OwnerGateVerdict> {
    const owners = await deps.getOwnerIds(workspaceId, platform)
    if (Array.isArray(owners)) {
      for (const owner of owners) {
        if (senderIdMatches(owner, msg.senderId)) return { action: 'pass' }
      }
    }

    // Claim attempts only exist while the channel is UNCLAIMED. Once an
    // owner exists, the same text from anyone else is just stranger text —
    // a second claim is invalid and indistinguishable from a wrong code
    // (the gateway never re-redeems on a claimed channel).
    const code = parseClaimCodeText(msg.text)
    if (code && owners.length === 0) return { action: 'claim', code }

    return { action: 'stranger' }
  }
}
