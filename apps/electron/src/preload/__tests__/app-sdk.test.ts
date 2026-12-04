import { beforeEach, describe, expect, mock, test } from 'bun:test'
import { SDK_CHANNEL } from '../../../../../packages/sdk/src/protocol'
import type { AppSdkHost, Reply } from '../../../../../packages/sdk/src/protocol'

/**
 * POO-229: the isolated preload is the first filter in front of the SDK
 * bridge. It must validate with the SDK's own rules before anything reaches
 * IPC and must send the exact wire shape Main's key check expects
 * (`{ action }` or `{ action, input }`, then the one-use attach nonce).
 */
const invocations: { channel: string; args: unknown[] }[] = []
// A holder object: TypeScript does not track assignments made inside the mock's closures.
const captured: { exposed?: { name: string; value: unknown } } = {}
let reply: unknown = { ok: true, data: 'main-reply' }
let ipcFails = false
const removeListener = mock(() => {})
mock.module('electron', () => ({
  contextBridge: { exposeInMainWorld: (name: string, value: unknown) => { captured.exposed = { name, value } } },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      invocations.push({ channel, args })
      if (ipcFails) throw new Error('ipc gone')
      return reply
    },
    on: mock(() => {}),
    removeListener,
  },
}))

let sequence = 0
/** Each call evaluates the preload afresh with its own argv and frame role (Bun caches modules per URL, so the query is unique). */
async function load(nonce: string, mainFrame = true): Promise<AppSdkHost | undefined> {
  delete captured.exposed
  process.argv = ['bun', 'app-sdk-preload', ...(nonce ? [`--polo-app-sdk-attach=${nonce}`] : [])]
  Object.defineProperty(process, 'isMainFrame', { value: mainFrame, configurable: true, writable: true })
  await import(`../app-sdk?load=${++sequence}`)
  // Re-widen: the `delete` above narrowed the property for this function's flow.
  return (captured as { exposed?: { name: string; value: unknown } }).exposed?.value as AppSdkHost | undefined
}
const TOKEN = 'airdrop_' + 'a'.repeat(32)
const FILES = [{ path: 'index.html', content: '<h1>x</h1>' }]
const invalid: Reply<never> = { ok: false, error: { code: 'invalid_request' } }

beforeEach(() => { invocations.length = 0; ipcFails = false; reply = { ok: true, data: 'main-reply' } })

describe('app-sdk preload (main frame)', () => {
  let host: AppSdkHost
  beforeEach(async () => { host = (await load('nonce-1'))! })

  test('exposes one frozen poloAppHost with frozen capability members', async () => {
    expect(captured.exposed?.name).toBe('poloAppHost')
    expect(Object.isFrozen(host)).toBe(true)
    expect(Object.isFrozen(host.storage)).toBe(true)
    expect(Object.isFrozen(host.publish)).toBe(true)
    expect(host.storage && Object.keys(host.storage).sort()).toEqual(['info', 'list', 'read', 'readBytes', 'remove', 'reveal', 'write', 'writeBytes'])
    expect(host.publish && Object.keys(host.publish).sort()).toEqual(['bind', 'bindWithToken', 'deploy', 'forget', 'setVisibility', 'status'])
  })

  test('sends storage actions on the SDK channel with the attach nonce and the exact input shape', async () => {
    // The preload has no reply types of its own to enforce, so compare at the wire level.
    const wire = (pending: Promise<Reply<unknown>>) => pending
    expect(await wire(host.storage!.info())).toEqual({ ok: true, data: 'main-reply' })
    expect(await wire(host.storage!.list(''))).toEqual({ ok: true, data: 'main-reply' })
    await host.storage!.list('saves')
    await host.storage!.read('saves/a.json')
    await host.storage!.write('saves/a.json', '你好')
    await host.storage!.remove('saves')
    await host.storage!.reveal('saves/a.json')
    expect(invocations).toEqual([
      { channel: SDK_CHANNEL, args: [{ action: 'storage.info' }, 'nonce-1'] },
      { channel: SDK_CHANNEL, args: [{ action: 'storage.list', input: '' }, 'nonce-1'] },
      { channel: SDK_CHANNEL, args: [{ action: 'storage.list', input: 'saves' }, 'nonce-1'] },
      { channel: SDK_CHANNEL, args: [{ action: 'storage.read', input: 'saves/a.json' }, 'nonce-1'] },
      { channel: SDK_CHANNEL, args: [{ action: 'storage.write', input: { path: 'saves/a.json', content: '你好' } }, 'nonce-1'] },
      { channel: SDK_CHANNEL, args: [{ action: 'storage.remove', input: 'saves' }, 'nonce-1'] },
      { channel: SDK_CHANNEL, args: [{ action: 'storage.reveal', input: 'saves/a.json' }, 'nonce-1'] },
    ])
  })

  test('refuses invalid storage paths and content before anything reaches IPC', async () => {
    for (const path of ['..', '../x', '/abs', 'a\\b', 'a/./b', '.hidden', '', 'x'.repeat(513), 42 as unknown as string, null as unknown as string, undefined as unknown as string]) {
      expect(await host.storage!.read(path)).toEqual(invalid)
      expect(await host.storage!.remove(path)).toEqual(invalid)
      expect(await host.storage!.reveal(path)).toEqual(invalid)
      expect(await host.storage!.write(path, 'x')).toEqual(invalid)
    }
    // `list` alone accepts the root (the SDK substitutes it for an omitted argument); the preload itself is strict.
    expect(await host.storage!.list(undefined as unknown as string)).toEqual(invalid)
    invocations.length = 0
    for (const path of ['..', '/abs', 'a//b', '.env']) expect(await host.storage!.list(path)).toEqual(invalid)
    for (const content of ['bad \ud800', 42 as unknown as string, null as unknown as string]) expect(await host.storage!.write('ok.txt', content)).toEqual(invalid)
    expect(invocations).toHaveLength(0)
  })

  test('sends publish actions with the exact input shape and forwards nothing else', async () => {
    await host.publish!.status()
    await host.publish!.bind()
    await host.publish!.bindWithToken(TOKEN)
    await host.publish!.deploy({ name: 'Game', files: FILES })
    await host.publish!.setVisibility('p1', false)
    await host.publish!.forget()
    expect(invocations.map(call => call.args[0])).toEqual([
      { action: 'publish.status' }, { action: 'publish.bind' }, { action: 'publish.bindWithToken', input: TOKEN },
      { action: 'publish.deploy', input: { name: 'Game', files: FILES } }, { action: 'publish.setVisibility', input: { projectId: 'p1', isPublic: false } }, { action: 'publish.forget' },
    ])
    expect(invocations.every(call => call.channel === SDK_CHANNEL && call.args[1] === 'nonce-1')).toBe(true)
    invocations.length = 0
    for (const token of ['short', 'airdrop_' + 'A'.repeat(32), `${TOKEN}\n`, 42 as unknown as string]) expect(await host.publish!.bindWithToken(token)).toEqual(invalid)
    for (const input of [{ name: '', files: FILES }, { name: 'x', files: [] }, { name: 'x', files: [{ path: '../x', content: 'y' }] }, { name: 'x', files: FILES, token: 'steal' }, null as unknown as never]) {
      expect(await host.publish!.deploy(input)).toEqual(invalid)
    }
    expect(await host.publish!.setVisibility('', true)).toEqual(invalid)
    expect(await host.publish!.setVisibility('p1', 'true' as unknown as boolean)).toEqual(invalid)
    expect(invocations).toHaveLength(0)
  })

  test('passes Main replies through unchanged and reports a failed IPC as host_unavailable', async () => {
    reply = { ok: false, error: { code: 'storage_not_found' } }
    expect(await host.storage!.read('a.txt')).toEqual({ ok: false, error: { code: 'storage_not_found' } })
    ipcFails = true
    expect(await host.storage!.info()).toEqual({ ok: false, error: { code: 'host_unavailable' } })
    expect(await host.publish!.deploy({ name: 'Game', files: FILES })).toEqual({ ok: false, error: { code: 'host_unavailable' } })
    // A failed IPC is not retried.
    expect(invocations).toHaveLength(3)
  })

  test('leaves the AI surface exactly as it was', async () => {
    expect(await host.start('not-a-uuid', { prompt: 'x' })).toEqual(invalid)
    expect(await host.cancel('')).toEqual(invalid)
    expect(await host.start('not-a-uuid', { prompt: 'x', apiKey: 'leak' } as never)).toEqual(invalid)
    expect(invocations).toHaveLength(0)
    const callId = crypto.randomUUID()
    await host.start(callId, { prompt: 'x', timeoutMs: 600_000 })
    await host.cancel(callId)
    expect(invocations.map(call => call.args[0])).toEqual([{ action: 'start', callId, input: { prompt: 'x', timeoutMs: 600_000 } }, { action: 'cancel', callId }])
    expect(invocations.every(call => call.args[1] === 'nonce-1')).toBe(true)
    // Status listeners are still filtered by call ID and phase, and unsubscribe cleanly.
    const seen: unknown[] = []
    const off = host.onStatus(event => seen.push(event))
    off()
    expect(removeListener).toHaveBeenCalledTimes(1)
    expect(seen).toEqual([])
  })
})

describe('app-sdk preload (frame role and missing ticket)', () => {
  test('exposes nothing outside the main frame', async () => {
    expect(await load('nonce-2', false)).toBeUndefined()
  })

  test('still serves the main frame without a ticket, but then sends no nonce for Main to refuse', async () => {
    const unticketed = (await load('', true))!
    await unticketed.storage!.info()
    await unticketed.publish!.status()
    expect(invocations).toEqual([
      { channel: SDK_CHANNEL, args: [{ action: 'storage.info' }, undefined] },
      { channel: SDK_CHANNEL, args: [{ action: 'publish.status' }, undefined] },
    ])
  })
})
