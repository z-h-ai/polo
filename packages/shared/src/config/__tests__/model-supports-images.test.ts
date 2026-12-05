import { describe, expect, it } from 'bun:test'
import { modelSupportsImages, perModelImageInputOverride, spaceModelImageInputFact, type LlmConnection } from '../llm-connections.ts'

const BASE_COMPAT: LlmConnection = {
  slug: 'custom',
  name: 'Custom',
  providerType: 'pi_compat',
  authType: 'api_key_with_endpoint',
  baseUrl: 'http://localhost:8080',
  customEndpoint: { api: 'openai-completions' },
  createdAt: 1,
}

describe('modelSupportsImages — pi_compat precedence', () => {
  it('returns true when per-model supportsImages: true (override wins over connection default)', () => {
    const conn: LlmConnection = {
      ...BASE_COMPAT,
      customEndpoint: { api: 'openai-completions', supportsImages: false },
      models: [{ id: 'vision', supportsImages: true } as never],
    }
    expect(modelSupportsImages(conn, 'vision')).toBe(true)
  })

  it('returns false when per-model supportsImages: false (override wins over connection default true)', () => {
    const conn: LlmConnection = {
      ...BASE_COMPAT,
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      models: [{ id: 'text-only', supportsImages: false } as never],
    }
    expect(modelSupportsImages(conn, 'text-only')).toBe(false)
  })

  it('falls back to connection-level supportsImages when no per-model override', () => {
    const conn: LlmConnection = {
      ...BASE_COMPAT,
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      models: ['plain'],
    }
    expect(modelSupportsImages(conn, 'plain')).toBe(true)
  })

  it('returns false when neither per-model override nor connection default is set', () => {
    const conn: LlmConnection = { ...BASE_COMPAT, models: ['plain'] }
    expect(modelSupportsImages(conn, 'plain')).toBe(false)
  })

  it('returns false when the model is not in models[] (matches Pi default)', () => {
    const conn: LlmConnection = { ...BASE_COMPAT, models: ['plain'] }
    expect(modelSupportsImages(conn, 'unknown')).toBe(false)
  })

  it('returns connection default when the model is missing but connection default is true', () => {
    const conn: LlmConnection = {
      ...BASE_COMPAT,
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      models: ['plain'],
    }
    expect(modelSupportsImages(conn, 'unknown')).toBe(true)
  })
})

describe('modelSupportsImages — non-pi_compat fallthrough', () => {
  it('returns true for anthropic regardless of override (renderer does not gate built-in catalogs)', () => {
    const conn: LlmConnection = {
      slug: 'a', name: 'a', providerType: 'anthropic', authType: 'api_key',
      models: [{ id: 'claude-haiku', supportsImages: false } as never],
      createdAt: 1,
    }
    expect(modelSupportsImages(conn, 'claude-haiku')).toBe(true)
  })

  it('returns true for pi regardless of override', () => {
    const conn: LlmConnection = {
      slug: 'p', name: 'p', providerType: 'pi', authType: 'api_key',
      models: [{ id: 'gpt-x', supportsImages: false } as never],
      createdAt: 1,
    }
    expect(modelSupportsImages(conn, 'gpt-x')).toBe(true)
  })
})

// ============================================================
// POO-286: platform-gateway image-input facts for space models
// ============================================================

describe('spaceModelImageInputFact — exact and prefix matching', () => {
  it('matches exact entries', () => {
    expect(spaceModelImageInputFact('glm-5.3-flash')).toBe(true)
    expect(spaceModelImageInputFact('glm-5.3')).toBe(false)
    expect(spaceModelImageInputFact('deepseek-v4-pro')).toBe(false)
    expect(spaceModelImageInputFact('deepseek-flash')).toBe(true)
  })

  it('resolves dated variants to their family entry via the longest base- prefix', () => {
    expect(spaceModelImageInputFact('glm-5.3-flash-0203')).toBe(true)
    expect(spaceModelImageInputFact('glm-5.3-flashx-0203')).toBe(true)
    expect(spaceModelImageInputFact('glm-5.3-0301')).toBe(false)
    expect(spaceModelImageInputFact('deepseek-v4-pro-0412')).toBe(false)
  })

  it('returns undefined for unknown models', () => {
    expect(spaceModelImageInputFact('gpt-9-turbo')).toBeUndefined()
    expect(spaceModelImageInputFact('glm-6')).toBeUndefined()
  })

  it('does not treat Object.prototype names as exact fact hits', () => {
    expect(spaceModelImageInputFact('constructor')).toBeUndefined()
    expect(spaceModelImageInputFact('toString')).toBeUndefined()
    expect(spaceModelImageInputFact('__proto__')).toBeUndefined()
  })

  it('strips the pi/ prefix before matching', () => {
    expect(spaceModelImageInputFact('pi/glm-5.3')).toBe(false)
  })
})

const BASE_SPACE_CONN: LlmConnection = {
  slug: 'polo-space-ws-123',
  name: 'Polo Space',
  providerType: 'pi_compat',
  authType: 'api_key_with_endpoint',
  baseUrl: 'https://gateway.example.com/v1',
  customEndpoint: { api: 'openai-completions', supportsImages: true },
  managedBy: 'admin',
  createdAt: 1,
}

describe('modelSupportsImages — managed polo-space connections consult the fact table', () => {
  it('returns false for glm-5.3 despite connection-level supportsImages: true', () => {
    expect(modelSupportsImages(BASE_SPACE_CONN, 'glm-5.3')).toBe(false)
  })

  it('returns true for deepseek-flash', () => {
    expect(modelSupportsImages(BASE_SPACE_CONN, 'deepseek-flash')).toBe(true)
  })

  it('falls through to the connection-level default for models without a fact', () => {
    expect(modelSupportsImages(BASE_SPACE_CONN, 'unlisted-space-model')).toBe(true)
  })

  it('explicit per-model supportsImages: true beats the false fact for glm-5.3', () => {
    const conn: LlmConnection = {
      ...BASE_SPACE_CONN,
      models: [{ id: 'glm-5.3', supportsImages: true } as never],
    }
    expect(modelSupportsImages(conn, 'glm-5.3')).toBe(true)
  })

  it('explicit per-model supportsImages: false still wins for deepseek-flash', () => {
    const conn: LlmConnection = {
      ...BASE_SPACE_CONN,
      models: [{ id: 'deepseek-flash', supportsImages: false } as never],
    }
    expect(modelSupportsImages(conn, 'deepseek-flash')).toBe(false)
  })

  it('user-built pi_compat connections are never affected by the fact table', () => {
    const conn: LlmConnection = { ...BASE_SPACE_CONN, managedBy: undefined }
    expect(modelSupportsImages(conn, 'glm-5.3')).toBe(true)
  })

  it('admin connections with a non polo-space- slug are not affected', () => {
    const conn: LlmConnection = { ...BASE_SPACE_CONN, slug: 'team-gateway' }
    expect(modelSupportsImages(conn, 'glm-5.3')).toBe(true)
  })
})

describe('perModelImageInputOverride — Pi propagation boolean', () => {
  it('returns the fact for managed space models without a stored override', () => {
    expect(perModelImageInputOverride(BASE_SPACE_CONN, 'glm-5.3')).toBe(false)
    expect(perModelImageInputOverride(BASE_SPACE_CONN, 'deepseek-flash')).toBe(true)
  })

  it('returns undefined (no explicit override) for unknown models and user connections', () => {
    expect(perModelImageInputOverride(BASE_SPACE_CONN, 'unlisted-space-model')).toBeUndefined()
    expect(perModelImageInputOverride({ ...BASE_SPACE_CONN, managedBy: undefined }, 'glm-5.3')).toBeUndefined()
  })

  it('mirrors modelSupportsImages conclusions across override/fact/connection-level layers', () => {
    const connections: LlmConnection[] = [
      BASE_SPACE_CONN,
      { ...BASE_SPACE_CONN, managedBy: undefined },
      { ...BASE_SPACE_CONN, customEndpoint: { api: 'openai-completions' } },
      { ...BASE_SPACE_CONN, models: [{ id: 'glm-5.3', supportsImages: true } as never] },
    ]
    for (const conn of connections) {
      for (const model of ['glm-5.3', 'deepseek-flash', 'unlisted-space-model']) {
        const override = perModelImageInputOverride(conn, model)
        if (override === undefined) continue // caller falls back to connection-level — Pi does too
        expect(modelSupportsImages(conn, model)).toBe(override)
      }
    }
  })
})
