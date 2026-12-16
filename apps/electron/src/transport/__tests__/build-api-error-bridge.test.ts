import { describe, expect, it } from 'bun:test'
import type { RpcClient } from '@polo-ai/server-core/transport'
import { buildClientApi } from '../build-api'
import { CHANNEL_MAP } from '../channel-map'
import { RPC_CHANNELS } from '../../shared/types'
import { readRpcErrorCode, stripRpcErrorCodeFromMessage } from '../../shared/rpc-error-bridge'

/**
 * POO-108 F2: the electron context bridge re-creates a rejected native Error
 * in the destination context from its MESSAGE alone
 * (`electron_api_context_bridge.cc`), so a server-coded error crosses as a
 * bare `new Error(message)` and the renderer's error mapping degraded to
 * the generic text. Coded channels opt into message carriage; these tests
 * simulate the crossing exactly and pin the recovered contract.
 *
 * POO-205: the Enterprise Knowledge Base was retired in favor of the
 * project shared-file area, so the assertions now ride the project-context
 * (pc_*) channels — the surviving consumers of the same mechanism. The final
 * test pins the retirement: no kb* channel remains in the channel map.
 */

/**
 * The context-bridge crossing for a promise rejection: a native Error is
 * re-created in the destination context from its message alone; any other
 * cloneable value keeps its shape.
 */
function bridgeCross(value: unknown): unknown {
  if (value instanceof Error) return new Error(value.message)
  return JSON.parse(JSON.stringify(value))
}

/** A client whose invoke always rejects with the given value. */
function rejectingClient(rejection: unknown): RpcClient {
  return {
    invoke: () => Promise.reject(rejection),
    on: () => () => {},
  } as unknown as RpcClient
}

const CODED_FAILURE = Object.assign(
  new Error('The project library is not ready yet'),
  { code: 'pc_library_not_ready' },
)

describe('buildClientApi coded-error bridge', () => {
  it('delivers a pc channel error whose code survives the context bridge', async () => {
    const api = buildClientApi(rejectingClient(CODED_FAILURE), CHANNEL_MAP)
    const bridged = bridgeCross(await api.pcListCapabilities({ workspaceId: 'ws', productSpaceId: 'space-1', projectId: 'project-1' }).then(
      () => { throw new Error('expected rejection') },
      error => error,
    )) as Error

    // The crossing itself still erases the code property — the message
    // carriage is what the renderer reads.
    expect((bridged as { code?: string }).code).toBeUndefined()
    const code = readRpcErrorCode(bridged)
    expect(code).toBe('pc_library_not_ready')
    expect(stripRpcErrorCodeFromMessage(bridged.message)).toBe('The project library is not ready yet')
  })

  it('keeps every pc channel opted in', () => {
    for (const [method, entry] of Object.entries(CHANNEL_MAP)) {
      if (!method.startsWith('pc')) continue
      expect(entry.type).toBe('invoke')
      expect((entry as { codedErrors?: boolean }).codedErrors).toBe(true)
    }
    expect(CHANNEL_MAP.pcListCapabilities.channel).toBe(RPC_CHANNELS.projectContext.LIST_CAPABILITIES)
  })

  it('POO-205 retires every kb channel from the channel map', () => {
    const kbMethods = Object.keys(CHANNEL_MAP).filter(method => method.startsWith('kb'))
    expect(kbMethods).toEqual([])
  })

  it('leaves a channel without codedErrors untouched — same error object, no marker', async () => {
    const api = buildClientApi(rejectingClient(CODED_FAILURE), CHANNEL_MAP)
    const error = await api.getSessions().then(
      () => { throw new Error('expected rejection') },
      e => e,
    ) as Error
    // The exact rejection passes through: live code intact, message bare.
    expect(error).toBe(CODED_FAILURE)
    expect(error.message).toBe('The project library is not ready yet')
  })

  it('leaves a code-less failure on a coded channel unchanged', async () => {
    // POO-383 note: the message must NOT start with one of the bridge's
    // transport-prefix families ('Not connected (', 'Connection lost',
    // 'Request timeout (', …) — those now intentionally map onto their
    // whitelist codes. A genuinely code-less message stays code-less.
    const bare = new Error('pc.LIST_CAPABILITIES blew up (30000ms)')
    const api = buildClientApi(rejectingClient(bare), CHANNEL_MAP)
    const error = await api.pcListCapabilities({ workspaceId: 'ws', productSpaceId: 'space-1', projectId: 'project-1' }).then(
      () => { throw new Error('expected rejection') },
      e => e,
    ) as Error
    expect(error).toBe(bare)
    expect(readRpcErrorCode(error)).toBeNull()
  })

  it('POO-383: a code-less TRANSPORT message maps onto its whitelist code', async () => {
    const bare = new Error('Request timeout: pc.LIST_CAPABILITIES (30000ms)')
    const api = buildClientApi(rejectingClient(bare), CHANNEL_MAP)
    const error = await api.pcListCapabilities({ workspaceId: 'ws', productSpaceId: 'space-1', projectId: 'project-1' }).then(
      () => { throw new Error('expected rejection') },
      e => e,
    ) as Error
    expect(error).toBe(bare)
    expect(readRpcErrorCode(error)).toBe('CLIENT_REQUEST_TIMEOUT')
  })
})
