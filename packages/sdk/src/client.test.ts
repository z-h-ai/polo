import { afterEach, expect, test } from 'bun:test'
import { polo, PoloError } from './client'
import { validSessionLimits } from './protocol'
import type { AppSdkHost, HostFeature, PoloResult, QueryInput } from './protocol'
let listeners = new Set<any>(), starts = 0, cancels = 0
const value: PoloResult = { status: 'completed', text: '{"ok":true}', requestId: crypto.randomUUID(), settlement: 'pending' }
function install(overrides: Partial<AppSdkHost> = {}) {
  listeners = new Set(); starts = 0; cancels = 0
  const host: AppSdkHost = {
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: ['single_query', 'cancel', 'status'] } }),
    start: async () => { starts++; return { ok: true, data: value } },
    cancel: async () => { cancels++; return { ok: true, data: { accepted: true } } },
    onStatus: callback => { listeners.add(callback); return () => { listeners.delete(callback) } }, ...overrides,
  }
  Object.assign(globalThis, { poloAppHost: host }); return host
}
afterEach(() => { delete (globalThis as any).poloAppHost })
test('plain browser fails explicitly without a provider fallback', async () => {
  expect(await polo.isAvailable()).toBe(false)
  await expect(polo.prompt({ prompt: 'hello' })).rejects.toMatchObject({ code: 'host_unavailable' })
})
test('unsupported bridge and forbidden identity fields never start', async () => {
  install({ info: async () => ({ ok: true, data: { protocolVersion: 2 } as any }) })
  await expect(polo.prompt({ prompt: 'hello' })).rejects.toMatchObject({ code: 'unsupported_host' })
  install()
  for (const options of [{ prompt: '', accountId: 'foreign' }, { prompt: '你好'.repeat(400000) }, { prompt: 'x', timeoutMs: 1 }, { prompt: 'x', provider: 'owned' }]) await expect(polo.prompt(options as any)).rejects.toBeInstanceOf(PoloError)
  expect(starts).toBe(0)
})
test('validQuery pins the hand-written budget bounds: wire maximum accepted, first byte over rejected', async () => {
  install()
  await expect(polo.prompt({ prompt: 'x', maxOutputTokens: 131_072 })).resolves.toBe(value)
  await expect(polo.prompt({ prompt: 'x', timeoutMs: 3_600_000 })).resolves.toBe(value)
  await expect(polo.prompt({ prompt: 'x', maxOutputTokens: 131_073 })).rejects.toMatchObject({ code: 'invalid_request' })
  await expect(polo.prompt({ prompt: 'x', timeoutMs: 3_600_001 })).rejects.toMatchObject({ code: 'invalid_request' })
  expect(starts).toBe(2)
})
test('one query preserves partial/pending and unsubscribes all listeners', async () => {
  install({ start: async id => { starts++; for (const l of listeners) { l({ callId: 'other', phase: 'failed' }); l({ callId: id, phase: 'running' }) } return { ok: true, data: { ...value, status: 'partial' } } } })
  const task = polo.run({ prompt: 'quote' }); const statuses: string[] = []; task.onStatus(s => statuses.push(s.phase))
  expect(await task.result).toMatchObject({ status: 'partial', settlement: 'pending' }); expect(starts).toBe(1)
  expect(statuses).toEqual(['running', 'completed']); expect(listeners.size).toBe(0)
})
test('cancel during handshake never submits a query', async () => {
  let ready!: (v: any) => void
  install({ info: () => new Promise(r => { ready = r }) })
  const task = polo.run({ prompt: 'x' }); await task.cancel(); ready({ ok: true, data: { protocolVersion: 1, features: ['single_query', 'cancel', 'status'] } })
  await expect(task.result).rejects.toMatchObject({ code: 'request_cancelled' }); expect(starts).toBe(0)
})
test('cancel before final ack is sent once; a completed provider outcome is preserved', async () => {
  let finish!: (v: any) => void
  install({ start: async () => { starts++; return new Promise(r => { finish = r }) } })
  const task = polo.run({ prompt: 'x' }); while (!finish) await Bun.sleep(0)
  await task.cancel(); await task.cancel(); expect(cancels).toBe(1)
  finish({ ok: true, data: value }); expect(await task.result).toEqual(value); expect(listeners.size).toBe(0)
})
test('aborted signal never sends, and cancellation waits for Main cleanup result', async () => {
  install(); const controller = new AbortController(); controller.abort()
  await expect(polo.prompt({ prompt: 'x', signal: controller.signal })).rejects.toMatchObject({ code: 'request_cancelled' }); expect(starts).toBe(0)
  let done!: (v: any) => void
  install({ start: () => new Promise(r => { done = r }) })
  const task = polo.run({ prompt: 'x' }); while (!done) await Bun.sleep(0)
  let settled = false; task.result.catch(() => { settled = true }); await task.cancel(); expect(settled).toBe(false)
  done({ ok: false, error: { code: 'metering_unconfirmed' } }); await expect(task.result).rejects.toMatchObject({ code: 'metering_unconfirmed' }); expect(listeners.size).toBe(0)
})

// ---- storage and publish (protocol 1, additive feature flags) ----
const ALL_FEATURES = ['single_query', 'cancel', 'status', 'storage', 'publish']
const TOKEN = 'airdrop_' + 'a'.repeat(32)
const storageData: Record<string, unknown> = {
  info: { usedBytes: 3, fileCount: 1, limits: { maxWriteBytes: 1, maxTotalBytes: 2 } },
  list: { entries: [{ path: 'saves', kind: 'dir', bytes: 0, modifiedAt: 1 }, { path: 'notes.txt', kind: 'file', bytes: 3, modifiedAt: 2 }] },
  read: { text: '你好 😀', modifiedAt: 2, bytes: 10 },
  write: { path: 'saves/slot.json', bytes: 10, modifiedAt: 3 },
  remove: { path: 'saves/slot.json' }, reveal: { path: 'saves/slot.json' },
}
const publishData: Record<string, unknown> = {
  status: { bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } },
  bind: { bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } },
  bindWithToken: { bound: true, provider: 'airdrop', account: { id: 'u1', name: 'Maker' } },
  deploy: { provider: 'airdrop', projectId: 'p1', slug: 'abc123', url: 'https://airdrop.example/p/abc123', version: 1, isPublic: true },
  setVisibility: { provider: 'airdrop', projectId: 'p1', isPublic: false },
  forget: { bound: false },
}
const STORAGE_METHODS = ['info', 'list', 'read', 'write', 'remove', 'reveal'], PUBLISH_METHODS = ['status', 'bind', 'bindWithToken', 'deploy', 'setVisibility', 'forget']
/** Installs a host with optional storage/publish members and records every capability call. */
function installCapabilities(options: { features?: string[]; storage?: boolean; publish?: boolean; reply?: (call: { method: string; args: unknown[] }) => unknown } = {}) {
  const calls: { method: string; args: unknown[] }[] = []
  const member = (prefix: 'storage' | 'publish', methods: string[]) => Object.fromEntries(methods.map(method => [method, async (...args: unknown[]) => {
    const call = { method: `${prefix}.${method}`, args }; calls.push(call)
    return options.reply ? options.reply(call) : { ok: true, data: (prefix === 'storage' ? storageData : publishData)[method] }
  }]))
  const features = options.features ?? ALL_FEATURES
  install({ info: async () => ({ ok: true, data: { protocolVersion: 1, features } as any }),
    ...(options.storage === false ? {} : { storage: member('storage', STORAGE_METHODS) as any }),
    ...(options.publish === false ? {} : { publish: member('publish', PUBLISH_METHODS) as any }) })
  return calls
}
const deployInput = () => ({ name: 'My game', files: [{ path: 'index.html', content: '<h1>你好</h1>' }, { path: 'assets/app.js', content: '1' }] })
const everyStorageCall = [
  () => polo.storage.info(), () => polo.storage.list(), () => polo.storage.list('saves'), () => polo.storage.read('notes.txt'),
  () => polo.storage.write('saves/slot.json', '{}'), () => polo.storage.remove('saves/slot.json'), () => polo.storage.reveal('saves/slot.json'),
]
const everyPublishCall = [
  () => polo.publish.status(), () => polo.publish.bind(), () => polo.publish.bindWithToken(TOKEN), () => polo.publish.deploy(deployInput()),
  () => polo.publish.setVisibility('p1', false), () => polo.publish.forget(),
]
test('an older host without the members keeps AI working and both capabilities are unsupported', async () => {
  install()
  expect(await polo.isAvailable()).toBe(true)
  expect(await polo.storage.isAvailable()).toBe(false); expect(await polo.publish.isAvailable()).toBe(false)
  for (const call of [...everyStorageCall, ...everyPublishCall]) await expect(call()).rejects.toMatchObject({ code: 'unsupported_host' })
  await expect(polo.prompt({ prompt: 'x' })).resolves.toBe(value); expect(starts).toBe(1)
})
test('a member counts only when the host lists its feature; feature order and extras do not matter', async () => {
  installCapabilities({ features: ['publish', 'cancel', 'status', 'single_query', 'storage', 'future_feature'] })
  expect(await polo.storage.isAvailable()).toBe(true); expect(await polo.publish.isAvailable()).toBe(true)
  installCapabilities({ features: ['single_query', 'cancel', 'status', 'storage'], publish: false })
  expect(await polo.storage.isAvailable()).toBe(true); expect(await polo.publish.isAvailable()).toBe(false)
  await expect(polo.publish.status()).rejects.toMatchObject({ code: 'unsupported_host' })
  installCapabilities({ features: ['single_query', 'cancel', 'status'] })
  expect(await polo.storage.isAvailable()).toBe(false)
  installCapabilities({ storage: false, publish: false })
  await expect(polo.storage.info()).rejects.toMatchObject({ code: 'unsupported_host' })
  install({ info: async () => ({ ok: true, data: { protocolVersion: 2 } }) as any, ...({ storage: {}, publish: {} } as any) })
  expect(await polo.storage.isAvailable()).toBe(false); expect(await polo.publish.isAvailable()).toBe(false)
  install({ info: async () => ({ ok: true, data: { protocolVersion: 1, features: [] } }) as any })
  expect(await polo.storage.isAvailable()).toBe(false)
  install({ info: async () => { throw new Error('ipc gone') } })
  await expect(polo.storage.info()).rejects.toMatchObject({ code: 'host_unavailable' })
  installCapabilities(); Object.assign((globalThis as any).poloAppHost.publish, { deploy: undefined })
  await expect(polo.publish.deploy(deployInput())).rejects.toMatchObject({ code: 'unsupported_host' })
})
test('storage paths and content are validated before the host is touched', async () => {
  const calls = installCapabilities()
  const edge512 = [...['x'.repeat(128), 'x'.repeat(128), 'x'.repeat(128)], 'x'.repeat(125)].join('/')
  const edge513 = [...['x'.repeat(128), 'x'.repeat(128), 'x'.repeat(128)], 'x'.repeat(126)].join('/')
  const badPaths = ['.', '..', '../x', 'a/../b', '/abs', 'a//b', 'a/', 'C:/x', 'c:\\x', 'a\\b', '.hidden', 'a/.env', 'a:b', 'a*b', 'a?b', 'a"b', 'a<b', 'a>b', 'a|b', 'a\u0000b', 'a\u001fb', 'a\u007fb', 'a\u0085b',
    'x'.repeat(129), ['1', '2', '3', '4', '5', '6', '7', '8', '9'].join('/'), edge513, edge512 + 'x', 42, null, {}, ['a']]
  for (const path of badPaths) {
    for (const call of [polo.storage.read, polo.storage.list, polo.storage.remove, polo.storage.reveal, (p: string) => polo.storage.write(p, 'x')]) {
      await expect(call(path as string)).rejects.toMatchObject({ code: 'invalid_request' })
    }
  }
  // Only `list` accepts the root; it is still not a path for the other methods.
  for (const call of [polo.storage.read, polo.storage.remove, polo.storage.reveal, (p: string) => polo.storage.write(p, 'x')]) {
    await expect(call('')).rejects.toMatchObject({ code: 'invalid_request' })
    await expect(call(undefined as any)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(edge512.length).toBe(512); expect(edge513.length).toBe(513)
  await expect(polo.storage.read(edge512)).resolves.toMatchObject({ text: '你好 😀' })
  for (const content of ['bad \ud800', 'bad \udc00', 'swapped \udc00\ud83d', 42, null, undefined, {}, ['a']]) {
    await expect(polo.storage.write('a.txt', content as string)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  await expect(polo.storage.write('saves/你好😀.txt', 'paired \ud83d\ude00 emoji 😀')).resolves.toMatchObject({ path: 'saves/slot.json' })
  expect(calls).toEqual([{ method: 'storage.read', args: [edge512] }, { method: 'storage.write', args: ['saves/你好😀.txt', 'paired \ud83d\ude00 emoji 😀'] }])
})
test('publish inputs are validated before the host is touched', async () => {
  const calls = installCapabilities()
  for (const token of ['', 'airdrop_', 'airdrop_' + 'a'.repeat(31), 'airdrop_' + 'a'.repeat(33), 'airdrop_' + 'A'.repeat(32), 'airdrop_' + 'g'.repeat(32), ' airdrop_' + 'a'.repeat(32), TOKEN + '\n', 42, null, undefined]) {
    await expect(polo.publish.bindWithToken(token as string)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  const file = (path: string, content: string) => ({ path, content })
  for (const input of [
    null, undefined, 'x', [], {},
    { name: '', files: [file('index.html', 'x')] }, { name: '   ', files: [file('index.html', 'x')] }, { name: 'x'.repeat(201), files: [file('index.html', 'x')] },
    { name: 'ok' }, { name: 'ok', files: [] }, { name: 'ok', files: 'index.html' },
    { name: 'ok', files: Array.from({ length: 501 }, (_, i) => file(`f${i}.txt`, 'x')) },
    { name: 'ok', files: [file('index.html', 'x'), { path: 'index.html' }] }, { name: 'ok', files: [{ path: 'index.html', content: 'x', extra: true }] },
    { name: 'ok', files: [file('../index.html', 'x')] }, { name: 'ok', files: [file('.env', 'x')] }, { name: 'ok', files: [file('a\\b', 'x')] },
    { name: 'ok', files: [file('index.html', 'bad \ud800')] }, { name: 'ok', files: [file('index.html', 42)] },
    { name: 'ok', files: [file('index.html', 'x')], projectId: '' }, { name: 'ok', files: [file('index.html', 'x')], projectId: '  ' },
    { name: 'ok', files: [file('index.html', 'x')], projectId: 'p'.repeat(201) }, { name: 'ok', files: [file('index.html', 'x')], projectId: 42 },
    { name: 'ok', files: [file('index.html', 'x')], url: 'https://evil.example' }, { name: 'ok', files: [file('index.html', 'x')], isPublic: false },
    { name: 'ok', files: [file('big.txt', 'a'.repeat(20 * 1024 * 1024 + 1))] },
    { name: 'ok', files: [file('a.txt', 'a'.repeat(20 * 1024 * 1024)), file('b.txt', 'a'.repeat(20 * 1024 * 1024)), file('c.txt', 'a'.repeat(10 * 1024 * 1024 + 1))] },
  ]) await expect(polo.publish.deploy(input as any)).rejects.toMatchObject({ code: 'invalid_request' })
  await expect(polo.publish.deploy({ name: 'x'.repeat(200), files: Array.from({ length: 500 }, (_, i) => file(`f${i}.txt`, 'x')), projectId: 'p'.repeat(200) })).resolves.toMatchObject({ projectId: 'p1' })
  await expect(polo.publish.deploy({ name: 'ok', files: [file('big.txt', '好'.repeat(3_495_253))] })).resolves.toMatchObject({ slug: 'abc123' })
  await expect(polo.publish.deploy({ name: 'ok', files: [file('index.html', 'x'), file('index.html', 'y')] })).resolves.toMatchObject({ slug: 'abc123' })
  for (const args of [['', true], ['  ', true], [42, true], [null, true], [undefined, true], ['p1', 'true'], ['p1', 1], ['p1', null], [['p1'], true], ['p'.repeat(201), true]] as unknown[]) {
    await expect(polo.publish.setVisibility(args[0] as string, args[1] as boolean)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  // The three accepted calls above are the only ones that reached the host.
  expect(calls.map(c => c.method)).toEqual(['publish.deploy', 'publish.deploy', 'publish.deploy'])
  expect((calls[0]!.args[0] as any).files).toHaveLength(500)
})
test('every storage method maps ok and error replies once and never retries', async () => {
  const calls = installCapabilities()
  expect(await polo.storage.info()).toEqual(storageData.info)
  expect(await polo.storage.list()).toEqual(storageData.list)
  expect(await polo.storage.read('notes.txt')).toEqual(storageData.read)
  expect(await polo.storage.write('saves/slot.json', '你好')).toEqual(storageData.write)
  expect(await polo.storage.remove('saves/slot.json')).toEqual({ path: 'saves/slot.json' })
  expect(await polo.storage.reveal('saves/slot.json')).toEqual({ path: 'saves/slot.json' })
  expect(calls).toEqual([
    { method: 'storage.info', args: [] }, { method: 'storage.list', args: [''] }, { method: 'storage.read', args: ['notes.txt'] },
    { method: 'storage.write', args: ['saves/slot.json', '你好'] }, { method: 'storage.remove', args: ['saves/slot.json'] }, { method: 'storage.reveal', args: ['saves/slot.json'] },
  ])
  for (const code of ['storage_unavailable', 'storage_path_invalid', 'storage_not_found', 'storage_too_large', 'storage_limit_exceeded', 'storage_io_failed', 'capability_invalid', 'host_auth_failed']) {
    installCapabilities({ reply: () => ({ ok: false, error: { code } }) })
    for (const call of everyStorageCall) { await expect(call()).rejects.toMatchObject({ code }); await expect(call()).rejects.toBeInstanceOf(PoloError) }
  }
})
test('every publish method maps ok and error replies once and never retries', async () => {
  const calls = installCapabilities()
  expect(await polo.publish.status()).toEqual(publishData.status)
  expect(await polo.publish.bind()).toEqual(publishData.bind)
  expect(await polo.publish.bindWithToken(TOKEN)).toEqual(publishData.bindWithToken)
  expect(await polo.publish.deploy(deployInput())).toEqual(publishData.deploy)
  expect(await polo.publish.setVisibility('p1', false)).toEqual(publishData.setVisibility)
  expect(await polo.publish.forget()).toEqual({ bound: false })
  expect(calls).toEqual([
    { method: 'publish.status', args: [] }, { method: 'publish.bind', args: [] }, { method: 'publish.bindWithToken', args: [TOKEN] },
    { method: 'publish.deploy', args: [deployInput()] }, { method: 'publish.setVisibility', args: ['p1', false] }, { method: 'publish.forget', args: [] },
  ])
  for (const code of ['publish_unavailable', 'publish_unbound', 'publish_bind_failed', 'publish_invalid_input', 'publish_failed', 'host_auth_failed', 'capability_invalid']) {
    installCapabilities({ reply: () => ({ ok: false, error: { code } }) })
    for (const call of everyPublishCall) { await expect(call()).rejects.toMatchObject({ code }); await expect(call()).rejects.toBeInstanceOf(PoloError) }
  }
})
test('a 5xx-style host failure, a thrown error or a malformed reply never turns into success or a retry', async () => {
  let attempts = 0
  installCapabilities({ reply: () => { attempts++; return { ok: false, error: { code: 'publish_failed' } } } })
  await expect(polo.publish.bindWithToken(TOKEN)).rejects.toMatchObject({ code: 'publish_failed' }); expect(attempts).toBe(1)
  attempts = 0
  installCapabilities({ reply: () => { attempts++; throw new Error('secret internal detail /Users/me') } })
  await expect(polo.storage.read('a.txt')).rejects.toMatchObject({ code: 'host_unavailable' })
  await expect(polo.publish.forget()).rejects.toMatchObject({ code: 'host_unavailable' }); expect(attempts).toBe(2)
  for (const bad of [undefined, null, 'text', 42, { text: 'x' }, { text: 42, modifiedAt: 1, bytes: 1 }, { text: 'x', modifiedAt: '1', bytes: 1 }]) {
    installCapabilities({ reply: call => call.method === 'storage.read' ? { ok: true, data: bad } as any : { ok: true, data: storageData[call.method.split('.')[1]!] } })
    await expect(polo.storage.read('a.txt')).rejects.toMatchObject({ code: 'unsupported_host' })
  }
  installCapabilities({ reply: () => ({ ok: true, data: { success: true } } as any) })
  for (const call of [...everyStorageCall, ...everyPublishCall]) await expect(call()).rejects.toMatchObject({ code: 'unsupported_host' })
  installCapabilities({ reply: () => 'not a reply' as any })
  await expect(polo.storage.info()).rejects.toMatchObject({ code: 'host_unavailable' })
})

// ---- model selection (POO-241, protocol 1 additive feature flag) ----
// Compile-time proof that the new feature name is a `HostFeature` member.
const DECLARED_FEATURES: readonly HostFeature[] = ['single_query', 'cancel', 'status', 'storage', 'publish', 'model_selection']
/** Installs a host and records exactly what `host.start` received. */
function installCapturingStart(features: readonly HostFeature[] = DECLARED_FEATURES) {
  const sent: QueryInput[] = []
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...features] } }),
    start: async (_callId, input) => { starts++; sent.push(structuredClone(input)); return { ok: true, data: value } },
  })
  return sent
}
test('a requested model is forwarded to host.start verbatim when the host lists model_selection', async () => {
  const sent = installCapturingStart()
  await expect(polo.prompt({ prompt: 'x', model: 'deepseek-chat' })).resolves.toBe(value)
  expect(sent).toEqual([{ prompt: 'x', timeoutMs: 600_000, model: 'deepseek-chat' }])
  expect(sent[0]!['model']).toBe('deepseek-chat')
})
test('an older host without model_selection receives the query without the model key (graceful downgrade)', async () => {
  const sent = installCapturingStart(['single_query', 'cancel', 'status', 'storage', 'publish'])
  await expect(polo.prompt({ prompt: 'x', model: 'deepseek-chat' })).resolves.toBe(value)
  expect(sent).toEqual([{ prompt: 'x', timeoutMs: 600_000 }])
  expect('model' in sent[0]!).toBe(false)
})
test('a malformed model is rejected with invalid_request before the host is touched', async () => {
  const sent = installCapturingStart()
  for (const model of ['', '-deepseek', '_x', '.x', '/x', 'DeepSeek-Chat', 'deepseek chat', 'deepseek\nchat', 'deepseek/chat?', '好模型', 'x'.repeat(129), 42, null, {}]) {
    await expect(polo.prompt({ prompt: 'x', model } as any)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(sent).toEqual([]); expect(starts).toBe(0)
  // The 128-character boundary and every allowed punctuation shape are accepted.
  await expect(polo.prompt({ prompt: 'x', model: 'a'.repeat(128) })).resolves.toBe(value)
  for (const model of ['gpt-4.1-mini', 'qwen_max', 'org/team/model', 'a-b_c.d/e']) {
    await expect(polo.prompt({ prompt: 'x', model })).resolves.toBe(value)
  }
  expect(sent).toHaveLength(5); expect(starts).toBe(5)
})

// ---- POO-250: vision_input, image_generation, storage_binary, publish_binary ----
const ONE_PIXEL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
const PNG_DATA_URL = `data:image/png;base64,${ONE_PIXEL_PNG_B64}`
const ALL_V04_FEATURES: readonly HostFeature[] = [
  'single_query', 'cancel', 'status', 'storage', 'publish', 'model_selection',
  'image_generation', 'vision_input', 'storage_binary', 'publish_binary',
]

test('POO-250 vision_input: images forwarded only when host lists vision_input, otherwise dropped; invalid images rejected early', async () => {
  const sentWith = installCapturingStart(ALL_V04_FEATURES)
  await expect(polo.prompt({ prompt: 'describe', images: [PNG_DATA_URL] })).resolves.toBe(value)
  expect(sentWith).toEqual([{ prompt: 'describe', timeoutMs: 600_000, images: [PNG_DATA_URL] }])

  // Older host without vision_input: images dropped gracefully.
  const sentOld = installCapturingStart(['single_query', 'cancel', 'status', 'model_selection'])
  await expect(polo.prompt({ prompt: 'describe', images: [PNG_DATA_URL] })).resolves.toBe(value)
  expect(sentOld).toEqual([{ prompt: 'describe', timeoutMs: 600_000 }])
  expect('images' in sentOld[0]!).toBe(false)

  // Validation before touching host.
  const sentBad = installCapturingStart(ALL_V04_FEATURES)
  const over4MiB = `data:image/png;base64,${'A'.repeat(Math.ceil((4 * 1024 * 1024 + 3) / 3) * 4)}`
  const img38MiB = `data:image/jpeg;base64,${'A'.repeat(Math.ceil(3_984_588 / 3) * 4)}`
  for (const images of [[], ['https://example.com/a.png'], ['data:image/gif;base64,R0lGODlh'], Array(9).fill(PNG_DATA_URL), [over4MiB], Array(6).fill(img38MiB), 'not-array']) {
    await expect(polo.prompt({ prompt: 'x', images } as any)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(sentBad).toEqual([])
})

test('POO-250 image_generation: availability, validation, generate/batch, cancellation and degradation', async () => {
  // Older host without image_generation.
  install()
  expect(await polo.image.isAvailable()).toBe(false)
  await expect(polo.image.generate({ prompt: 'a cat' })).rejects.toMatchObject({ code: 'unsupported_host' })
  await expect(polo.image.batch({ items: [{ prompt: 'a cat' }] })).rejects.toMatchObject({ code: 'unsupported_host' })

  const imageCalls: Array<{ method: string; callId: string; input: unknown }> = []
  const sampleImage = {
    path: 'assets/img-1.png',
    mimeType: 'image/png' as const,
    bytes: 67,
    width: 1,
    height: 1,
    allImages: [
      { path: 'assets/img-1-1.png', mimeType: 'image/png' as const, bytes: 67, width: 1, height: 1 },
      { path: 'assets/img-1-2.png', mimeType: 'image/png' as const, bytes: 67, width: 1, height: 1 },
    ],
    requestId: crypto.randomUUID(),
    settlement: 'confirmed' as const,
  }
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES] } }),
    image: {
      generate: async (callId, input) => { imageCalls.push({ method: 'generate', callId, input }); return { ok: true, data: sampleImage } },
      batch: async (callId, input) => {
        imageCalls.push({ method: 'batch', callId, input })
        return {
          ok: true,
          data: {
            results: [{ index: 0, ok: true, result: sampleImage }, { index: 1, ok: false, code: 'image_failed' }],
            settlement: 'confirmed',
          },
        }
      },
    },
  })
  expect(await polo.image.isAvailable()).toBe(true)

  // Invalid inputs never reach host.
  for (const bad of [
    null, {}, { prompt: '' }, { prompt: '   ' }, { prompt: 'a'.repeat(8001) },
    { prompt: 'ok', size: '64x64' }, { prompt: 'ok', size: '4097x512' }, { prompt: 'ok', n: 0 }, { prompt: 'ok', n: 5 },
    { prompt: 'ok', referenceImagePaths: ['../a.png'] }, { prompt: 'ok', referenceImagePaths: ['a.png', 'b.png', 'c.png', 'd.png', 'e.png'] },
    { prompt: 'ok', outputDir: '../out' }, { prompt: 'ok', outputDir: 'a/b/c/d/e/f/g/h' },
    { prompt: 'ok', outputDir: ['a'.repeat(120), 'b'.repeat(120), 'c'.repeat(120), 'd'.repeat(90)].join('/') },
    { prompt: 'ok', responseFormat: 'b64_json' },
  ]) {
    await expect(polo.image.generate(bad as any)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  for (const badBatch of [{ items: [] }, { items: Array.from({ length: 21 }, () => ({ prompt: 'x' })) }, { items: [{ prompt: '' }] }]) {
    await expect(polo.image.batch(badBatch as any)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(imageCalls).toHaveLength(0)

  // Valid generate & batch.
  const generated = await polo.image.generate({ prompt: 'a cat', size: '1024x1024', n: 1, outputDir: 'assets/', referenceImagePaths: ['ref/cat.png'] })
  expect(generated).toEqual(sampleImage)
  const batchRes = await polo.image.batch({ items: [{ prompt: 'one' }, { prompt: 'two' }], model: 'doubao-seedream-5-5-261028' })
  expect(batchRes.results).toHaveLength(2)
  expect(batchRes.results[1]).toEqual({ index: 1, ok: false, code: 'image_failed' })
  expect(imageCalls).toHaveLength(2)

  // Pre-aborted signal never touches host; mid-flight abort calls host.cancel.
  const preAborted = new AbortController(); preAborted.abort()
  await expect(polo.image.generate({ prompt: 'x', signal: preAborted.signal })).rejects.toMatchObject({ code: 'request_cancelled' })
  expect(imageCalls).toHaveLength(2)

  let resolvePending!: (v: any) => void
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES] } }),
    image: {
      generate: async () => new Promise(r => { resolvePending = r }),
      batch: async () => ({ ok: true, data: { results: [], settlement: 'no_charge' } }),
    },
  })
  const controller = new AbortController()
  const inflight = polo.image.generate({ prompt: 'slow', signal: controller.signal })
  while (!resolvePending) await Bun.sleep(0)
  controller.abort()
  await Bun.sleep(0)
  expect(cancels).toBe(1)
  resolvePending({ ok: false, error: { code: 'request_cancelled' } })
  await expect(inflight).rejects.toMatchObject({ code: 'request_cancelled' })

  // Malformed reply shape -> unsupported_host.
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES] } }),
    image: {
      generate: async () => ({ ok: true, data: { path: 'a.png' } as any }),
      batch: async () => ({ ok: true, data: { bad: true } as any }),
    },
  })
  await expect(polo.image.generate({ prompt: 'x' })).rejects.toMatchObject({ code: 'unsupported_host' })
  await expect(polo.image.batch({ items: [{ prompt: 'x' }] })).rejects.toMatchObject({ code: 'unsupported_host' })
})

test('POO-250 storage_binary: readBytes/writeBytes validation and graceful degradation on older hosts', async () => {
  // 0.3.0 host has `storage` without `storage_binary`: text storage still available, binary methods unsupported_host.
  installCapabilities({ features: ['single_query', 'cancel', 'status', 'storage'] })
  expect(await polo.storage.isAvailable()).toBe(true)
  await expect(polo.storage.readBytes('assets/a.png')).rejects.toMatchObject({ code: 'unsupported_host' })
  await expect(polo.storage.writeBytes('assets/a.png', ONE_PIXEL_PNG_B64, 'image/png')).rejects.toMatchObject({ code: 'unsupported_host' })

  // 0.4.0 host with storage_binary.
  const calls: Array<{ method: string; args: unknown[] }> = []
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES] } }),
    storage: {
      info: async () => ({ ok: true, data: storageData.info as any }),
      list: async () => ({ ok: true, data: storageData.list as any }),
      read: async () => ({ ok: true, data: storageData.read as any }),
      write: async () => ({ ok: true, data: storageData.write as any }),
      remove: async () => ({ ok: true, data: storageData.remove as any }),
      reveal: async () => ({ ok: true, data: storageData.reveal as any }),
      readBytes: async path => { calls.push({ method: 'readBytes', args: [path] }); return { ok: true, data: { base64: ONE_PIXEL_PNG_B64, mimeType: 'image/png', modifiedAt: 10, bytes: 67 } } },
      writeBytes: async (path, base64, mimeType) => { calls.push({ method: 'writeBytes', args: [path, base64, mimeType] }); return { ok: true, data: { path, bytes: 67, modifiedAt: 11 } } },
    },
  })
  // Validation rejects bad MIME, bad base64, bad path with invalid_request, and >8 MiB with storage_too_large before host is touched.
  await expect(polo.storage.writeBytes('assets/a.exe', ONE_PIXEL_PNG_B64, 'application/octet-stream' as any)).rejects.toMatchObject({ code: 'invalid_request' })
  await expect(polo.storage.writeBytes('assets/a.png', 'not!base64', 'image/png')).rejects.toMatchObject({ code: 'invalid_request' })
  await expect(polo.storage.writeBytes('../a.png', ONE_PIXEL_PNG_B64, 'image/png')).rejects.toMatchObject({ code: 'invalid_request' })
  const over8MiB = 'A'.repeat(Math.ceil((8 * 1024 * 1024 + 3) / 3) * 4)
  await expect(polo.storage.writeBytes('assets/huge.png', over8MiB, 'image/png')).rejects.toMatchObject({ code: 'storage_too_large' })
  expect(calls).toHaveLength(0)

  expect(await polo.storage.writeBytes('assets/a.png', ONE_PIXEL_PNG_B64, 'image/png')).toEqual({ path: 'assets/a.png', bytes: 67, modifiedAt: 11 })
  expect(await polo.storage.readBytes('assets/a.png')).toEqual({ base64: ONE_PIXEL_PNG_B64, mimeType: 'image/png', modifiedAt: 10, bytes: 67 })
  expect(calls).toHaveLength(2)
})

test('POO-250 publish_binary: contentBase64, storagePath, verifyUrl, and degradation on older hosts', async () => {
  // Older host without publish_binary: binary/storagePath rejects unsupported_host; text-only strips verifyUrl.
  const oldCalls = installCapabilities({ features: ['single_query', 'cancel', 'status', 'publish'] })
  await expect(polo.publish.deploy({ name: 'App', files: [{ path: 'a.png', contentBase64: ONE_PIXEL_PNG_B64 }] })).rejects.toMatchObject({ code: 'unsupported_host' })
  await expect(polo.publish.deploy({ name: 'App', files: [{ path: 'a.png', storagePath: 'assets/a.png' }] })).rejects.toMatchObject({ code: 'unsupported_host' })
  await expect(polo.publish.deploy({ name: 'App', files: [{ path: 'index.html', content: '<h1>hi</h1>' }], verifyUrl: true })).resolves.toMatchObject({ projectId: 'p1' })
  expect(oldCalls).toHaveLength(1)
  expect('verifyUrl' in (oldCalls[0]!.args[0] as Record<string, unknown>)).toBe(false)

  // Newer host with publish_binary accepts all 3 file shapes and returns verified/verifyStatus.
  const newCalls = installCapabilities({
    features: [...ALL_V04_FEATURES],
    reply: () => ({ ok: true, data: { ...(publishData.deploy as any), verified: true, verifyStatus: 200 } }),
  })
  // Invalid file shapes (multiple sources or bad storagePath) rejected early.
  await expect(polo.publish.deploy({ name: 'App', files: [{ path: 'a.png', content: 'x', contentBase64: ONE_PIXEL_PNG_B64 } as any] })).rejects.toMatchObject({ code: 'invalid_request' })
  await expect(polo.publish.deploy({ name: 'App', files: [{ path: 'a.png', storagePath: '../escape.png' }] })).rejects.toMatchObject({ code: 'invalid_request' })
  expect(newCalls).toHaveLength(0)

  const deployed = await polo.publish.deploy({
    name: 'App',
    files: [
      { path: 'index.html', content: '<h1>hi</h1>' },
      { path: 'logo.png', contentBase64: ONE_PIXEL_PNG_B64, mimeType: 'image/png' },
      { path: 'assets/hero.png', storagePath: 'assets/hero.png' },
    ],
    verifyUrl: true,
  })
  expect(deployed).toMatchObject({ projectId: 'p1', verified: true, verifyStatus: 200 })
  expect(newCalls).toHaveLength(1)
})

// ---- POO-242: sandboxed Agent session + bundled app_skills ----
const ALL_POO242_FEATURES: readonly HostFeature[] = [...ALL_V04_FEATURES, 'session', 'app_skills', 'thinking_level']

// POO-277: maxSteps 0 means unlimited steps; 1–32 finite bounds unchanged.
test('POO-277 validSessionLimits: maxSteps 0 (unlimited) is valid; 1–32 pass; 33, negative, fractional and string fail', () => {
  expect(validSessionLimits({ maxSteps: 0 })).toBe(true)
  expect(validSessionLimits({ maxSteps: 1 })).toBe(true)
  expect(validSessionLimits({ maxSteps: 32 })).toBe(true)
  expect(validSessionLimits({ maxSteps: 16 })).toBe(true)
  expect(validSessionLimits({ maxSteps: 33 })).toBe(false)
  expect(validSessionLimits({ maxSteps: -1 })).toBe(false)
  expect(validSessionLimits({ maxSteps: 1.5 })).toBe(false)
  expect(validSessionLimits({ maxSteps: '8' })).toBe(false)
  // Unlimited coexists with the other limit fields untouched.
  expect(validSessionLimits({ maxSteps: 0, maxToolResultBytes: 4096, toolTimeoutMs: 5000, turnTimeoutMs: 600_000 })).toBe(true)
  expect(validSessionLimits({ maxSteps: 0, toolTimeoutMs: 100 })).toBe(false)
})

test('POO-242 app_skills: availability, listing, and older-host degradation', async () => {
  // Older host without app_skills.
  install({ info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES] } }) })
  expect(await polo.skills.isAvailable()).toBe(false)
  await expect(polo.skills.list()).rejects.toMatchObject({ code: 'unsupported_host' })

  const sampleSkills = [
    { slug: 'product-maker', name: 'product-maker', description: 'Make an app end-to-end' },
    { slug: 'polo-airdrop-deploy', name: 'polo-airdrop-deploy', description: 'Deploy static site' },
  ]
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_POO242_FEATURES] } }),
    skills: {
      list: async () => ({ ok: true, data: { skills: sampleSkills } }),
    },
  })
  expect(await polo.skills.isAvailable()).toBe(true)
  expect(await polo.skills.list()).toEqual({ skills: sampleSkills })
})

test('POO-242 session: older-host degradation, validation, multi-turn events, local JS tool callbacks, cancel and dispose', async () => {
  // Older host without session.
  install({ info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES] } }) })
  expect(await polo.session.isAvailable()).toBe(false)
  await expect(polo.session.create()).rejects.toMatchObject({ code: 'unsupported_host' })

  const eventListeners = new Set<(env: any) => void>()
  const toolListeners = new Set<(req: any) => void>()
  const submittedToolResults: Array<{ callId: string; result: any }> = []
  const createdInputs: any[] = []
  const cancelledTurns: Array<{ sessionId: string; turnId: string }> = []
  const disposedSessions: string[] = []
  let pendingPromptResolve: ((v: any) => void) | undefined

  const sampleSkill = { slug: 'product-maker', name: 'product-maker', description: 'End-to-end maker' }
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_POO242_FEATURES] } }),
    session: {
      create: async input => {
        createdInputs.push(structuredClone(input))
        return { ok: true, data: { sessionId: '11111111-1111-4111-8111-111111111111', bundledSkills: [sampleSkill] } }
      },
      prompt: async (sessionId, turnId, input) => {
        if (input.text === 'trigger-tool') {
          for (const l of eventListeners) {
            l({ sessionId, turnId, event: { type: 'step', index: 1 } })
            l({ sessionId, turnId, event: { type: 'tool_call', callId: 'tc-1', name: 'double_value', args: { n: 21 } } })
          }
          for (const l of toolListeners) {
            l({ sessionId, turnId, callId: 'tc-1', name: 'double_value', args: { n: 21 }, timeoutMs: 2000 })
          }
          // Wait for local handler to submit tool result
          for (let i = 0; i < 100 && submittedToolResults.length === 0; i++) await Bun.sleep(5)
          const res = submittedToolResults[0]
          for (const l of eventListeners) {
            l({ sessionId, turnId, event: { type: 'tool_result', callId: 'tc-1', name: 'double_value', ok: res!.result.ok, summary: res!.result.content } })
            l({ sessionId, turnId, event: { type: 'compaction', tokensBefore: 5000, tokensAfter: 1200, summary: 'Compacted summary' } })
            l({ sessionId, turnId, event: { type: 'text', text: 'Answer is 42', delta: false } })
            l({ sessionId, turnId, event: { type: 'done', text: 'Answer is 42', steps: 2, toolCalls: 1, settlement: 'confirmed' } })
          }
          return { ok: true, data: { status: 'completed', text: 'Answer is 42', steps: 2, toolCalls: 1, settlement: 'confirmed' } }
        }
        if (input.text === 'slow-turn') {
          return new Promise(r => { pendingPromptResolve = r })
        }
        return { ok: true, data: { status: 'completed', text: 'ok', steps: 1, toolCalls: 0, settlement: 'confirmed' } }
      },
      cancel: async (sessionId, turnId) => {
        cancelledTurns.push({ sessionId, turnId })
        return { ok: true, data: { accepted: true } }
      },
      getMessages: async () => ({
        ok: true,
        data: {
          messages: [
            { role: 'user', content: 'trigger-tool', at: 1 },
            { role: 'assistant', content: 'Answer is 42', at: 2 },
          ],
          summary: 'Compacted summary',
        },
      }),
      dispose: async sessionId => {
        disposedSessions.push(sessionId)
        return { ok: true, data: { disposed: true } }
      },
      onEvent: l => { eventListeners.add(l); return () => { eventListeners.delete(l) } },
      onToolCall: l => { toolListeners.add(l); return () => { toolListeners.delete(l) } },
      submitToolResult: async (callId, result) => {
        submittedToolResults.push({ callId, result })
        return { ok: true, data: { accepted: true } }
      },
    },
  })

  expect(await polo.session.isAvailable()).toBe(true)

  // Input validation rejects malformed options before touching host.
  for (const bad of [
    { projectDir: '../escape' },
    { projectDir: 'a/b/c/d/e/f/g' },
    { model: 'INVALID MODEL' },
    { hostTools: ['bash'] },
    { limits: { maxSteps: 99 } },
    { limits: { toolTimeoutMs: 100 } },
    { limits: { turnTimeoutMs: 1_800_001 } },
    { tools: [{ name: '1bad', description: 'x', parameters: {} }] },
    { compaction: { instructions: 'x'.repeat(4097) } },
    // POO-435: unknown thinking levels are rejected client-side.
    { thinkingLevel: 'louder' },
    { thinkingLevel: 3 },
  ]) {
    await expect(polo.session.create(bad as any)).rejects.toMatchObject({ code: 'invalid_request' })
  }
  expect(createdInputs).toHaveLength(0)

  const session = await polo.session.create({
    projectDir: 'projects/demo',
    // POO-435: an explicit thinking level rides the whitelist to the host.
    thinkingLevel: 'high',
    hostTools: ['file_sandbox', 'image_batch', 'preview_screenshot', 'publish_airdrop'],
    tools: [
      {
        name: 'double_value',
        description: 'Doubles n',
        parameters: { type: 'object', properties: { n: { type: 'number' } } },
        handler: async args => ({ doubled: Number(args.n) * 2 }),
      },
    ],
    // POO-252: turnTimeoutMs max rose 600_000 → 1_800_000 (30 min); the exact new max passes client validation.
    limits: { maxSteps: 8, maxToolResultBytes: 4096, toolTimeoutMs: 5000, turnTimeoutMs: 1_800_000 },
  })
  expect(session.sessionId).toBe('11111111-1111-4111-8111-111111111111')
  expect(session.bundledSkills).toEqual([sampleSkill])
  // Handler function must be stripped before IPC wire input.
  expect('handler' in createdInputs[0].tools[0]).toBe(false)
  // POO-435: the explicit thinking level reaches the host untouched.
  expect(createdInputs[0].thinkingLevel).toBe('high')

  const seenEvents: string[] = []
  const turn = session.prompt('trigger-tool')
  turn.onEvent(e => seenEvents.push(e.type))
  const res = await turn.result
  expect(res).toEqual({ status: 'completed', text: 'Answer is 42', steps: 2, toolCalls: 1, settlement: 'confirmed' })
  expect(seenEvents).toEqual(['step', 'tool_call', 'tool_result', 'compaction', 'text', 'done'])
  expect(submittedToolResults).toEqual([{ callId: 'tc-1', result: { ok: true, content: '{"doubled":42}' } }])
  expect(session.summary).toBe('Compacted summary')
  expect(session.messages.length).toBeGreaterThanOrEqual(2)

  const snapshot = await session.getMessages()
  expect(snapshot.summary).toBe('Compacted summary')
  expect(snapshot.messages).toHaveLength(2)

  // Cancellation of an in-flight turn.
  const slow = session.prompt('slow-turn')
  while (!pendingPromptResolve) await Bun.sleep(1)
  await slow.cancel()
  expect(cancelledTurns).toHaveLength(1)
  pendingPromptResolve({ ok: true, data: { status: 'cancelled', text: '', steps: 0, toolCalls: 0, settlement: 'no_charge' } })
  expect(await slow.result).toMatchObject({ status: 'cancelled' })

  // Dispose cleans up listeners and rejects subsequent calls with session_disposed.
  await session.dispose()
  await session.dispose()
  expect(disposedSessions).toEqual(['11111111-1111-4111-8111-111111111111'])
  expect(toolListeners.size).toBe(0)
  await expect(session.getMessages()).rejects.toMatchObject({ code: 'session_disposed' })
  await expect(session.prompt('after-dispose').result).rejects.toMatchObject({ code: 'session_disposed' })
})

// POO-435 review M5: an older host that does not list the `thinking_level`
// feature receives the create request WITHOUT the key (the older host would
// reject unknown keys with invalid_request); a current host gets it verbatim.
test('POO-435 review M5: thinkingLevel dropped on a host without the thinking_level feature, passed through on one that lists it', async () => {
  const createdInputs: any[] = []
  const minimalSession = {
    create: async input => {
      createdInputs.push(structuredClone(input))
      return { ok: true, data: { sessionId: '22222222-2222-4222-8222-222222222222', bundledSkills: [] } }
    },
    prompt: async () => ({ ok: true, data: { status: 'completed', text: 'ok', steps: 1, toolCalls: 0, settlement: 'confirmed' } }),
    cancel: async () => ({ ok: true, data: { accepted: true } }),
    getMessages: async () => ({ ok: true, data: { messages: [], summary: null } }),
    dispose: async () => ({ ok: true, data: { disposed: true } }),
    onEvent: () => () => {},
    onToolCall: () => () => {},
    submitToolResult: async () => ({ ok: true, data: { accepted: true } }),
  }

  // Old host: session works, thinkingLevel key is gone from the wire input.
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_V04_FEATURES, 'session', 'app_skills'] } }),
    session: minimalSession,
  })
  const oldSession = await polo.session.create({ projectDir: 'projects/demo', thinkingLevel: 'max' })
  expect(oldSession.sessionId).toBe('22222222-2222-4222-8222-222222222222')
  expect(createdInputs).toHaveLength(1)
  expect('thinkingLevel' in createdInputs[0]!).toBe(false)
  await oldSession.dispose()

  // Current host: the level is forwarded verbatim.
  createdInputs.length = 0
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_POO242_FEATURES] } }),
    session: minimalSession,
  })
  const newSession = await polo.session.create({ projectDir: 'projects/demo', thinkingLevel: 'max' })
  expect(newSession.sessionId).toBe('22222222-2222-4222-8222-222222222222')
  expect(createdInputs).toHaveLength(1)
  expect(createdInputs[0]!.thinkingLevel).toBe('max')
  await newSession.dispose()
})

test('POO-242 session: session_busy rejection does not pollute cached session.messages', async () => {
  let rejectBusy = false
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_POO242_FEATURES] } }),
    session: {
      create: async () => ({ ok: true, data: { sessionId: '33333333-3333-4333-8333-333333333333', bundledSkills: [] } }),
      prompt: async () => {
        if (rejectBusy) return { ok: false, error: { code: 'session_busy' } }
        return { ok: true, data: { status: 'completed', text: 'first-reply', steps: 1, toolCalls: 0, settlement: 'confirmed' } }
      },
      cancel: async () => ({ ok: true, data: { accepted: true } }),
      getMessages: async () => ({ ok: true, data: { messages: [], summary: null } }),
      dispose: async () => ({ ok: true, data: { disposed: true } }),
      onEvent: () => () => {},
      onToolCall: () => () => {},
      submitToolResult: async () => ({ ok: true, data: { accepted: true } }),
    },
  })

  const session = await polo.session.create({})
  await session.prompt('first').result
  expect(session.messages.map(m => m.content)).toEqual(['first'])

  rejectBusy = true
  await expect(session.prompt('should-not-stick').result).rejects.toMatchObject({ code: 'session_busy' })
  expect(session.messages.map(m => m.content)).toEqual(['first'])
  await session.dispose()
})

test('POO-242 session: local JS tool handler errors and timeouts are isolated and reported cleanly', async () => {
  const toolListeners = new Set<(req: any) => void>()
  const submitted: Array<{ callId: string; result: any }> = []
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: [...ALL_POO242_FEATURES] } }),
    session: {
      create: async () => ({ ok: true, data: { sessionId: '22222222-2222-4222-8222-222222222222', bundledSkills: [] } }),
      prompt: async () => ({ ok: true, data: { status: 'completed', text: 'done', steps: 1, toolCalls: 2, settlement: 'confirmed' } }),
      cancel: async () => ({ ok: true, data: { accepted: true } }),
      getMessages: async () => ({ ok: true, data: { messages: [], summary: null } }),
      dispose: async () => ({ ok: true, data: { disposed: true } }),
      onEvent: () => () => {},
      onToolCall: l => { toolListeners.add(l); return () => { toolListeners.delete(l) } },
      submitToolResult: async (callId, result) => { submitted.push({ callId, result }); return { ok: true, data: { accepted: true } } },
    },
  })
  const session = await polo.session.create({
    tools: [
      { name: 'boom', description: 'Throws', parameters: {}, handler: async () => { throw new Error('boom-detail') } },
      { name: 'huge', description: 'Huge output', parameters: {}, handler: async () => 'x'.repeat(2048) },
    ],
    limits: { maxToolResultBytes: 1024, toolTimeoutMs: 1000 },
  })
  for (const l of toolListeners) {
    l({ sessionId: session.sessionId, turnId: 't1', callId: 'c-boom', name: 'boom', args: {} })
    l({ sessionId: session.sessionId, turnId: 't1', callId: 'c-huge', name: 'huge', args: {} })
  }
  for (let i = 0; i < 100 && submitted.length < 2; i++) await Bun.sleep(5)
  expect(submitted.find(s => s.callId === 'c-boom')).toEqual({ callId: 'c-boom', result: { ok: false, content: 'boom-detail' } })
  const huge = submitted.find(s => s.callId === 'c-huge')
  expect(huge?.result.ok).toBe(true)
  expect(huge?.result.truncated).toBe(true)
  expect(huge?.result.content.length).toBeLessThanOrEqual(1024)
  await session.dispose()
})

test('BRC-04-SDK: a failed AI reply carries the validated settlement annex (passthrough / absent / malformed dropped)', async () => {
  // A new host annexes `pending` to a failed query: the product code AND the
  // metering visibility both survive.
  install({ start: async () => ({ ok: false, error: { code: 'host_failed', settlement: 'pending' } }) })
  let error = await polo.prompt({ prompt: 'x' }).catch((e: unknown) => e)
  expect(error).toBeInstanceOf(PoloError)
  expect((error as PoloError).code).toBe('host_failed')
  expect((error as PoloError).settlement).toBe('pending')

  // An unknown-valued annex is dropped, never surfaced: the code stays.
  install({ start: async () => ({ ok: false, error: { code: 'host_failed', settlement: 'bogus' } }) })
  error = await polo.prompt({ prompt: 'x' }).catch((e: unknown) => e)
  expect((error as PoloError).code).toBe('host_failed')
  expect((error as PoloError).settlement).toBeUndefined()

  // A 0.4.2-style host sends no annex: it parses as undefined.
  install({ start: async () => ({ ok: false, error: { code: 'insufficient_credit' } }) })
  error = await polo.prompt({ prompt: 'x' }).catch((e: unknown) => e)
  expect((error as PoloError).code).toBe('insufficient_credit')
  expect((error as PoloError).settlement).toBeUndefined()

  // Success replies are untouched by the annex logic.
  install()
  const result = await polo.prompt({ prompt: 'x' })
  expect(result).toBe(value)
})

test('BRC-04-SDK: image batch failed items pass the settlement annex through; a malformed annex is dropped without losing the code', async () => {
  const sampleImage = {
    path: 'assets/img-1.png', mimeType: 'image/png' as const, bytes: 67, requestId: crypto.randomUUID(), settlement: 'confirmed' as const,
  }
  install({
    info: async () => ({ ok: true, data: { protocolVersion: 1, features: ['single_query', 'cancel', 'status', 'image_generation'] } }),
    image: {
      generate: async () => ({ ok: true, data: sampleImage }),
      batch: async () => ({
        ok: true,
        data: {
          results: [
            { index: 0, ok: false, code: 'image_failed', settlement: 'unknown' },
            { index: 1, ok: true, result: sampleImage },
            { index: 2, ok: false, code: 'request_cancelled' },
            { index: 3, ok: false, code: 'image_failed', settlement: 'bogus' },
          ],
          settlement: 'unknown',
        },
      }),
    },
  })
  expect(await polo.image.isAvailable()).toBe(true)
  const batch = await polo.image.batch({ items: [{ prompt: 'a' }, { prompt: 'b' }, { prompt: 'c' }, { prompt: 'd' }] })
  expect(batch.results[0]).toEqual({ index: 0, ok: false, code: 'image_failed', settlement: 'unknown' })
  expect(batch.results[1]).toMatchObject({ index: 1, ok: true })
  expect(batch.results[2]).toEqual({ index: 2, ok: false, code: 'request_cancelled' })
  // The malformed annex is dropped; the item keeps its stable code.
  expect(batch.results[3]).toEqual({ index: 3, ok: false, code: 'image_failed' })
})
