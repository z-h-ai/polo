/**
 * POO-391 U3 · input:changed broadcast contract.
 *
 * Every input:set* write handler must push `input:changed` to ALL windows
 * exactly once, with a payload carrying the FRESHEST triple
 * (`{ autoCapitalisation, sendMessageKey, spellCheck }` — the same shape as
 * the renderer's inputSettingsAtom), read from the config store AFTER the
 * write. Get/set handlers share the same storage, so the assertions below
 * prove the payload is the post-write truth, not the request echo.
 */
import { beforeAll, describe, expect, it } from 'bun:test'
import { join } from 'path'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'

// Point POLO_AI_CONFIG_DIR at a scratch dir BEFORE any app module loads —
// CONFIG_DIR is computed at module-load time (packages/shared/src/config/
// paths.ts), so every import below must stay dynamic. A minimal valid
// config.json must exist BEFORE the first write: updateStoredConfig is a
// no-op when the file is absent.
const scratchRoot = mkdtempSync(join(tmpdir(), 'polo-u3-input-changed-'))
const scratchConfigDir = join(scratchRoot, 'private-config')
process.env.POLO_AI_CONFIG_DIR = scratchConfigDir

const { registerSettingsHandlers } = await import('../settings')
const { RPC_CHANNELS } = await import('@polo-ai/shared/protocol')
const { getAutoCapitalisation, getSendMessageKey, getSpellCheck } = await import('@polo-ai/shared/config/storage')

import type { RpcServer } from '@polo-ai/server-core/transport'
import type { RequestContext } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../../handler-deps'

interface FakeServerState {
  handlers: Map<string, (ctx: RequestContext, ...args: never[]) => Promise<unknown> | unknown>
  pushes: Array<{ channel: string; target: unknown; args: unknown[] }>
}

function makeFakeServer(): FakeServerState & RpcServer {
  const state: FakeServerState = { handlers: new Map(), pushes: [] }
  const server = {
    handle(channel: string, handler: (ctx: RequestContext, ...args: never[]) => Promise<unknown> | unknown) {
      state.handlers.set(channel, handler)
    },
    push(channel: string, target: unknown, ...args: unknown[]) {
      state.pushes.push({ channel, target, args })
    },
    async invokeClient() { return undefined },
    hasClientCapability() { return false },
    findClientsWithCapability() { return [] },
  } as unknown as RpcServer
  return Object.assign(server, { handlers: state.handlers, pushes: state.pushes })
}

describe('input:changed broadcast (POO-391 U3)', () => {
  const server = makeFakeServer()
  const ctx = {
    clientId: 'u3-input-test-client',
    workspaceId: 'u3-ws',
    webContentsId: null,
    signal: new AbortController().signal,
  } as RequestContext

  const call = async (channel: string, ...args: unknown[]) => {
    const handler = server.handlers.get(channel)
    expect(handler).toBeTruthy()
    const result = await handler!(ctx, ...(args as never[]))
    // The broadcast reads the store via a dynamic import — one tick later.
    await new Promise(resolve => setTimeout(resolve, 0))
    return { result, push: server.pushes.at(-1) }
  }

  beforeAll(() => {
    mkdirSync(scratchConfigDir, { recursive: true })
    writeFileSync(join(scratchConfigDir, 'config.json'), JSON.stringify({ workspaces: [] }))
    registerSettingsHandlers(server, { sessionManager: {}, platform: { appRootPath: scratchRoot, resourcesPath: scratchRoot, isPackaged: false } } as unknown as HandlerDeps)
  })

  it('input:setSendMessageKey pushes input:changed once with the freshest triple', async () => {
    const { push } = await call(RPC_CHANNELS.input.SET_SEND_MESSAGE_KEY, 'cmd-enter')
    expect(push!.channel).toBe(RPC_CHANNELS.input.CHANGED)
    expect(push!.target).toEqual({ to: 'all' })
    expect(push!.args[0]).toMatchObject({ sendMessageKey: 'cmd-enter' })
    expect(push!.args).toEqual([{
      autoCapitalisation: getAutoCapitalisation(),
      sendMessageKey: getSendMessageKey(),
      spellCheck: getSpellCheck(),
    }])
    expect(server.pushes.filter(p => p.channel === RPC_CHANNELS.input.CHANGED).length).toBe(1)
  })

  it('input:setSpellCheck pushes the post-write truth (not the request echo)', async () => {
    const { push } = await call(RPC_CHANNELS.input.SET_SPELL_CHECK, true)
    expect(push!.channel).toBe(RPC_CHANNELS.input.CHANGED)
    expect(push!.args[0]).toMatchObject({ spellCheck: true, sendMessageKey: 'cmd-enter' })
    // The payload mirrors the store's current values exactly.
    expect(push!.args).toEqual([{
      autoCapitalisation: getAutoCapitalisation(),
      sendMessageKey: getSendMessageKey(),
      spellCheck: getSpellCheck(),
    }])
  })

  it('input:setAutoCapitalisation pushes the post-write truth', async () => {
    const { push } = await call(RPC_CHANNELS.input.SET_AUTO_CAPITALISATION, true)
    expect(push!.channel).toBe(RPC_CHANNELS.input.CHANGED)
    expect(push!.args[0]).toMatchObject({ autoCapitalisation: true })
    expect(push!.args).toEqual([{
      autoCapitalisation: getAutoCapitalisation(),
      sendMessageKey: getSendMessageKey(),
      spellCheck: getSpellCheck(),
    }])
  })

  it('get handlers push nothing', async () => {
    server.pushes.length = 0
    await call(RPC_CHANNELS.input.GET_AUTO_CAPITALISATION)
    await call(RPC_CHANNELS.input.GET_SEND_MESSAGE_KEY)
    await call(RPC_CHANNELS.input.GET_SPELL_CHECK)
    expect(server.pushes.length).toBe(0)
  })

  it('tools:getCapabilityGates returns the cached remote-disable bits', async () => {
    const generativeUi = await import('@polo-ai/shared/config/generative-ui')
    // Falsify the cached remote capability: both tracks disabled.
    generativeUi.setGenerativeUiRemoteCapability({ generativeUI: { inline: false, canvas: false } })
    expect((await call(RPC_CHANNELS.tools.GET_CAPABILITY_GATES)).result).toEqual({ inline: true, canvas: true })

    generativeUi.setGenerativeUiRemoteCapability({ generativeUI: { inline: false } })
    expect((await call(RPC_CHANNELS.tools.GET_CAPABILITY_GATES)).result).toEqual({ inline: true, canvas: false })

    generativeUi.setGenerativeUiRemoteCapability(undefined)
    expect((await call(RPC_CHANNELS.tools.GET_CAPABILITY_GATES)).result).toEqual({ inline: false, canvas: false })
  })
})
