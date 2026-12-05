import { describe, expect, it } from 'bun:test'
import { desktopManagedConnection, type DesktopManagedDescriptor } from '../desktop-managed.ts'

const CAPABILITY = 'c'.repeat(64)

function descriptor(overrides: Partial<DesktopManagedDescriptor> = {}): DesktopManagedDescriptor {
  return {
    version: 1,
    leaseId: 'lease-1',
    execution: { threadId: 'thread-1', configurationScopeId: 'scope-1', ownerPid: 1234, ownerBirth: '2026-12-04T00:00:00Z', ownerLease: 'owner-lease-1' },
    owner: { computeSource: 'desktop-managed', accountId: 'acc-1', productSpaceId: 'space-1', adminOrigin: 'https://admin.example.com' },
    spaceName: 'My Space',
    spaceKind: 'personal',
    model: 'deepseek-flash',
    allowedModels: ['deepseek-flash', 'glm-5.3-flash'],
    proxyUrl: 'http://127.0.0.1:8642/v1',
    capability: CAPABILITY,
    ...overrides,
  }
}

describe('desktopManagedConnection', () => {
  it('enables image input at the connection level (POO-286: managed-space chat models are multimodal)', () => {
    const conn = desktopManagedConnection(descriptor())
    expect(conn.customEndpoint?.api).toBe('openai-completions')
    expect(conn.customEndpoint?.supportsImages).toBe(true)
  })

  it('keeps string model entries so the connection-level default decides image support', () => {
    const conn = desktopManagedConnection(descriptor())
    expect(conn.models?.every(m => typeof m === 'string')).toBe(true)
  })

  it('keeps managed route identity fields intact', () => {
    const conn = desktopManagedConnection(descriptor())
    expect(conn.slug).toBe('polo-space-space-1')
    expect(conn.managedBy).toBe('admin')
    expect(conn.providerType).toBe('pi')
    expect(conn.baseUrl).toBe('http://127.0.0.1:8642/v1')
    expect(conn.defaultModel).toBe('deepseek-flash')
  })

  describe('POLO_MANAGED_DESCRIPTOR_REJECTED', () => {
    it('rejects non-http protocol', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'https://127.0.0.1:8642/v1' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects non-loopback host', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'http://0.0.0.0:8642/v1' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects missing port', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'http://127.0.0.1/v1' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects wrong pathname', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'http://127.0.0.1:8642/v2' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects credentials in URL', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'http://user:pass@127.0.0.1:8642/v1' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects query string', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'http://127.0.0.1:8642/v1?x=1' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects fragment', () => {
      expect(() => desktopManagedConnection(descriptor({ proxyUrl: 'http://127.0.0.1:8642/v1#frag' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects unknown descriptor version', () => {
      expect(() => desktopManagedConnection(descriptor({ version: 2 as never }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects model outside allowedModels', () => {
      expect(() => desktopManagedConnection(descriptor({ model: 'gpt-x' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })

    it('rejects missing or short capability', () => {
      expect(() => desktopManagedConnection(descriptor({ capability: '' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
      expect(() => desktopManagedConnection(descriptor({ capability: 'short' }))).toThrow('POLO_MANAGED_DESCRIPTOR_REJECTED')
    })
  })
})
