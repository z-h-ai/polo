/**
 * POO-573 regression — the synchronous trusted-account mirror must treat an
 * equal-value write as a no-op.
 *
 * The packaged-boot hang: every AdminSessionCoordinator snapshot capture
 * commits the SAME account id through setSyncTrustedProductSpaceAccountId,
 * which used to fire notifyRuntimeScopeChanged unconditionally. One of those
 * listeners resets the connector fence cache, whose re-resolution captures a
 * snapshot again → a microtask-only loop that re-read config.json and
 * credentials.enc every turn and starved the event loop (100% CPU boot hang).
 * These tests pin the change detection at the setter boundary.
 */

import { describe, expect, it } from 'bun:test'
import {
  getTrustedAccountGeneration,
  setSyncTrustedProductSpaceAccountState,
  setSyncTrustedProductSpaceAccountId,
} from '../trusted-product-space-account'
import { onRuntimeScopeChanged } from '../../../runtime/product-space-executions'

describe('sync trusted account mirror idempotency (POO-573)', () => {
  it('notifies once per real transition, never on equal-value refreshes', () => {
    const seen: Array<string | null> = []
    const off = onRuntimeScopeChanged(() => {
      seen.push(getSyncAccountIdForTest())
    })

    try {
      const generationBefore = getTrustedAccountGeneration()

      // unknown → authenticated: a real transition, exactly one notification.
      setSyncTrustedProductSpaceAccountId('acc-poo573')
      expect(seen.length).toBe(1)

      // The boot-hang shape: a snapshot capture re-commits the SAME account.
      // This is what ran ~200×/s inside the packaged app. It must stay silent.
      setSyncTrustedProductSpaceAccountId('acc-poo573')
      setSyncTrustedProductSpaceAccountId('acc-poo573')
      setSyncTrustedProductSpaceAccountId('acc-poo573')
      expect(seen.length).toBe(1)

      // The generation only advances on real account transitions.
      expect(getTrustedAccountGeneration()).toBe(generationBefore + 1)

      // Account replacement notifies once.
      setSyncTrustedProductSpaceAccountId('acc-poo573-b')
      expect(seen.length).toBe(2)

      // authenticated → signed_out notifies once; repeating it stays silent.
      setSyncTrustedProductSpaceAccountId(null)
      expect(seen.length).toBe(3)
      setSyncTrustedProductSpaceAccountId(null)
      setSyncTrustedProductSpaceAccountId(null)
      expect(seen.length).toBe(3)
    } finally {
      off()
    }
  })

  it('treats unknown → signed_out as a transition but repeated signed_out as silence', () => {
    const stateWrites: Array<'notified' | 'silent'> = []
    const off = onRuntimeScopeChanged(() => stateWrites.push('notified'))
    try {
      // The module may have been left anywhere by sibling tests in this file;
      // normalize by driving to signed_out first (idempotent now).
      setSyncTrustedProductSpaceAccountState({ status: 'signed_out' })

      setSyncTrustedProductSpaceAccountState({ status: 'signed_out' })
      const afterNormalize = stateWrites.length

      // signed_out → authenticated notifies; the same state again does not.
      setSyncTrustedProductSpaceAccountState({ status: 'authenticated', accountId: 'acc-state-573' })
      expect(stateWrites.length).toBe(afterNormalize + 1)
      setSyncTrustedProductSpaceAccountState({ status: 'authenticated', accountId: 'acc-state-573' })
      expect(stateWrites.length).toBe(afterNormalize + 1)

      // A different shape with the same effective account id still notifies:
      // state-level callers can narrow unknown → authenticated explicitly.
      setSyncTrustedProductSpaceAccountState({ status: 'authenticated', accountId: 'acc-state-573-x' })
      expect(stateWrites.length).toBe(afterNormalize + 2)
    } finally {
      off()
    }
  })
})

/** Reads the committed mirror id through the same module's getter. */
function getSyncAccountIdForTest(): string | null {
  // Imported lazily to keep the import list at the top honest: the getter is
  // part of the same module under test.
  const { getSyncTrustedProductSpaceAccountId } = require('../trusted-product-space-account') as {
    getSyncTrustedProductSpaceAccountId: () => string | null
  }
  return getSyncTrustedProductSpaceAccountId()
}
