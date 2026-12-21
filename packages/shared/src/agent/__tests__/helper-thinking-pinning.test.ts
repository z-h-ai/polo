/**
 * POO-435 (review M4): auxiliary (helper) calls are pinned to thinking OFF —
 * exactly the pre-POO-435 behavior where reasoning:false clamped every
 * request to off. The pins live at:
 * - packages/server-core/src/sessions/SessionManager.ts (title agent,
 *   remote-transfer migration summary agent — both pass
 *   HELPER_THINKING_LEVEL in their backend session config),
 * - packages/pi-agent-server/src/session-server.ts (ephemeral queryLlm
 *   sessions pass THINKING_TO_PI[HELPER_THINKING_LEVEL]).
 *
 * pi's OWN compaction summary is intentionally NOT pinned (see the
 * handleCompact comment in session-server.ts) — it inherits the session's
 * effective level because the only public lever is pi session state.
 */
import { describe, expect, it } from 'bun:test'
import { DEFAULT_THINKING_LEVEL, HELPER_THINKING_LEVEL } from '../thinking-levels.ts'
import { THINKING_TO_PI } from '../backend/pi/constants.ts'
import { TestAgent, createMockBackendConfig } from './test-utils.ts'

describe('helper thinking pinning (POO-435 review M4)', () => {
  it('pins every helper path to off', () => {
    expect(HELPER_THINKING_LEVEL).toBe('off')
    // The subprocess-side ephemeral sessions receive the pi-mapped level.
    expect(THINKING_TO_PI[HELPER_THINKING_LEVEL]).toBe('off')
  })

  it('a backend configured with the helper level runs at off (no re-default)', () => {
    const agent = new TestAgent(createMockBackendConfig({ thinkingLevel: HELPER_THINKING_LEVEL }))
    expect(agent.getThinkingLevel()).toBe('off')
  })

  it('documents why the explicit pin is required: an omitted level falls back to the max default', () => {
    // With reasoning:false a missing level was clamped to off for every
    // helper call. Now the built-in default is 'max', so an unpinned helper
    // agent would silently start THINKING — this fallback is exactly what
    // the explicit HELPER_THINKING_LEVEL pins exist to prevent.
    const agent = new TestAgent(createMockBackendConfig({ thinkingLevel: undefined }))
    expect(agent.getThinkingLevel()).toBe(DEFAULT_THINKING_LEVEL)
    expect(DEFAULT_THINKING_LEVEL).toBe('max')
  })
})
