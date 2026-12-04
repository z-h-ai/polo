import { describe, expect, it } from 'bun:test'
import { StoredConfigSchema } from '../validators'

describe('StoredConfigSchema tabBrowser.paymentCenterPartitions (POO-259)', () => {
  const baseConfig = {
    workspaces: [],
    activeWorkspaceId: null,
    activeSessionId: null,
  }

  it('allows omitting tabBrowser.paymentCenterPartitions', () => {
    const result = StoredConfigSchema.safeParse({
      ...baseConfig,
      tabBrowser: { installedApps: [] },
    })
    expect(result.success).toBe(true)
  })

  it('accepts a valid Record<accountId, string[]> partition index', () => {
    const result = StoredConfigSchema.safeParse({
      ...baseConfig,
      tabBrowser: {
        installedApps: [],
        paymentCenterPartitions: {
          'account-a': ['persist:payment-center-0123456789abcdef0123456789abcdef'],
          'account-b': [],
        },
      },
    })
    expect(result.success).toBe(true)
  })

  it('rejects malformed paymentCenterPartitions entries', () => {
    const result = StoredConfigSchema.safeParse({
      ...baseConfig,
      tabBrowser: {
        installedApps: [],
        paymentCenterPartitions: {
          'account-a': 'not-an-array',
        },
      },
    })
    expect(result.success).toBe(false)
  })
})
