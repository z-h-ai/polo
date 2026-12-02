import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { Readable } from 'node:stream'
import { ManagedBillingObservation, readManagedRequest } from '../managed-billing-observation'
import { startInvocationCredentialProxy, type InvocationCredentialProxy } from '../invocation-credential-proxy'

const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG_B64}`

function mockRequest(body: unknown, method = 'POST') {
  const raw = typeof body === 'string' ? body : JSON.stringify(body)
  const stream = Readable.from([Buffer.from(raw, 'utf8')]) as any
  stream.method = method
  return stream
}

const servers: Server[] = []
const proxies: InvocationCredentialProxy[] = []
afterEach(async () => {
  await Promise.all(proxies.splice(0).map(p => p.close()))
  await Promise.all(servers.splice(0).map(s => new Promise<void>(r => { s.close(() => r()); s.closeAllConnections() })))
})

describe('POO-250: managed-billing-observation (images + multimodal chat)', () => {
  test('readManagedRequest allows /images/generations, skips max_tokens, and produces image requestBounds', async () => {
    const payload = {
      model: 'doubao-seedream-5-5-261028',
      prompt: 'A cozy isometric bookstore at dusk',
      n: 2,
      size: '1024x1024',
      response_format: 'b64_json',
      image: [PNG_DATA_URL],
    }
    const result = await readManagedRequest(
      mockRequest(payload),
      new URL('https://gateway.example/v1/images/generations'),
    )
    expect(result.model).toBe('doubao-seedream-5-5-261028')
    expect(result.requestKind).toBe('image')
    const forwarded = JSON.parse(result.body.toString('utf8'))
    expect(forwarded.max_tokens).toBeUndefined()
    expect(forwarded.prompt).toBe(payload.prompt)
    expect(result.requestBounds).toEqual({
      kind: 'image',
      imageCount: 2,
      bodySha256: createHash('sha256').update(result.body).digest('hex'),
    })
  })

  test('readManagedRequest rejects /images/generations with missing prompt, invalid n, or external image URLs', async () => {
    const url = new URL('https://gateway.example/v1/images/generations')
    await expect(readManagedRequest(mockRequest({ model: 'm' }), url)).rejects.toThrow()
    await expect(readManagedRequest(mockRequest({ model: 'm', prompt: '   ' }), url)).rejects.toThrow()
    await expect(readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', n: 5 }), url)).rejects.toThrow()
    await expect(readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', n: 0 }), url)).rejects.toThrow()
    await expect(
      readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', image: ['https://evil.example/a.png'] }), url),
    ).rejects.toThrow()
    await expect(
      readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', image: 'https://evil.example/a.png' }), url),
    ).rejects.toThrow()
    await expect(
      readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', image: [PNG_DATA_URL, PNG_DATA_URL, PNG_DATA_URL, PNG_DATA_URL, PNG_DATA_URL] }), url),
    ).rejects.toThrow()
  })

  test('readManagedRequest allows bounded inline data:image URLs in /chat/completions and adds 4096 tokens per image', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    const baseText = {
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' }] }],
    }
    const twoImages = {
      model: 'gpt-4o',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: 'describe' },
          { type: 'image_url', image_url: { url: PNG_DATA_URL } },
          { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${ONE_PIXEL_PNG_B64}`, detail: 'low' } },
        ],
      }],
    }
    const textResult = await readManagedRequest(mockRequest(baseText), url)
    const imgResult = await readManagedRequest(mockRequest(twoImages), url)
    expect(textResult.requestKind).toBe('chat')
    expect(imgResult.requestKind).toBe('chat')
    if ('maxInputTokens' in textResult.requestBounds && 'maxInputTokens' in imgResult.requestBounds) {
      const wireDelta = imgResult.body.length - textResult.body.length
      expect(imgResult.requestBounds.maxInputTokens - textResult.requestBounds.maxInputTokens).toBe(wireDelta + 2 * 4096)
    } else {
      throw new Error('Expected chat requestBounds')
    }
  })

  test('readManagedRequest rejects external URLs, >8 images, >4MiB image, and non-image media in /chat/completions', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    // External URL rejected
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] }],
    }), url)).rejects.toThrow()
    // 9 inline images rejected (>8)
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{
        role: 'user',
        content: Array.from({ length: 9 }, () => ({ type: 'image_url', image_url: { url: PNG_DATA_URL } })),
      }],
    }), url)).rejects.toThrow()
    // >4 MiB single image rejected
    const oversizedB64 = Buffer.alloc(4 * 1024 * 1024 + 1, 1).toString('base64')
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: `data:image/png;base64,${oversizedB64}` } }] }],
    }), url)).rejects.toThrow()
    // Audio still rejected
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } }] }],
    }), url)).rejects.toThrow()
  })

  test('ManagedBillingObservation marks non-streaming image responses usable when data has b64_json or url', () => {
    const okObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'img-req-1' } } as any,
      'doubao-seedream-5-5-261028',
      'image',
    )
    okObs.push(Buffer.from(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG_B64 }] })), true)
    expect(okObs.result(true)).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      requestKind: 'image',
      actualModel: 'doubao-seedream-5-5-261028',
      outputDisposition: 'usable',
      provenance: 'provider_final',
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'img-req-1', responseStatus: 200 },
    })

    const urlObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'doubao-seedream-5-5-261028',
      'image',
    )
    urlObs.push(Buffer.from(JSON.stringify({ data: [{ url: 'https://cdn.example/img.png' }] })), true)
    expect(urlObs.result(true).outputDisposition).toBe('usable')

    const emptyObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'doubao-seedream-5-5-261028',
      'image',
    )
    emptyObs.push(Buffer.from(JSON.stringify({ data: [] })), true)
    expect(emptyObs.result(true)).toMatchObject({
      outputDisposition: 'no_output',
      requestKind: 'image',
      provenance: 'provider_final',
    })
  })

  test('InvocationCredentialProxy proxies /v1/images/generations with image requestBounds and observation', async () => {
    const seen: Array<{ path: string; headers: Record<string, unknown>; body: unknown }> = []
    const upstream = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      seen.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(raw) })
      res.setHeader('content-type', 'application/json')
      res.setHeader('x-oneapi-request-id', 'newapi-img-42')
      res.end(JSON.stringify({ created: 1, data: [{ b64_json: ONE_PIXEL_PNG_B64 }] }))
    })
    servers.push(upstream)
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
    const addr = upstream.address() as { port: number }
    const admissions: any[] = []
    const receipts: any[] = []
    const proxy = await startInvocationCredentialProxy(
      { upstreamBaseUrl: `http://127.0.0.1:${addr.port}/v1`, credential: 'secret-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] },
      {
        managedPolicy: { allowedModels: ['doubao-seedream-5-5-261028'] },
        billing: {
          async beforeSend(facts) {
            admissions.push(facts)
            return {
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'b'.repeat(32) },
              assertCurrent() {},
              async complete(result) { receipts.push(result) },
            }
          },
        },
      },
    )
    proxies.push(proxy)
    const response = await fetch(`${proxy.url}/v1/images/generations`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'doubao-seedream-5-5-261028', prompt: 'sunset', n: 1, response_format: 'b64_json' }),
    })
    expect(response.status).toBe(200)
    const body = await response.json() as any
    expect(body.data[0].b64_json).toBe(ONE_PIXEL_PNG_B64)
    expect(seen).toHaveLength(1)
    expect(seen[0]!.path).toBe('/v1/images/generations')
    expect(seen[0]!.headers.authorization).toBe('Bearer secret-key')
    expect(seen[0]!.headers['x-polo-request-id']).toBe('b'.repeat(32))
    expect(admissions).toHaveLength(1)
    expect(admissions[0].requestBounds).toMatchObject({ kind: 'image', imageCount: 1 })
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      requestKind: 'image',
      outputDisposition: 'usable',
      provenance: 'provider_final',
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'newapi-img-42', responseStatus: 200 },
    })
  })
})
