import { afterEach, describe, expect, test } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  AppSdkImageError, AppSdkImageService, clampSeedreamImageSize, DEFAULT_IMAGE_MODEL, detectImageDimensions,
  executeImageHttpRequest, isSafeRemoteImageUrl, SEEDREAM_MIN_AREA, type ImageGenerateDispatcher, type ImageHttpFetch,
} from '../app-sdk-image'
import { AppSdkStorage } from '../app-sdk-storage'

const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_BYTES = Buffer.from(ONE_PIXEL_PNG_B64, 'base64')

const dirs: string[] = []
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }) })
function makeStorage() {
  const dir = mkdtempSync(join(tmpdir(), 'polo-sdk-image-'))
  dirs.push(dir)
  const root = join(realpathSync(dir), 'sdk-storage')
  return { root, storage: new AppSdkStorage({ root }) }
}

describe('POO-250: app-sdk-image', () => {
  test('executeImageHttpRequest sends OpenAI images/generations payload, enforces openModels, and never retries', async () => {
    const requests: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = []
    const mockFetch: ImageHttpFetch = async (url, init) => {
      const headers = new Headers(init.headers)
      requests.push({ url, body: JSON.parse(String(init.body)), auth: headers.get('authorization') })
      return new Response(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG_B64 }] }), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'newapi-img-1' },
      })
    }

    // Model not in openModels fails before fetch with model_not_allowed.
    const refused = await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      model: 'forbidden-model',
      prompt: 'a cat',
      openModels: [DEFAULT_IMAGE_MODEL],
      fetch: mockFetch,
    })
    expect(refused).toMatchObject({ status: 'failed', errorCode: 'model_not_allowed' })
    expect(requests).toHaveLength(0)

    // Default model allowed and request body matches contract.
    const ok = await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      size: '1024x1024',
      n: 2,
      referenceImages: [`data:image/png;base64,${ONE_PIXEL_PNG_B64}`],
      apiKey: 'secret-token',
      openModels: [DEFAULT_IMAGE_MODEL],
      fetch: mockFetch,
    })
    expect(ok).toMatchObject({
      status: 'completed',
      model: DEFAULT_IMAGE_MODEL,
      images: [{ b64Json: ONE_PIXEL_PNG_B64 }],
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'newapi-img-1', responseStatus: 200 },
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]).toEqual({
      url: 'https://relay.example/v1/images/generations',
      auth: 'Bearer secret-token',
      body: {
        model: DEFAULT_IMAGE_MODEL,
        prompt: 'a cat',
        n: 2,
        size: '1024x1024',
        response_format: 'b64_json',
        image: [`data:image/png;base64,${ONE_PIXEL_PNG_B64}`],
      },
    })

    // 500 error is never retried.
    let failCount = 0
    const failed = await executeImageHttpRequest({
      baseUrl: 'https://relay.example',
      prompt: 'a cat',
      fetch: async () => { failCount++; return new Response('err', { status: 500 }) },
    })
    expect(failed).toMatchObject({ status: 'failed', errorCode: 'image_failed' })
    expect(failCount).toBe(1)
  })

  test('AppSdkImageService.generate resolves referenceImagePaths from sandbox, decodes b64 to disk, and returns metadata', async () => {
    const { root, storage } = makeStorage()
    await storage.writeBytes('refs/source.png', PNG_BYTES)
    const seenInputs: any[] = []
    const reqId = crypto.randomUUID()
    const dispatch: ImageGenerateDispatcher = async input => {
      seenInputs.push(input)
      return {
        requestId: reqId,
        images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
        settlement: 'confirmed',
      }
    }
    const service = new AppSdkImageService()
    const result = await service.generate(
      { prompt: 'remix this', size: '1024x1024', referenceImagePaths: ['refs/source.png'], outputDir: 'art/' },
      { storage, dispatch, signal: new AbortController().signal },
    )
    expect(seenInputs).toHaveLength(1)
    expect(seenInputs[0].referenceImages).toEqual([`data:image/png;base64,${ONE_PIXEL_PNG_B64}`])
    expect(result).toEqual({
      path: `art/img-${reqId}.png`,
      mimeType: 'image/png',
      bytes: PNG_BYTES.byteLength,
      width: 1,
      height: 1,
      requestId: reqId,
      settlement: 'confirmed',
    })
    const diskPath = join(root, 'art', `img-${reqId}.png`)
    expect(existsSync(diskPath)).toBe(true)
    expect(readFileSync(diskPath).equals(PNG_BYTES)).toBe(true)
  })

  test('AppSdkImageService.batch enforces concurrency <= 3, isolates partial failures without retry, and honors signal abort', async () => {
    const { storage } = makeStorage()
    let active = 0
    let peak = 0
    const attempts = new Map<string, number>()
    const dispatch: ImageGenerateDispatcher = async input => {
      active++
      peak = Math.max(peak, active)
      attempts.set(input.prompt, (attempts.get(input.prompt) ?? 0) + 1)
      await Bun.sleep(10)
      active--
      if (input.prompt === 'fail-me') throw new AppSdkImageError('image_failed', 'provider boom')
      return {
        requestId: crypto.randomUUID(),
        images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
        settlement: 'confirmed',
      }
    }
    const service = new AppSdkImageService()
    const batch = await service.batch(
      {
        items: [
          { prompt: 'p1' }, { prompt: 'p2' }, { prompt: 'fail-me' },
          { prompt: 'p4' }, { prompt: 'p5' }, { prompt: 'p6' },
        ],
      },
      { storage, dispatch, signal: new AbortController().signal },
    )
    expect(peak).toBeLessThanOrEqual(3)
    expect(peak).toBeGreaterThanOrEqual(2)
    expect(batch.results).toHaveLength(6)
    expect(batch.results[2]).toEqual({ index: 2, ok: false, code: 'image_failed' })
    expect(batch.results.filter(r => r.ok)).toHaveLength(5)
    expect(batch.settlement).toBe('confirmed')
    // No retries for failed item.
    expect(attempts.get('fail-me')).toBe(1)

    // Mid-batch abort marks unstarted items as request_cancelled.
    const controller = new AbortController()
    let started = 0
    const cancelDispatch: ImageGenerateDispatcher = async (_input, sig) => {
      started++
      if (started === 1) controller.abort()
      if (sig.aborted) throw new AppSdkImageError('request_cancelled', 'aborted')
      return { requestId: crypto.randomUUID(), images: [{ b64Json: ONE_PIXEL_PNG_B64 }], settlement: 'confirmed' }
    }
    const aborted = await new AppSdkImageService({ concurrency: 1 }).batch(
      { items: [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }] },
      { storage, dispatch: cancelDispatch, signal: controller.signal },
    )
    expect(aborted.results.every(r => !r.ok && r.code === 'request_cancelled')).toBe(true)
    expect(started).toBe(1)
  })

  test('detectImageDimensions reads PNG header dimensions', () => {
    expect(detectImageDimensions(PNG_BYTES, 'image/png')).toEqual({ width: 1, height: 1 })
  })

  test('outputDir rejects 8 segments or >450 chars; n > 1 writes all images and returns allImages', async () => {
    const { root, storage } = makeStorage()
    const service = new AppSdkImageService()
    const reqId = crypto.randomUUID()
    const dispatch: ImageGenerateDispatcher = async () => ({
      requestId: reqId,
      images: [{ b64Json: ONE_PIXEL_PNG_B64 }, { b64Json: ONE_PIXEL_PNG_B64 }],
      settlement: 'confirmed',
    })
    // 8 segments and >450 chars rejected before dispatch
    await expect(service.generate(
      { prompt: 'a cat', outputDir: 'a/b/c/d/e/f/g/h' },
      { storage, dispatch, signal: new AbortController().signal },
    )).rejects.toMatchObject({ code: 'image_invalid_input' })
    await expect(service.generate(
      { prompt: 'a cat', outputDir: ['a'.repeat(120), 'b'.repeat(120), 'c'.repeat(120), 'd'.repeat(90)].join('/') },
      { storage, dispatch, signal: new AbortController().signal },
    )).rejects.toMatchObject({ code: 'image_invalid_input' })

    // n > 1 writes both files and returns allImages (no orphan files)
    const multi = await service.generate(
      { prompt: 'two cats', n: 2, outputDir: 'a/b/c/d/e/f/g' },
      { storage, dispatch, signal: new AbortController().signal },
    )
    expect(multi.path).toBe(`a/b/c/d/e/f/g/img-${reqId}-1.png`)
    expect(multi.allImages).toEqual([
      { path: `a/b/c/d/e/f/g/img-${reqId}-1.png`, mimeType: 'image/png', bytes: PNG_BYTES.byteLength, width: 1, height: 1 },
      { path: `a/b/c/d/e/f/g/img-${reqId}-2.png`, mimeType: 'image/png', bytes: PNG_BYTES.byteLength, width: 1, height: 1 },
    ])
    expect(existsSync(join(root, 'a/b/c/d/e/f/g', `img-${reqId}-1.png`))).toBe(true)
    expect(existsSync(join(root, 'a/b/c/d/e/f/g', `img-${reqId}-2.png`))).toBe(true)
  })

  test('AppSdkImageService.generate rejects non-image magic bytes with image_failed without writing to disk', async () => {
    const { root, storage } = makeStorage()
    const service = new AppSdkImageService()
    const fakeB64 = Buffer.from('not-an-image-at-all', 'utf8').toString('base64')
    const gifB64 = Buffer.from('GIF89a\x01\x00\x01\x00', 'binary').toString('base64')
    for (const bad of [fakeB64, gifB64]) {
      await expect(service.generate(
        { prompt: 'bad bytes', outputDir: 'badout' },
        {
          storage,
          dispatch: async () => ({
            requestId: crypto.randomUUID(),
            images: [{ b64Json: bad, mimeType: 'image/png' }],
            settlement: 'confirmed',
          }),
          signal: new AbortController().signal,
        },
      )).rejects.toMatchObject({ code: 'image_failed' })
    }
    expect(existsSync(join(root, 'badout'))).toBe(false)
  })

  test('aggregateBatchSettlement returns unknown when any failed item is metering_unconfirmed, host_timed_out, or image_timeout', async () => {
    const { storage } = makeStorage()
    const service = new AppSdkImageService({ concurrency: 2 })
    for (const uncertainCode of ['metering_unconfirmed', 'host_timed_out', 'image_timeout'] as const) {
      // Mixed confirmed + uncertain failure -> unknown
      const mixed = await service.batch(
        { items: [{ prompt: 'ok' }, { prompt: 'uncertain' }] },
        {
          storage,
          dispatch: async input => {
            if (input.prompt === 'uncertain') throw new AppSdkImageError(uncertainCode, 'uncertain')
            return { requestId: crypto.randomUUID(), images: [{ b64Json: ONE_PIXEL_PNG_B64 }], settlement: 'confirmed' }
          },
          signal: new AbortController().signal,
        },
      )
      expect(mixed.settlement).toBe('unknown')

      // All failed including uncertain -> unknown (never masked as no_charge)
      const allFailed = await service.batch(
        { items: [{ prompt: 'uncertain' }] },
        {
          storage,
          dispatch: async () => { throw new AppSdkImageError(uncertainCode, 'uncertain') },
          signal: new AbortController().signal,
        },
      )
      expect(allFailed.settlement).toBe('unknown')
    }
  })

  test('executeImageHttpRequest downloads safe upstream url without Authorization and fails safely on unsafe/broken urls', async () => {
    // URL safety guard checks
    expect(isSafeRemoteImageUrl('https://cdn.example.com/signed.png?sig=1')).toBe(true)
    expect(isSafeRemoteImageUrl('http://cdn.example.com/signed.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://user:pass@cdn.example.com/signed.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://localhost/a.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://127.0.0.1/a.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://10.0.0.1/a.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://169.254.169.254/latest/meta-data')).toBe(false)
    expect(isSafeRemoteImageUrl('https://192.168.1.5/a.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://[::1]/a.png')).toBe(false)
    expect(isSafeRemoteImageUrl('https://[::ffff:127.0.0.1]/a.png')).toBe(false)

    // Safe URL with 1 redirect downloads PNG and NEVER sends Authorization header
    const calls: Array<{ url: string; auth: string | null; redirect: string | undefined }> = []
    const ok = await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a sunset',
      apiKey: 'super-secret-key',
      fetch: async (url, init) => {
        const headers = new Headers(init.headers)
        calls.push({ url, auth: headers.get('authorization'), redirect: init.redirect })
        if (url === 'https://relay.example/v1/images/generations') {
          return new Response(JSON.stringify({ data: [{ url: 'https://cdn.example.com/img-1' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'url-req-1' },
          })
        }
        if (url === 'https://cdn.example.com/img-1') {
          return new Response(null, { status: 302, headers: { location: 'https://storage.example.com/final.png' } })
        }
        return new Response(PNG_BYTES, { status: 200, headers: { 'content-type': 'image/png' } })
      },
    })
    expect(ok).toMatchObject({
      status: 'completed',
      images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }],
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'url-req-1', responseStatus: 200 },
    })
    expect(calls[0]).toEqual({ url: 'https://relay.example/v1/images/generations', auth: 'Bearer super-secret-key', redirect: 'error' })
    expect(calls[1]).toEqual({ url: 'https://cdn.example.com/img-1', auth: null, redirect: 'manual' })
    expect(calls[2]).toEqual({ url: 'https://storage.example.com/final.png', auth: null, redirect: 'manual' })

    // Unsafe URL / redirect to private IP / non-image bytes / download 500 -> status: 'failed' (NEVER 'no_output')
    for (const scenario of [
      { url: 'https://127.0.0.1/secret.png', body: PNG_BYTES },
      { url: 'http://cdn.example.com/plain.png', body: PNG_BYTES },
      { url: 'https://cdn.example.com/not-image', body: Buffer.from('hello world') },
      { url: 'https://cdn.example.com/fail-500', status: 500, body: Buffer.from('err') },
      { url: 'https://cdn.example.com/redirect-private', redirectTo: 'https://169.254.169.254/latest' },
    ]) {
      const res = await executeImageHttpRequest({
        baseUrl: 'https://relay.example/v1',
        prompt: 'a sunset',
        fetch: async url => {
          if (url === 'https://relay.example/v1/images/generations') {
            return new Response(JSON.stringify({ data: [{ url: scenario.url }] }), {
              status: 200,
              headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'url-fail-1' },
            })
          }
          if (scenario.redirectTo) {
            return new Response(null, { status: 302, headers: { location: scenario.redirectTo } })
          }
          return new Response(scenario.body ?? null, { status: scenario.status ?? 200 })
        },
      })
      expect(res.status).toBe('failed')
      expect(res.errorCode).toBe('image_failed')
      expect(res.providerObservation?.providerRequestId).toBe('url-fail-1')
    }
  })

  test('POO-252: seedream sizes below the upstream minimum area are scaled up deterministically before dispatch', () => {
    const seedream = 'doubao-seedream-5-5-261028'
    // 512x512 (262144 px) scales to the smallest /16 square meeting 921600 px: 960x960.
    expect(clampSeedreamImageSize(seedream, '512x512')).toBe('960x960')
    // 768x768 (589824 px) hits the exact sqrt scale 1.25 -> 960x960.
    expect(clampSeedreamImageSize(seedream, '768x768')).toBe('960x960')
    // Same clamps apply across the whole managed default family.
    expect(clampSeedreamImageSize('doubao-seedream-5-0-flash-260915', '512x512')).toBe('960x960')

    // 1024x512 (524288 px): aspect-preserving sqrt scale, each side rounded up to /16.
    const scaled = clampSeedreamImageSize(seedream, '1024x512')
    expect(scaled).toBe('1360x688')
    const [w, h] = scaled.split('x').map(Number) as [number, number]
    expect(w * h).toBeGreaterThanOrEqual(SEEDREAM_MIN_AREA)
    expect(w % 16).toBe(0)
    expect(h % 16).toBe(0)
    expect(w).toBeGreaterThanOrEqual(128)
    expect(w).toBeLessThanOrEqual(4096)
    expect(h).toBeGreaterThanOrEqual(128)
    expect(h).toBeLessThanOrEqual(4096)
    expect(Math.abs(w / h - 2)).toBeLessThan(0.05)

    // Sizes already meeting the minimum area pass through untouched.
    expect(clampSeedreamImageSize(seedream, '1536x864')).toBe('1536x864')
    expect(clampSeedreamImageSize(seedream, '1024x1024')).toBe('1024x1024')
    // Non-seedream models pass through untouched.
    expect(clampSeedreamImageSize('flux-pro-1.1', '512x512')).toBe('512x512')
    // Unparseable or out-of-protocol-bounds sizes pass through untouched.
    expect(clampSeedreamImageSize(seedream, 'auto')).toBe('auto')
    expect(clampSeedreamImageSize(seedream, '64x64')).toBe('64x64')
    expect(clampSeedreamImageSize(seedream, '8192x8192')).toBe('8192x8192')
  })

  test('POO-252: executeImageHttpRequest dispatches the clamped seedream size in the request body', async () => {
    const bodies: Array<Record<string, unknown>> = []
    const mockFetch: ImageHttpFetch = async (_url, init) => {
      bodies.push(JSON.parse(String(init.body)) as Record<string, unknown>)
      return new Response(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG_B64 }] }), { status: 200 })
    }
    await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      size: '512x512',
      openModels: [DEFAULT_IMAGE_MODEL],
      fetch: mockFetch,
    })
    expect(bodies[0]?.size).toBe('960x960')

    await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      size: '1536x864',
      openModels: [DEFAULT_IMAGE_MODEL],
      fetch: mockFetch,
    })
    expect(bodies[1]?.size).toBe('1536x864')

    await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      model: 'flux-pro-1.1',
      prompt: 'a cat',
      size: '512x512',
      openModels: ['flux-pro-1.1'],
      fetch: mockFetch,
    })
    expect(bodies[2]?.size).toBe('512x512')

    // No explicit size keeps the payload free of a size field (upstream default).
    await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      openModels: [DEFAULT_IMAGE_MODEL],
      fetch: mockFetch,
    })
    expect('size' in (bodies[3] ?? {})).toBe(false)
  })

  test('POO-252: upstream HTTP error bodies surface a bounded upstreamMessage while the stable code stays image_failed', async () => {
    const volcengineBody = JSON.stringify({
      error: { code: 'InvalidParameter', message: "The parameter 'size' specified in the request are not valid: image area must be at least 921600 pixels" },
    })
    const rejected = await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      size: '512x512',
      fetch: async () => new Response(volcengineBody, { status: 400, headers: { 'content-type': 'application/json' } }),
    })
    expect(rejected.status).toBe('failed')
    expect(rejected.errorCode).toBe('image_failed')
    expect(rejected.upstreamMessage).toBe("The parameter 'size' specified in the request are not valid: image area must be at least 921600 pixels")

    // Plain-text (non-JSON) bodies fall back to truncated raw text (~300 chars).
    const longPlain = 'x'.repeat(500)
    const plain = await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      fetch: async () => new Response(longPlain, { status: 500 }),
    })
    expect(plain.errorCode).toBe('image_failed')
    expect(plain.upstreamMessage).toBe('x'.repeat(300))

    // Blank bodies surface no upstream message.
    const blank = await executeImageHttpRequest({
      baseUrl: 'https://relay.example/v1',
      prompt: 'a cat',
      fetch: async () => new Response('   \n', { status: 502 }),
    })
    expect(blank.errorCode).toBe('image_failed')
    expect(blank.upstreamMessage).toBeUndefined()
  })
})

describe('POO-247 BRC-04: failed image batch items carry the settlement annex', () => {
  test('failure items keep their code, pass the pending/unknown annex through, and the aggregate honors it', async () => {
    const { storage } = makeStorage()
    const service = new AppSdkImageService()
    const dispatch: ImageGenerateDispatcher = async input => {
      if (input.prompt === 'pending-fail') throw new AppSdkImageError('image_failed', 'metering pending', 'pending')
      if (input.prompt === 'plain-fail') throw new AppSdkImageError('image_failed', 'plain failure')
      return { requestId: crypto.randomUUID(), images: [{ b64Json: ONE_PIXEL_PNG_B64, mimeType: 'image/png' }], settlement: 'confirmed' }
    }
    const batch = await service.batch(
      { items: [{ prompt: 'ok' }, { prompt: 'pending-fail' }, { prompt: 'plain-fail' }] },
      { storage, dispatch, signal: new AbortController().signal },
    )
    expect(batch.results[0]).toMatchObject({ ok: true })
    expect(batch.results[1]).toEqual({ index: 1, ok: false, code: 'image_failed', settlement: 'pending' })
    expect(batch.results[2]).toEqual({ index: 2, ok: false, code: 'image_failed' })
    // A pending annex alone turns the aggregate `pending` (pre-POO-247 a
    // failed item contributed nothing and the aggregate stayed `confirmed`).
    expect(batch.settlement).toBe('pending')

    // An `unknown` annex dominates the aggregate.
    const unknownDispatch: ImageGenerateDispatcher = async () => {
      throw new AppSdkImageError('host_timed_out', 'unknown metering', 'unknown')
    }
    const unknownBatch = await service.batch(
      { items: [{ prompt: 'a' }, { prompt: 'b' }] },
      { storage, dispatch: unknownDispatch, signal: new AbortController().signal },
    )
    expect(unknownBatch.results.every(r => !r.ok && r.code === 'host_timed_out')).toBe(true)
    expect(unknownBatch.settlement).toBe('unknown')
  })
})
