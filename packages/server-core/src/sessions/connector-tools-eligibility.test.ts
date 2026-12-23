/**
 * POO-486 U2 + U1 + U3 (review round P1-4) — the connector tools' per-turn
 * eligibility verdict, PER CONNECTOR FAMILY.
 *
 * Pure matrix test: the whole visibility decision folds into
 * computeConnectorToolsEligibility (desktop matrix × committed-space binding
 * × EACH family's connected verdict), mirroring the POO-196 project-context
 * precedent. The one-flag form armed ALL families whenever ANY was connected;
 * visibility now follows the family.
 */

import { describe, it, expect } from 'bun:test'

const { computeConnectorToolsEligibility } = await import('./SessionManager.ts')

const DESKTOP = {
  invocationSource: 'desktop' as const,
  hidden: false,
  isMini: false,
  origin: undefined,
}

describe('computeConnectorToolsEligibility (POO-486 U2 + U1 + U3, per-family)', () => {
  it('arms ONLY the Feishu family on a feishu-connected turn', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })
    expect(verdict).toEqual({ feishu: true, folder: false, dingtalk: false, wecom: false })
  })

  it('arms the folder family on a folder-connected turn WITHOUT feishu (U1)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: false,
      folderConnected: true,
    })
    expect(verdict).toEqual({ feishu: false, folder: true, dingtalk: false, wecom: false })
  })

  it('arms the DingTalk family on a dingtalk-connected turn (U3)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: false,
      dingtalkConnected: true,
    })
    expect(verdict).toEqual({ feishu: false, folder: false, dingtalk: true, wecom: false })
  })

  it('arms the WeCom family on a wecom-connected turn (U3)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: false,
      wecomConnected: true,
    })
    expect(verdict).toEqual({ feishu: false, folder: false, dingtalk: false, wecom: true })
  })

  it('arms several families independently when several connectors are connected', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
      folderConnected: true,
      wecomConnected: true,
    })
    expect(verdict).toEqual({ feishu: true, folder: true, dingtalk: false, wecom: true })
  })

  it('fails every family closed when NOTHING is connected', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: false,
      folderConnected: false,
      dingtalkConnected: false,
      wecomConnected: false,
    })
    expect(verdict).toEqual({ feishu: false, folder: false, dingtalk: false, wecom: false })
  })

  it('fails closed on a space drift (session bound to a space the fence no longer commits)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-2',
      feishuConnected: true,
    })
    expect(verdict).toEqual({ feishu: false, folder: false, dingtalk: false, wecom: false })
  })

  it('fails closed without a session binding at all', () => {
    expect(computeConnectorToolsEligibility({
      ...DESKTOP,
      sessionProductSpaceId: null,
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })).toEqual({ feishu: false, folder: false, dingtalk: false, wecom: false })
  })

  it('fails closed for messaging turns (the desktop matrix)', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      invocationSource: 'messaging' as never,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })
    expect(verdict).toEqual({ feishu: false, folder: false, dingtalk: false, wecom: false })
  })

  it('fails closed for hidden sessions', () => {
    const verdict = computeConnectorToolsEligibility({
      ...DESKTOP,
      hidden: true,
      sessionProductSpaceId: 'space-1',
      activeProductSpaceId: 'space-1',
      feishuConnected: true,
    })
    expect(verdict).toEqual({ feishu: false, folder: false, dingtalk: false, wecom: false })
  })
})
