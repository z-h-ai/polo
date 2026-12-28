/**
 * POO-565 U7 (Q20): the Claude-backend detector truth table.
 *
 * `connectionUsesClaudeBackend` is the ONE判据 the plan-mode gate uses: a
 * user-owned Anthropic key connection (providerType 'anthropic') resolves to
 * the Claude backend and cannot host the plan overlay this release; Pi
 * backends (incl. managed billing) can. An absent connection falls back to
 * 'anthropic' exactly like the backend factory's own selection.
 */
import { describe, expect, it } from 'bun:test'
import { connectionUsesClaudeBackend } from '../factory'

describe('connectionUsesClaudeBackend truth table (POO-565 U7)', () => {
  it('anthropic providerType and the absent-connection default are Claude', () => {
    expect(connectionUsesClaudeBackend({ providerType: 'anthropic' })).toBe(true)
    expect(connectionUsesClaudeBackend(undefined)).toBe(true)
    expect(connectionUsesClaudeBackend(null)).toBe(true)
    expect(connectionUsesClaudeBackend({})).toBe(true)
  })

  it('pi backends (incl. managed billing connections) are NOT Claude', () => {
    expect(connectionUsesClaudeBackend({ providerType: 'pi' })).toBe(false)
    expect(connectionUsesClaudeBackend({ providerType: 'pi_compat' })).toBe(false)
  })
})
