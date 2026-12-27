import { describe, expect, it } from 'bun:test'
import { isErrorCode } from '../types'
import { BRAIN_LIBRARY_ERROR_CODES } from '../brain-library-codes'
import { RPC_CHANNELS } from '../channels'
import { LOCAL_ONLY_CHANNELS } from '../routing'

/**
 * POO-561 (brain-library card F): the management channels' boundary codes
 * ride the SAME transport whitelist as every other coded family — a member
 * missing from KNOWN_ERROR_CODES is silently rewritten to HANDLER_ERROR on
 * the wire and the renderer's per-code recovery copy never branches (same
 * lock-step discipline as session-project-error-codes.test.ts). The channels
 * themselves are pinned LOCAL_ONLY: both layers live in device-local files
 * (~/.polo-ai, the workspace's project-sessions) and the scope is derived
 * Main-side from the calling window, so neither channel may ever be proxied
 * to a workspace server.
 */
describe('brain library error codes and channels (POO-561)', () => {
  it('every brain library code is a known transport code (lock-step with KNOWN_ERROR_CODES)', () => {
    expect(BRAIN_LIBRARY_ERROR_CODES.length).toBeGreaterThan(0)
    for (const code of BRAIN_LIBRARY_ERROR_CODES) {
      expect(isErrorCode(code)).toBe(true)
    }
  })

  it('a code outside the family stays unknown', () => {
    expect(isErrorCode('BRAIN_LIBRARY_MADE_UP')).toBe(false)
  })

  it('both brain-library channels are LOCAL_ONLY (device-local data, Main-derived scope)', () => {
    expect(LOCAL_ONLY_CHANNELS.has(RPC_CHANNELS.brainLibrary.LIST)).toBe(true)
    expect(LOCAL_ONLY_CHANNELS.has(RPC_CHANNELS.brainLibrary.DELETE)).toBe(true)
  })
})
