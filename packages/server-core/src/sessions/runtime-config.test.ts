import { describe, expect, it } from 'bun:test'
import type { LlmConnection } from '@polo-ai/shared/config'
import type { FileAttachment } from '@polo-ai/shared/protocol'
import { buildBackendRuntimeSignature, filterAttachmentsForModelInput } from './runtime-config'

const baseCompat: LlmConnection = {
  slug: 'local',
  name: 'Local',
  providerType: 'pi_compat',
  authType: 'none',
  createdAt: 1,
  baseUrl: 'http://127.0.0.1:1234/v1',
  defaultModel: 'gemma',
  piAuthProvider: 'openai',
  customEndpoint: { api: 'openai-completions', supportsImages: true },
  models: [{ id: 'gemma', supportsImages: true } as never],
}

function sig(connection: LlmConnection) {
  return buildBackendRuntimeSignature({
    connection,
    provider: 'pi',
    authType: 'api_key',
    resolvedModel: 'gemma',
  })
}

const imageAttachment: FileAttachment = {
  type: 'image',
  path: '/tmp/image.png',
  name: 'image.png',
  mimeType: 'image/png',
  size: 123,
  base64: 'abc',
}

const textAttachment: FileAttachment = {
  type: 'text',
  path: '/tmp/note.txt',
  name: 'note.txt',
  mimeType: 'text/plain',
  size: 12,
  text: 'hello',
}

describe('buildBackendRuntimeSignature', () => {
  it('changes when a custom endpoint model image override changes', () => {
    const enabled = sig(baseCompat)
    const disabled = sig({
      ...baseCompat,
      models: [{ id: 'gemma', supportsImages: false } as never],
    })

    expect(disabled).not.toBe(enabled)
  })

  it('changes when only a model thinkingFamily changes (review L1)', () => {
    const detected = sig({
      ...baseCompat,
      models: [{ id: 'gemma', supportsImages: true } as never],
    })
    const explicitFamily = sig({
      ...baseCompat,
      models: [{ id: 'gemma', supportsImages: true, thinkingFamily: 'deepseek' } as never],
    })
    const otherFamily = sig({
      ...baseCompat,
      models: [{ id: 'gemma', supportsImages: true, thinkingFamily: 'glm' } as never],
    })

    expect(explicitFamily).not.toBe(detected)
    expect(otherFamily).not.toBe(explicitFamily)
  })

  it('ignores non-runtime metadata such as lastUsedAt', () => {
    expect(sig({ ...baseCompat, lastUsedAt: 1 })).toBe(sig({ ...baseCompat, lastUsedAt: 2 }))
  })
})

describe('filterAttachmentsForModelInput', () => {
  it('omits images for pi_compat text-only models while preserving other attachments', () => {
    const result = filterAttachmentsForModelInput(
      [imageAttachment, textAttachment],
      { ...baseCompat, models: [{ id: 'gemma', supportsImages: false } as never] },
      'gemma',
    )

    expect(result.omittedImages.map(a => a.name)).toEqual(['image.png'])
    expect(result.attachments?.map(a => a.name)).toEqual(['note.txt'])
  })

  it('keeps images when the per-model override enables images', () => {
    const result = filterAttachmentsForModelInput([imageAttachment], baseCompat, 'gemma')

    expect(result.omittedImages).toHaveLength(0)
    expect(result.attachments).toEqual([imageAttachment])
  })

  it('treats explicit supportsImages=false as overriding endpoint-level true', () => {
    const result = filterAttachmentsForModelInput(
      [imageAttachment],
      { ...baseCompat, customEndpoint: { api: 'openai-completions', supportsImages: true }, models: [{ id: 'gemma', supportsImages: false } as never] },
      'gemma',
    )

    expect(result.omittedImages).toEqual([imageAttachment])
    expect(result.attachments).toBeUndefined()
  })

  it('omits images for glm-5.3 on a managed polo-space connection (gateway fact)', () => {
    const spaceConn: LlmConnection = {
      slug: 'polo-space-ws-123',
      name: 'Polo Space',
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: 'https://gateway.example.com/v1',
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      managedBy: 'admin',
      models: ['glm-5.3', 'deepseek-flash'],
      createdAt: 1,
    }
    const omitted = filterAttachmentsForModelInput([imageAttachment], spaceConn, 'glm-5.3')
    expect(omitted.omittedImages).toEqual([imageAttachment])
    expect(omitted.attachments).toBeUndefined()

    const kept = filterAttachmentsForModelInput([imageAttachment], spaceConn, 'deepseek-flash')
    expect(kept.omittedImages).toHaveLength(0)
    expect(kept.attachments).toEqual([imageAttachment])
  })
})

describe('buildBackendRuntimeSignature — managed polo-space image facts (POO-286)', () => {
  it('propagates the gateway fact as the per-model supportsImages Pi receives', () => {
    const spaceConn: LlmConnection = {
      slug: 'polo-space-ws-123',
      name: 'Polo Space',
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: 'https://gateway.example.com/v1',
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      managedBy: 'admin',
      models: ['glm-5.3', 'deepseek-flash'],
      createdAt: 1,
    }

    const shape = JSON.parse(sig(spaceConn)).connection
    expect(shape.models).toEqual([
      { id: 'deepseek-flash', supportsImages: true },
      { id: 'glm-5.3', supportsImages: false },
    ])
  })

  it('does not attach fact-derived supportsImages for user-built pi_compat connections', () => {
    const userConn: LlmConnection = {
      slug: 'my-gateway',
      name: 'My Gateway',
      providerType: 'pi_compat',
      authType: 'api_key_with_endpoint',
      baseUrl: 'https://elsewhere.example.com/v1',
      customEndpoint: { api: 'openai-completions', supportsImages: true },
      models: ['glm-5.3'],
      createdAt: 1,
    }

    const shape = JSON.parse(sig(userConn)).connection
    expect(shape.models).toEqual([{ id: 'glm-5.3' }])
  })
})
