import { describe, expect, test } from 'bun:test'
import { AppAiQuerySchema, AppImageQuerySchema } from '../app-runtime'
import { billingRequestAdmissionSchema, billingUsageSchema } from '../../admin/billing-runtime-contract'

const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG_B64}`
const UUID1 = '11111111-1111-4111-8111-111111111111'
const UUID2 = '22222222-2222-4222-8222-222222222222'
const UUID3 = '33333333-3333-4333-8333-333333333333'

describe('POO-250: AppAiQuerySchema images & AppImageQuerySchema', () => {
  test('AppAiQuerySchema accepts 1-8 inline images and rejects invalid/oversized/external URLs', () => {
    const base = { runId: UUID1, requestId: UUID2, prompt: 'describe this', timeoutMs: 60_000 }
    expect(AppAiQuerySchema.safeParse({ ...base, images: [PNG_DATA_URL] }).success).toBe(true)
    expect(AppAiQuerySchema.safeParse({ ...base, images: Array(8).fill(PNG_DATA_URL) }).success).toBe(true)
    expect(AppAiQuerySchema.safeParse({ ...base, images: [] }).success).toBe(false)
    expect(AppAiQuerySchema.safeParse({ ...base, images: Array(9).fill(PNG_DATA_URL) }).success).toBe(false)
    expect(AppAiQuerySchema.safeParse({ ...base, images: ['https://example.com/a.png'] }).success).toBe(false)
    expect(AppAiQuerySchema.safeParse({ ...base, images: ['data:image/gif;base64,R0lGODlh'] }).success).toBe(false)

    // >4 MiB single image rejected
    const over4MiB = `data:image/png;base64,${Buffer.alloc(4 * 1024 * 1024 + 1, 1).toString('base64')}`
    expect(AppAiQuerySchema.safeParse({ ...base, images: [over4MiB] }).success).toBe(false)

    // 6 images of 3.5 MiB = 21 MiB <= 22 MiB accepted; 6 images of 3.8 MiB = 22.8 MiB > 22 MiB rejected
    const img35 = `data:image/jpeg;base64,${Buffer.alloc(3_670_016, 1).toString('base64')}`
    const img38 = `data:image/jpeg;base64,${Buffer.alloc(3_984_588, 1).toString('base64')}`
    expect(AppAiQuerySchema.safeParse({ ...base, images: Array(6).fill(img35) }).success).toBe(true)
    expect(AppAiQuerySchema.safeParse({ ...base, images: Array(6).fill(img38) }).success).toBe(false)
  })

  test('AppImageQuerySchema validates prompt, model, size, n, referenceImages, outputDir, and rejects unknown keys', () => {
    const base = { runId: UUID1, requestId: UUID2, prompt: 'A cat in watercolor' }
    expect(AppImageQuerySchema.safeParse(base).success).toBe(true)
    expect(AppImageQuerySchema.safeParse({
      ...base,
      model: 'doubao-seedream-5-5-261028',
      size: '1024x1024',
      n: 4,
      referenceImages: [PNG_DATA_URL],
      outputDir: 'a/b/c/d/e/f/g/',
    }).success).toBe(true)

    // Invalid prompt
    expect(AppImageQuerySchema.safeParse({ ...base, prompt: '' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, prompt: '   ' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, prompt: 'a'.repeat(8001) }).success).toBe(false)

    // Invalid size / n / model
    expect(AppImageQuerySchema.safeParse({ ...base, size: '64x64' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, size: '4097x1024' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, size: '1024*1024' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, n: 0 }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, n: 5 }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, model: 'BAD MODEL' }).success).toBe(false)

    // Invalid referenceImages (sandbox relative path, empty array, external URL, >4) / outputDir (>7 segments or >450 chars) / unknown key
    expect(AppImageQuerySchema.safeParse({ ...base, referenceImages: [] }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, referenceImages: ['assets/ref.png'] }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, referenceImages: ['https://evil.example/a.png'] }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, referenceImages: ['../secret.png'] }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, referenceImages: Array(5).fill(PNG_DATA_URL) }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, outputDir: '../escape' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, outputDir: '.hidden' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, outputDir: 'a/b/c/d/e/f/g/h' }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, outputDir: ['a'.repeat(120), 'b'.repeat(120), 'c'.repeat(120), 'd'.repeat(90)].join('/') }).success).toBe(false)
    expect(AppImageQuerySchema.safeParse({ ...base, payer: 'enterprise' }).success).toBe(false)
  })

  test('billing runtime contracts accept image requestBounds and image requestKind', () => {
    expect(billingRequestAdmissionSchema.safeParse({
      productSpaceId: UUID1,
      requestId: UUID2,
      model: 'doubao-seedream-5-5-261028',
      hostRequestId: `host-${UUID3}`,
      transportBaseUrl: 'https://relay.example/v1',
      credentialFingerprint: 'a'.repeat(64),
      requestBounds: { kind: 'image', imageCount: 2, bodySha256: 'b'.repeat(64) },
    }).success).toBe(true)

    expect(billingUsageSchema.safeParse({
      productSpaceId: UUID1,
      runId: UUID2,
      requestId: UUID3,
      inputTokens: 0,
      outputTokens: 0,
      outputDisposition: 'usable',
      requestKind: 'image',
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'req-1', responseStatus: 200 },
      provenance: 'provider_final',
    }).success).toBe(true)
  })
})
