/**
 * POO-486 U2 — the connector tools' per-turn eligibility verdict.
 *
 * Pure matrix test: the whole visibility decision folds into
 * computeConnectorToolsEligibility (desktop matrix × committed-space binding
 * × connected verdict), mirroring the POO-196 project-context precedent.
 */

import { describe, it, expect } from 'bun:test'

const { computeConnectorToolsEligibility } = await import('./SessionManager.ts')

const DESKTOP = {
  invocationSource: 'desktop' as const,
  hidden: false,
  isMini: false,
  origin: undefined,
}

describe('computeConnectorToolsEligibility (POO-486 U2)', () => {
  it('arms on a desktop turn bound to the committed space with feishu connected', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })
    expect(verdict).toBe(true)
  })

  it('fails closed when feishu is NOT connected (the connected gate comes first)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: false,
    })
    expect(verdict).toBe(false)
  })

  it('fails closed on a space drift (session bound to a space the fence no longer commits)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-2',
      feishuConnected: true,
    })
    expect(verdict).toBe(false)
  })

  it('fails closed without a session binding at all', () => {
    expect(computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: null,
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })).toBe(false)
  })

  it('fails closed for messaging turns (the desktop matrix)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      invocationSource: 'messaging' as never,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })
    expect(verdict).toBe(false)
  })

  it('fails closed for hidden sessions', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      hidden: true,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })
    expect(verdict).toBe(false)
  })
})
