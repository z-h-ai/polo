import { describe, expect, it } from 'bun:test'

import { RPC_CHANNELS, getAllChannelValues } from '../channels'
import { EXT_ACCESS_ERROR_CODES, extAccessErrorI18nKey } from '../external-access-codes'
import { CLI_FROZEN_CHANNELS } from '../cli-frozen-channels'
import { LOCAL_ONLY_CHANNELS, REMOTE_ELIGIBLE_CHANNELS } from '../routing'
import type { CapabilityInvokeResult as ProtocolCapabilityInvokeResult } from '../types'
import { getRpcRequestTimeoutMs, isErrorCode } from '../types'
import type { CapabilityInvokeResult as CoreCapabilityInvokeResult } from '@polo-ai/session-tools-core'

/**
 * POO-667 C0 (AC-C0-4/5/7) — the extAccess protocol surface.
 *
 * Pinned here:
 * 1. ROUTING — all ten extAccess invoke channels, the five pushes and
 *    projectMembers:changed exist, are classified, and are LOCAL_ONLY
 *    (pairing secrets / pair store / audit log are device-local by design).
 * 2. ERROR CODES — all 16 EXT_ACCESS_* codes pass the transport whitelist
 *    (isErrorCode); a missing member would be rewritten to HANDLER_ERROR on
 *    the wire and erase the receiver's branch distinction.
 * 3. LONG RPC — extAccess:invoke carries the 10-minute ceiling.
 * 4. FROZEN LIST — all 34 frozen channels either exist in RPC_CHANNELS as
 *    LOCAL_ONLY, or belong to the cliManaged.* family (registered directly
 *    by server-core's cli-managed-broker, not in the channels table).
 * 5. MIRROR — the protocol CapabilityInvokeResult is structurally IDENTICAL
 *    to the canonical session-tools-core type (type-level Equal pin below;
 *    tsc fails the build on drift).
 */

/** Strict type-equality (both directions) — resolves to `true` only when the
 * two types have identical structure. Borrowed from the classic
 * `(<T>() => T extends X ? 1 : 2)` identity trick. */
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false

// The mirror pin: if either side of the mirror gains/renames a member, this
// stops resolving to `true` and `tsc --noEmit` fails.
type ProtocolMirrorIsCanonical = Equal<ProtocolCapabilityInvokeResult, CoreCapabilityInvokeResult>
const _mirrorPinned: ProtocolMirrorIsCanonical = true
void _mirrorPinned

const EXT_ACCESS_INVOKE_CHANNELS = [
  RPC_CHANNELS.extAccess.PAIR_REQUEST,
  RPC_CHANNELS.extAccess.PAIR_STATUS,
  RPC_CHANNELS.extAccess.CAPABILITIES,
  RPC_CHANNELS.extAccess.INVOKE,
  RPC_CHANNELS.extAccess.PAIR_RESPOND,
  RPC_CHANNELS.extAccess.LIST_PAIRS,
  RPC_CHANNELS.extAccess.REVOKE_PAIR,
  RPC_CHANNELS.extAccess.SET_ENABLED,
  RPC_CHANNELS.extAccess.CONFIRM_RESPOND,
  RPC_CHANNELS.extAccess.AUDIT_TAIL,
] as const

const EXT_ACCESS_PUSH_CHANNELS = [
  RPC_CHANNELS.extAccess.PAIR_REQUESTED,
  RPC_CHANNELS.extAccess.PAIR_RESOLVED,
  RPC_CHANNELS.extAccess.CONFIRM_REQUESTED,
  RPC_CHANNELS.extAccess.CONFIRM_RESOLVED,
  RPC_CHANNELS.extAccess.CHANGED,
] as const

describe('POO-667 extAccess routing (AC-C0-4)', () => {
  it('registers ten invoke + five push channels with the patch-36 names', () => {
    expect(EXT_ACCESS_INVOKE_CHANNELS).toEqual([
      'extAccess:pairRequest',
      'extAccess:pairStatus',
      'extAccess:capabilities',
      'extAccess:invoke',
      'extAccess:pairRespond',
      'extAccess:listPairs',
      'extAccess:revokePair',
      'extAccess:setEnabled',
      'extAccess:confirmRespond',
      'extAccess:auditTail',
    ])
    expect(EXT_ACCESS_PUSH_CHANNELS).toEqual([
      'extAccess:pairRequested',
      'extAccess:pairResolved',
      'extAccess:confirmRequested',
      'extAccess:confirmResolved',
      'extAccess:changed',
    ])
    expect(RPC_CHANNELS.projectMembers.CHANGED).toBe('projectMembers:changed')
  })

  it('classifies every extAccess channel and projectMembers:changed as LOCAL_ONLY', () => {
    for (const channel of [...EXT_ACCESS_INVOKE_CHANNELS, ...EXT_ACCESS_PUSH_CHANNELS, RPC_CHANNELS.projectMembers.CHANGED]) {
      expect(getAllChannelValues()).toContain(channel)
      expect(LOCAL_ONLY_CHANNELS.has(channel), `${channel} must be LOCAL_ONLY`).toBe(true)
      expect(REMOTE_ELIGIBLE_CHANNELS.has(channel), `${channel} must not be REMOTE_ELIGIBLE`).toBe(false)
    }
  })

  it('gives extAccess:invoke the 10-minute RPC ceiling', () => {
    expect(getRpcRequestTimeoutMs(RPC_CHANNELS.extAccess.INVOKE, 30_000)).toBe(10 * 60 * 1000)
    // Other extAccess channels keep the caller default.
    expect(getRpcRequestTimeoutMs(RPC_CHANNELS.extAccess.PAIR_REQUEST, 30_000)).toBe(30_000)
  })
})

describe('POO-667 extAccess error codes (AC-C0-5)', () => {
  it('whitelists exactly the 16 EXT_ACCESS_* codes', () => {
    expect(EXT_ACCESS_ERROR_CODES).toHaveLength(16)
    for (const code of EXT_ACCESS_ERROR_CODES) {
      expect(code.startsWith('EXT_ACCESS_')).toBe(true)
      expect(isErrorCode(code), `${code} must pass isErrorCode`).toBe(true)
    }
  })

  it('derives stable kebab i18n keys (码面 → externalAccess.error.<kebab>)', () => {
    expect(extAccessErrorI18nKey('EXT_ACCESS_PAIR_REQUIRED')).toBe('externalAccess.error.pair-required')
    expect(extAccessErrorI18nKey('EXT_ACCESS_CONFLICT')).toBe('externalAccess.error.conflict')
    const keys = EXT_ACCESS_ERROR_CODES.map(extAccessErrorI18nKey)
    expect(new Set(keys).size).toBe(16)
  })
})

describe('POO-667 CLI frozen channels (AC-C0-3/C1 前置)', () => {
  /** Frozen literals that are NOT table channels: the cliManaged.* family
   * (registered directly by server-core's broker, patch 29 family rule) and
   * `workspaces:delete` — the CLI's best-effort temp-workspace cleanup call
   * (try/catch swallowed CHANNEL_NOT_FOUND; no server handler exists). */
  const UNREGISTERED_FROZEN_CHANNELS = new Set(['workspaces:delete'])

  it('pins 34 unique channels, each real (RPC_CHANNELS classified, cliManaged.*, or the known cleanup literal)', () => {
    expect(CLI_FROZEN_CHANNELS).toHaveLength(34)
    const all = new Set(getAllChannelValues())
    for (const channel of CLI_FROZEN_CHANNELS) {
      if (channel.startsWith('cliManaged.') || UNREGISTERED_FROZEN_CHANNELS.has(channel)) continue
      expect(all.has(channel), `frozen channel "${channel}" is not a known channel`).toBe(true)
      // Frozen ≠ local: most legacy CLI channels ride the workspace server
      // (LLM_Connection / sources / sessions …). "Frozen" pins the POLICY
      // (all caller classes allowed, batch-1 untouched), not the routing.
      expect(
        LOCAL_ONLY_CHANNELS.has(channel) || REMOTE_ELIGIBLE_CHANNELS.has(channel),
        `frozen channel "${channel}" must be classified`,
      ).toBe(true)
    }
    // 裁决 4: the three high-sensitivity channels stay frozen in batch 1.
    expect(CLI_FROZEN_CHANNELS).toContain('LLM_Connection:save')
    expect(CLI_FROZEN_CHANNELS).toContain('sources:saveCredentials')
    expect(CLI_FROZEN_CHANNELS).toContain('sessions:delete')
  })
})
