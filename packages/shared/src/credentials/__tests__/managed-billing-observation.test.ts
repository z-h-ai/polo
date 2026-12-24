import { afterEach, describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { Readable } from 'node:stream'
import { ManagedBillingObservation, PRUNED_INLINE_IMAGE_PLACEHOLDER, readManagedRequest } from '../managed-billing-observation'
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
    expect(textResult.requestKind).toBe('text')
    expect(imgResult.requestKind).toBe('text')
    if ('maxInputTokens' in textResult.requestBounds && 'maxInputTokens' in imgResult.requestBounds) {
      const wireDelta = imgResult.body.length - textResult.body.length
      expect(imgResult.requestBounds.maxInputTokens - textResult.requestBounds.maxInputTokens).toBe(wireDelta + 2 * 4096)
    } else {
      throw new Error('Expected text requestBounds')
    }
  })

  test('readManagedRequest enforces /images/generations key whitelist, non-empty image[], and 32 MiB cap', async () => {
    const imgUrl = new URL('https://gateway.example/v1/images/generations')
    // Non-whitelist top-level keys rejected
    await expect(
      readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', extra_field: 1 }), imgUrl),
    ).rejects.toThrow(/unsupported field/)
    await expect(
      readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', watermark: false }), imgUrl),
    ).rejects.toThrow(/unsupported field/)
    // Empty image array rejected
    await expect(
      readManagedRequest(mockRequest({ model: 'm', prompt: 'ok', image: [] }), imgUrl),
    ).rejects.toThrow()
    // All 9 whitelisted keys accepted
    const allowed = await readManagedRequest(mockRequest({
      model: 'm',
      prompt: 'ok',
      n: 1,
      size: '1024x1024',
      response_format: 'b64_json',
      quality: 'hd',
      style: 'vivid',
      user: 'u1',
      image: [PNG_DATA_URL],
    }), imgUrl)
    expect(allowed.requestKind).toBe('image')
    // >32 MiB request body rejected
    const over32MiB = Buffer.alloc(32 * 1024 * 1024 + 1, 0x61)
    const oversizedStream = Readable.from([over32MiB]) as any
    oversizedStream.method = 'POST'
    await expect(readManagedRequest(oversizedStream, imgUrl)).rejects.toThrow(/bounded input/)
    // Chat request >32 MiB rejected as well
    const chatUrl = new URL('https://gateway.example/v1/chat/completions')
    const oversizedChatStream = Readable.from([over32MiB]) as any
    oversizedChatStream.method = 'POST'
    await expect(readManagedRequest(oversizedChatStream, chatUrl)).rejects.toThrow(/bounded input/)
  })

  test('readManagedRequest rejects external URLs, >4MiB image, and non-image media in /chat/completions and prunes a 9th inline image (POO-288)', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    // External URL rejected
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] }],
    }), url)).rejects.toThrow()
    // 9 identical inline images pruned to the newest 8 with a leading text placeholder (POO-288)
    const pruned = await readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{
        role: 'user',
        content: Array.from({ length: 9 }, () => ({ type: 'image_url', image_url: { url: PNG_DATA_URL } })),
      }],
    }), url)
    const prunedContent = (JSON.parse(pruned.body.toString('utf8')) as { messages: Array<{ content: Array<{ type: string; text?: string }> }> }).messages[0]!.content
    expect(prunedContent.filter(block => block.type === 'image_url')).toHaveLength(8)
    expect(prunedContent[0]).toEqual({ type: 'text', text: PRUNED_INLINE_IMAGE_PLACEHOLDER })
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

    // HTTP 400/500 and non-JSON responses must be outputDisposition: 'unknown' without provenance: 'provider_final'
    for (const statusCode of [400, 500]) {
      const errJsonObs = new ManagedBillingObservation(
        { statusCode, headers: { 'content-type': 'application/json' } } as any,
        'doubao-seedream-5-5-261028',
        'image',
      )
      errJsonObs.push(Buffer.from(JSON.stringify({ error: { message: 'bad' } })), true)
      const errJsonRes = errJsonObs.result(true)
      expect(errJsonRes.outputDisposition).toBe('unknown')
      expect(errJsonRes.provenance).toBeUndefined()

      const errTextObs = new ManagedBillingObservation(
        { statusCode, headers: { 'content-type': 'text/plain' } } as any,
        'doubao-seedream-5-5-261028',
        'image',
      )
      errTextObs.push(Buffer.from('<html>Bad Gateway</html>'), true)
      const errTextRes = errTextObs.result(true)
      expect(errTextRes.outputDisposition).toBe('unknown')
      expect(errTextRes.provenance).toBeUndefined()
    }

    // HTTP 200 with invalid non-JSON body -> unknown, no provider_final
    const badJsonObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'doubao-seedream-5-5-261028',
      'image',
    )
    badJsonObs.push(Buffer.from('not-json'), true)
    expect(badJsonObs.result(true).outputDisposition).toBe('unknown')
    expect(badJsonObs.result(true).provenance).toBeUndefined()

    // Interrupted (ended=false) -> unknown, no provider_final
    const interruptedObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'doubao-seedream-5-5-261028',
      'image',
    )
    interruptedObs.push(Buffer.from(JSON.stringify({ data: [{ b64_json: ONE_PIXEL_PNG_B64 }] })), true)
    expect(interruptedObs.result(false).outputDisposition).toBe('unknown')
    expect(interruptedObs.result(false).provenance).toBeUndefined()

    // >40 MiB chunked image response -> invalid + usable=false -> unknown, no provider_final
    const over40Obs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'doubao-seedream-5-5-261028',
      'image',
    )
    over40Obs.push(Buffer.from('{"data":[{"b64_json":"'), false)
    over40Obs.push(Buffer.alloc(40 * 1024 * 1024 + 64, 0x41), false)
    over40Obs.push(Buffer.from('"}]}'), true)
    const over40Res = over40Obs.result(true)
    expect(over40Res.outputDisposition).toBe('unknown')
    expect(over40Res.provenance).toBeUndefined()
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
              async stage(result) { receipts.push(result) },
              async settle() {},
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

describe('POO-288: prune oldest inline images beyond the recent-8 limit', () => {
  type ContentBlock = { type: string; text?: string; image_url?: { url: string } }
  const distinctDataUrl = (label: string) => `data:image/png;base64,${Buffer.from(label).toString('base64')}`
  const imageMessage = (urls: string[]) => ({ role: 'user', content: urls.map(url => ({ type: 'image_url', image_url: { url } })) })
  const scanBlocks = (messages: Array<{ content?: unknown }>) =>
    messages.flatMap((message, messageIndex) =>
      (Array.isArray(message.content) ? message.content as ContentBlock[] : []).map((block, contentIndex) => ({ block, messageIndex, contentIndex })))

  test('HOST-IMG-01: 9 distinct inline images survive as the newest 8 plus a text placeholder for the oldest', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    const images = Array.from({ length: 9 }, (_, i) => distinctDataUrl(`img-${i}`))
    const payload = {
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'turn 0' }, { type: 'image_url', image_url: { url: images[0] } }] },
        { role: 'assistant', content: [{ type: 'text', text: 'reply' }] },
        imageMessage(images.slice(1, 4)),
        imageMessage(images.slice(4, 7)),
        imageMessage(images.slice(7)),
      ],
    }
    const result = await readManagedRequest(mockRequest(payload), url)
    expect(result.requestKind).toBe('text')
    const forwarded = JSON.parse(result.body.toString('utf8')) as { messages: Array<{ content?: unknown }> }
    expect(forwarded.messages).toHaveLength(5)
    const blocks = scanBlocks(forwarded.messages)
    const kept = blocks.filter(({ block }) => block.type === 'image_url')
    expect(kept.map(({ block }) => block.image_url!.url)).toEqual(images.slice(1))
    const placeholders = blocks.filter(({ block }) => block.type === 'text' && block.text === PRUNED_INLINE_IMAGE_PLACEHOLDER)
    expect(placeholders.map(({ messageIndex, contentIndex }) => `${messageIndex}:${contentIndex}`)).toEqual(['0:1'])
    if (!('maxInputTokens' in result.requestBounds)) throw new Error('Expected text requestBounds')
    expect(result.requestBounds.maxInputTokens).toBe(result.body.length + 256 + forwarded.messages.length * 64 + 8 * 4096)
  })

  test('HOST-IMG-01b: 12 inline images keep the newest 8 and leave four placeholders in their original positions', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    const images = Array.from({ length: 12 }, (_, i) => distinctDataUrl(`img-${i}`))
    const payload = {
      model: 'gpt-4o',
      messages: [
        { role: 'user', content: [
          { type: 'image_url', image_url: { url: images[0] } },
          { type: 'image_url', image_url: { url: images[1] } },
          { type: 'text', text: 'a' },
        ] },
        { role: 'user', content: [
          { type: 'image_url', image_url: { url: images[2] } },
          { type: 'text', text: 'b' },
          { type: 'image_url', image_url: { url: images[3] } },
        ] },
        imageMessage(images.slice(4, 7)),
        imageMessage(images.slice(7, 10)),
        imageMessage(images.slice(10)),
      ],
    }
    const result = await readManagedRequest(mockRequest(payload), url)
    const forwarded = JSON.parse(result.body.toString('utf8')) as { messages: Array<{ content?: unknown }> }
    const blocks = scanBlocks(forwarded.messages)
    expect(blocks.filter(({ block }) => block.type === 'image_url').map(({ block }) => block.image_url!.url)).toEqual(images.slice(4))
    const placeholders = blocks.filter(({ block }) => block.type === 'text' && block.text === PRUNED_INLINE_IMAGE_PLACEHOLDER)
    expect(placeholders.map(({ messageIndex, contentIndex }) => `${messageIndex}:${contentIndex}`)).toEqual(['0:0', '0:1', '1:0', '1:2'])
    expect(forwarded.messages[0]!.content).toContainEqual({ type: 'text', text: 'a' })
    expect(forwarded.messages[1]!.content).toContainEqual({ type: 'text', text: 'b' })
  })

  test('HOST-IMG-02: pruning never masks forbidden media or modality violations', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    const oversizedUrl = `data:image/png;base64,${Buffer.alloc(4 * 1024 * 1024 + 1, 1).toString('base64')}`
    const images = (count: number) => Array.from({ length: count }, (_, i) => distinctDataUrl(`img-${i}`))
    // Oldest image oversized, the rest legal and within the 8-image limit
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [imageMessage([oversizedUrl, ...images(7)])],
    }), url)).rejects.toThrow('Managed reservation requires bounded text input')
    // Remote URL image still refused
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://example.com/x.png' } }] }],
    }), url)).rejects.toThrow('Managed reservation requires bounded text input')
    // input_audio / video / file blocks still refused
    for (const block of [
      { type: 'input_audio', input_audio: { data: 'AAAA', format: 'wav' } },
      { type: 'video', video: 'https://example.com/v.mp4' },
      { type: 'file', file: { file_id: 'f-1' } },
    ]) {
      await expect(readManagedRequest(mockRequest({
        model: 'gpt-4o',
        messages: [{ role: 'user', content: [block] }],
      }), url)).rejects.toThrow('Managed reservation requires bounded text input')
    }
    // modalities beyond text still refused
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      modalities: ['text', 'image'],
    }), url)).rejects.toThrow('Managed reservation requires bounded text input')
    // 9 legal images with an oversized one interleaved cannot be pruned into passing
    const nine = images(9)
    await expect(readManagedRequest(mockRequest({
      model: 'gpt-4o',
      messages: [imageMessage([...nine.slice(0, 5), oversizedUrl, ...nine.slice(5)])],
    }), url)).rejects.toThrow('Managed reservation requires bounded text input')
  })

  test('readManagedRequest throws the fixed message for invalid JSON without echoing body fragments (POO-288)', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    // Engine JSON.parse error text quotes surrounding request-body fragments
    // (V8); the thrown error must carry only the fixed message.
    const malformed = 'SECRET-BODY-MARKER-91337 {"model":"gpt-4o","messages":[]}'
    let thrown: unknown
    try {
      await readManagedRequest(mockRequest(malformed), url)
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toBe('Managed request is not valid JSON')
    expect((thrown as Error).message).not.toContain('SECRET-BODY-MARKER')
  })

  test('HOST-IMG-03: 0, 1, and 8 inline images forward a byte-identical body', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    const images = (count: number) => Array.from({ length: count }, (_, i) => distinctDataUrl(`img-${i}`))
    const payload = (count: number, stream = false) => {
      const row: Record<string, unknown> = {
        model: 'gpt-4o',
        messages: [{
          role: 'user',
          content: [{ type: 'text', text: 'describe' }, ...images(count).map(url => ({ type: 'image_url', image_url: { url } }))],
        }],
      }
      if (stream) row.stream = true
      return row
    }
    for (const count of [0, 1, 8]) {
      const row = payload(count)
      const result = await readManagedRequest(mockRequest(row), url)
      expect(result.requestKind).toBe('text')
      expect(result.body.toString('utf8')).toBe(JSON.stringify({ ...row, max_tokens: 8192 }))
    }
    // Streaming bodies keep the same key order with only stream_options/max_tokens added
    const streaming = payload(8, true)
    const streamingResult = await readManagedRequest(mockRequest(streaming), url)
    expect(streamingResult.body.toString('utf8')).toBe(JSON.stringify({ ...streaming, stream_options: { include_usage: true }, max_tokens: 8192 }))
  })

  test('billing facts for 9 images are computed on the pruned body and match a request that only ever held the latest 8 (POO-288)', async () => {
    const url = new URL('https://gateway.example/v1/chat/completions')
    const images = Array.from({ length: 9 }, (_, i) => distinctDataUrl(`img-${i}`))
    const ninePayload = { model: 'gpt-4o', messages: [imageMessage(images)] }
    // The 8-image request in the exact post-prune shape: placeholder first, newest 8 after.
    const eightPayload = {
      model: 'gpt-4o',
      messages: [{
        role: 'user',
        content: [
          { type: 'text', text: PRUNED_INLINE_IMAGE_PLACEHOLDER },
          ...images.slice(1).map(image => ({ type: 'image_url', image_url: { url: image } })),
        ],
      }],
    }
    const nine = await readManagedRequest(mockRequest(ninePayload), url)
    const eight = await readManagedRequest(mockRequest(eightPayload), url)
    expect(nine.body.equals(eight.body)).toBe(true)
    expect(nine.requestBounds).toEqual(eight.requestBounds)
    if (!('maxInputTokens' in nine.requestBounds)) throw new Error('Expected text requestBounds')
    expect(nine.requestBounds.maxInputTokens).toBe(nine.body.length + 256 + 1 * 64 + 8 * 4096)

    // Through the proxy: the facts recorded at admission are the pruned ones too.
    let upstreamBody: Buffer | undefined
    const upstream = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', chunk => chunks.push(Buffer.from(chunk)))
      req.on('end', () => {
        upstreamBody = Buffer.concat(chunks)
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { prompt_tokens: 10, completion_tokens: 1 } }))
      })
    })
    servers.push(upstream)
    await new Promise<void>(resolve => upstream.listen(0, '127.0.0.1', resolve))
    const addr = upstream.address() as { port: number }
    const admissions: Array<{ requestBounds: unknown }> = []
    const proxy = await startInvocationCredentialProxy(
      { upstreamBaseUrl: `http://127.0.0.1:${addr.port}/v1`, credential: 'secret-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] },
      {
        billing: {
          async beforeSend(facts) {
            admissions.push(facts as { requestBounds: unknown })
            return {
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'c'.repeat(32) },
              assertCurrent() {},
              async stage() {},
              async settle() {},
            }
          },
        },
      },
    )
    proxies.push(proxy)
    const response = await fetch(`${proxy.url}/v1/chat/completions`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
      body: JSON.stringify(ninePayload),
    })
    expect(response.status).toBe(200)
    await response.arrayBuffer()
    expect(admissions).toHaveLength(1)
    expect(admissions[0]!.requestBounds).toEqual(nine.requestBounds)
    expect(upstreamBody!.equals(eight.body)).toBe(true)
  })
})

describe('POO-488: managed search requests (/v1/tools/search)', () => {
  const searchUrl = new URL('https://gateway.example/v1/tools/search')

  test('readManagedRequest accepts the search shape, forwards it verbatim, and produces search requestBounds', async () => {
    const payload = {
      model: 'deepseek-web-search',
      payload: { query: 'bun release notes', count: 5, need_content: false },
    }
    const result = await readManagedRequest(mockRequest(payload), searchUrl)

    expect(result.model).toBe('deepseek-web-search')
    expect(result.requestKind).toBe('search')
    // Verbatim forwarding: no include_usage/max_tokens rewriting applies.
    expect(result.body.toString('utf8')).toBe(JSON.stringify(payload))
    const forwarded = JSON.parse(result.body.toString('utf8'))
    expect(forwarded.max_tokens).toBeUndefined()
    expect(forwarded.stream_options).toBeUndefined()
    expect(result.requestBounds).toEqual({
      kind: 'search',
      model: 'deepseek-web-search',
      bodySha256: createHash('sha256').update(result.body).digest('hex'),
    })
  })

  test('readManagedRequest accepts the kimi search payload with its provider-side timeout', async () => {
    const payload = {
      model: 'kimi-web-search',
      payload: { text_query: 'q', limit: 3, include_content: false, timeout_seconds: 25 },
    }
    const result = await readManagedRequest(mockRequest(payload), searchUrl)

    expect(result.requestKind).toBe('search')
    expect(result.model).toBe('kimi-web-search')
    expect(result.requestBounds).toMatchObject({ kind: 'search', model: 'kimi-web-search' })
  })

  test('readManagedRequest accepts the admin pseudo-model grammar and rejects non-search names', async () => {
    // POO-488 review P2-2: grammar mirrored from the admin side —
    // ^[a-zA-Z0-9][a-zA-Z0-9._-]*-web-search$
    for (const model of ['deepseek-web-search', 'kimi-web-search', 'kimi.pro-2-web-search', 'a-web-search']) {
      const result = await readManagedRequest(mockRequest({ model, payload: { query: 'q' } }), searchUrl)
      expect(result.model).toBe(model)
    }
    for (const model of ['deepseek-chat', 'web-search', '-web-search', '.kimi-web-search', 'kimi web-search']) {
      await expect(
        readManagedRequest(mockRequest({ model, payload: { query: 'q' } }), searchUrl),
      ).rejects.toThrow('Managed search model is invalid')
    }
    // Payload must be a JSON object
    await expect(readManagedRequest(mockRequest({ model: 'deepseek-web-search' }), searchUrl)).rejects.toThrow('Managed search payload is required')
    await expect(
      readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: 'query' }), searchUrl),
    ).rejects.toThrow('Managed search payload is required')
    await expect(
      readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: ['q'] }), searchUrl),
    ).rejects.toThrow('Managed search payload is required')
    // Top-level key whitelist
    await expect(
      readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: { query: 'q' }, stream: true }), searchUrl),
    ).rejects.toThrow('Managed search request contains unsupported field')
    await expect(
      readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: { query: 'q' }, max_tokens: 100 }), searchUrl),
    ).rejects.toThrow('Managed search request contains unsupported field')
  })

  test('readManagedRequest rejects a search payload above 16 KiB', async () => {
    const oversized = { model: 'deepseek-web-search', payload: { query: 'q', blob: 'a'.repeat(16 * 1024 + 1) } }
    await expect(readManagedRequest(mockRequest(oversized), searchUrl)).rejects.toThrow('Managed search payload exceeds bounded input')

    const withinLimit = { model: 'deepseek-web-search', payload: { query: 'q', blob: 'a'.repeat(16 * 1024 - 64) } }
    const result = await readManagedRequest(mockRequest(withinLimit), searchUrl)
    expect(result.requestKind).toBe('search')
  })

  test('readManagedRequest rejects wrong method, query strings, and sibling paths for search', async () => {
    await expect(readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: {} }, 'GET'), searchUrl)).rejects.toThrow()
    await expect(
      readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: {} }), new URL('https://gateway.example/v1/tools/search?x=1')),
    ).rejects.toThrow()
    await expect(
      readManagedRequest(mockRequest({ model: 'deepseek-web-search', payload: {} }), new URL('https://gateway.example/v1/tools/other')),
    ).rejects.toThrow('Managed billing requires OpenAI chat completions, image generations, or tool search')
  })

  test('observation reports zero-token success for a 2xx valid-JSON search body', () => {
    const obs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json', 'x-oneapi-request-id': 'search-req-7' } } as any,
      'deepseek-web-search',
      'search',
    )
    obs.push(Buffer.from(JSON.stringify({ data: [{ title: 'T', url: 'https://example.com/a', summary: 'S', date: '2026-12-01', authority: 90 }] })), true)

    expect(obs.result(true)).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      requestKind: 'search',
      actualModel: 'deepseek-web-search',
      outputDisposition: 'usable',
      provenance: 'provider_final',
      terminalReason: 'transport_complete',
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'search-req-7', responseStatus: 200 },
    })
  })

  test('observation judges search success on transport facts only: 2xx + complete is usable regardless of body', () => {
    // POO-488 review P2-1: the usable verdict aligns with the gateway's
    // transport-level billing decision — a completed 2xx is usable even when
    // the body is empty or not valid JSON; body content is never re-judged.

    // Empty body 2xx → usable + provider_final (transport complete)
    const emptyObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'deepseek-web-search',
      'search',
    )
    emptyObs.push(Buffer.alloc(0), true)
    const emptyResult = emptyObs.result(true)
    expect(emptyResult).toMatchObject({ inputTokens: 0, outputTokens: 0, requestKind: 'search', outputDisposition: 'usable' })
    expect(emptyResult.provenance).toBe('provider_final')

    // Invalid JSON body 2xx → usable + provider_final (transport complete)
    const badJsonObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'deepseek-web-search',
      'search',
    )
    badJsonObs.push(Buffer.from('not-json'), true)
    const badJsonResult = badJsonObs.result(true)
    expect(badJsonResult.outputDisposition).toBe('usable')
    expect(badJsonResult.provenance).toBe('provider_final')

    // Non-2xx → unknown
    const errorObs = new ManagedBillingObservation(
      { statusCode: 502, headers: { 'content-type': 'text/plain' } } as any,
      'deepseek-web-search',
      'search',
    )
    errorObs.push(Buffer.from('Bad Gateway'), true)
    expect(errorObs.result(true).outputDisposition).toBe('unknown')
    expect(errorObs.result(true).provenance).toBeUndefined()

    // Interrupted (ended=false) → unknown
    const okObs = new ManagedBillingObservation(
      { statusCode: 200, headers: { 'content-type': 'application/json' } } as any,
      'deepseek-web-search',
      'search',
    )
    okObs.push(Buffer.from(JSON.stringify({ data: [{ url: 'https://example.com/a' }] })), true)
    const interrupted = okObs.result(false)
    expect(interrupted.outputDisposition).toBe('unknown')
    expect(interrupted.terminalReason).toBe('transport_interrupted')
    expect(interrupted.provenance).toBeUndefined()
  })

  test('InvocationCredentialProxy admits /v1/tools/search end to end: verbatim upstream, pseudo-model bypasses the chat allowlist, observation succeeds', async () => {
    const seen: Array<{ path: string; headers: Record<string, unknown>; body: unknown }> = []
    const upstream = createServer(async (req, res) => {
      let raw = ''
      for await (const chunk of req) raw += chunk
      seen.push({ path: req.url ?? '', headers: req.headers, body: JSON.parse(raw) })
      res.setHeader('content-type', 'application/json')
      res.setHeader('x-oneapi-request-id', 'newapi-search-42')
      res.end(JSON.stringify({ data: [{ title: 'Result', url: 'https://example.com/r', summary: 'S' }] }))
    })
    servers.push(upstream)
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r))
    const addr = upstream.address() as { port: number }
    const admissions: any[] = []
    const receipts: any[] = []
    // allowedModels deliberately holds only the chat model: the search
    // pseudo-model must pass through the search-kind exemption.
    const proxy = await startInvocationCredentialProxy(
      { upstreamBaseUrl: `http://127.0.0.1:${addr.port}/v1`, credential: 'secret-key', credentialHeaders: [{ name: 'authorization', format: 'bearer' }] },
      {
        managedPolicy: { allowedModels: ['polo-chat-model'] },
        billing: {
          async beforeSend(facts) {
            admissions.push(facts)
            return {
              providerCorrelation: { header: 'X-Polo-Request-Id', nonce: 'd'.repeat(32) },
              assertCurrent() {},
              async stage(result) { receipts.push(result) },
              async settle() {},
            }
          },
        },
      },
    )
    proxies.push(proxy)

    const searchPayload = { model: 'deepseek-web-search', payload: { query: 'q', count: 5, need_content: false } }
    const response = await fetch(`${proxy.url}/v1/tools/search`, {
      method: 'POST',
      headers: { authorization: `Bearer ${proxy.capability}`, 'content-type': 'application/json' },
      body: JSON.stringify(searchPayload),
    })
    expect(response.status).toBe(200)
    const body = await response.json() as any
    expect(body.data[0].url).toBe('https://example.com/r')

    expect(seen).toHaveLength(1)
    expect(seen[0]!.path).toBe('/v1/tools/search')
    expect(seen[0]!.headers.authorization).toBe('Bearer secret-key')
    expect(seen[0]!.headers['x-polo-request-id']).toBe('d'.repeat(32))
    expect(seen[0]!.body).toEqual(searchPayload)

    expect(admissions).toHaveLength(1)
    expect(admissions[0].model).toBe('deepseek-web-search')
    expect(admissions[0].requestBounds).toMatchObject({ kind: 'search', model: 'deepseek-web-search' })
    expect(receipts).toHaveLength(1)
    expect(receipts[0]).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      requestKind: 'search',
      outputDisposition: 'usable',
      provenance: 'provider_final',
      providerObservation: { version: 1, state: 'observed', providerRequestId: 'newapi-search-42', responseStatus: 200 },
    })
  })
})
