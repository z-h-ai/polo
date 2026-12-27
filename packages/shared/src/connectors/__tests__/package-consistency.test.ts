import { describe, expect, it } from 'bun:test'
import {
  CONNECTOR_DINGTALK_TOOL_NAME_SET,
  CONNECTOR_FEISHU_TOOL_NAME_SET,
  CONNECTOR_TOOL_NAMES,
  CONNECTOR_WECOM_TOOL_NAME_SET,
} from '@polo-ai/session-tools-core'
import { getConnectorPackage, type ConnectorAuthFlow } from '../package'
import { CONNECTOR_PACKAGES, RECOMMENDED_CONNECTOR_IDS } from '../packages'
import type { ConnectorId } from '../types'

/**
 * POO-512/513 U1 — the package declarations must never drift from the tools
 * session-tools-core actually registers: every package's tool list is the
 * corresponding family's tool-name set EXACTLY (both directions), and every
 * auth.flow is one of the declared flows with exactly one implementation.
 */
describe('connector package consistency', () => {
  const BY_ID = new Map(CONNECTOR_PACKAGES.map(pkg => [pkg.id, pkg]))
  const FAMILY_TOOL_SETS: Record<ConnectorId, ReadonlySet<string>> = {
    feishu: CONNECTOR_FEISHU_TOOL_NAME_SET,
    wecom: CONNECTOR_WECOM_TOOL_NAME_SET,
    dingtalk: CONNECTOR_DINGTALK_TOOL_NAME_SET,
    wechat: new Set(),
  }

  it('declares exactly the four built-in bundles', () => {
    expect(CONNECTOR_PACKAGES.map(pkg => pkg.id)).toEqual(['feishu', 'wecom', 'wechat', 'dingtalk'])
  })

  it('matches each package tools with the session-tools-core family set, item by item', () => {
    for (const pkg of CONNECTOR_PACKAGES) {
      const declared = pkg.components.tools
      const registered = FAMILY_TOOL_SETS[pkg.id] ?? new Set<string>()
      expect(new Set(declared).size).toBe(declared.length)
      expect([...declared].sort()).toEqual([...registered].sort())
    }
  })

  it('covers every session connector tool exactly once across packages', () => {
    const union = CONNECTOR_PACKAGES.flatMap(pkg => [...pkg.components.tools]).sort()
    expect(union).toEqual([...CONNECTOR_TOOL_NAMES].sort())
  })

  it('keeps capabilities and components consistent', () => {
    for (const pkg of CONNECTOR_PACKAGES) {
      expect(pkg.components.tools.length > 0).toBe(pkg.capabilities.data)
      expect(pkg.components.messaging !== undefined).toBe(pkg.capabilities.messaging)
    }
  })

  it('uses only declared auth flows, each implemented by exactly one package', () => {
    const DECLARED_FLOWS: ConnectorAuthFlow[] = [
      'lark-cli-device',
      'dws-device-admin',
      'wecom-qr-or-credentials',
      'wechat-qr-gateway',
    ]
    const used = CONNECTOR_PACKAGES.map(pkg => pkg.auth.flow)
    for (const flow of used) expect(DECLARED_FLOWS).toContain(flow)
    expect(new Set(used).size).toBe(DECLARED_FLOWS.length)
  })

  it('recommends exactly the four built-ins, and every package agrees', () => {
    expect(RECOMMENDED_CONNECTOR_IDS).toEqual(['feishu', 'wecom', 'wechat', 'dingtalk'])
    for (const pkg of CONNECTOR_PACKAGES) expect(pkg.recommended).toBe(RECOMMENDED_CONNECTOR_IDS.includes(pkg.id))
  })

  it('pins the per-package stage values (capabilities / flow / admin / messaging surface)', () => {
    expect(BY_ID.get('feishu')).toMatchObject({
      capabilities: { data: true, messaging: true },
      auth: { flow: 'lark-cli-device', requiresAdmin: false },
    })
    // POO-516 V11: wecom carries the messaging channel now (data + messaging).
    expect(BY_ID.get('wecom')).toMatchObject({
      capabilities: { data: true, messaging: true },
      auth: { flow: 'wecom-qr-or-credentials', requiresAdmin: false },
    })
    expect(BY_ID.get('wechat')).toMatchObject({
      capabilities: { data: false, messaging: true },
      auth: { flow: 'wechat-qr-gateway', requiresAdmin: false },
    })
    expect(BY_ID.get('dingtalk')).toMatchObject({
      capabilities: { data: true, messaging: false },
      auth: { flow: 'dws-device-admin', requiresAdmin: true },
    })
    // feishu: welcome once after connect, no first-message hint.
    expect(BY_ID.get('feishu')?.components.messaging?.firstMessageHint).toBe(false)
    expect(BY_ID.get('feishu')?.components.messaging?.welcome).toBeTypeOf('string')
    expect(BY_ID.get('feishu')?.components.messaging?.platform).toBe('lark')
    // wechat: the owner speaks first (Polo cannot), so hint yes, welcome never.
    expect(BY_ID.get('wechat')?.components.messaging?.firstMessageHint).toBe(true)
    expect(BY_ID.get('wechat')?.components.messaging?.welcome).toBeUndefined()
    expect(BY_ID.get('wechat')?.components.messaging?.platform).toBe('wechat')
    // POO-516 V11: wecom's messaging channel is declared (owner speaks first).
    expect(BY_ID.get('wecom')?.components.messaging).toMatchObject({ platform: 'wecom', firstMessageHint: true })
    // dingtalk: still no messaging channel at all.
    expect(BY_ID.get('dingtalk')?.components.messaging).toBeUndefined()
  })

  it('carries non-empty fixed replies on every messaging component (zh-Hans literals)', () => {
    for (const pkg of CONNECTOR_PACKAGES) {
      const messaging = pkg.components.messaging
      if (!messaging) continue
      for (const text of Object.values(messaging.copy)) {
        expect(typeof text === 'string' && text.length > 0).toBe(true)
      }
    }
  })

  it('resolves packages by id and rejects foreign ids', () => {
    expect(getConnectorPackage('feishu')?.id).toBe('feishu')
    expect(getConnectorPackage('dingtalk')?.auth.flow).toBe('dws-device-admin')
    expect(getConnectorPackage('not-a-connector')).toBeUndefined()
  })
})
