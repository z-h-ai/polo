import { describe, expect, it } from 'bun:test'

import { WsRpcClient as SERVER_CORE_BARREL_WS_RPC_CLIENT } from '@polo-ai/server-core/transport'
import { RPC_CHANNELS as PROTOCOL_RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'
import { SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, SHELL_OPEN_PATH_CHANNEL } from '../shared/shell-channels'
import * as sharedTypes from '../shared/types'
import { WsRpcClient } from '../transport/client'
import { CHANNEL_MAP } from '../transport/channel-map'

/**
 * POO-422 (rules 02/03) — value-level assertions for the zod-free leaf
 * modules the preload graph imports: the same wire values and the same module
 * instances reach every importer (rule 04), so de-barreling changed no
 * behavior.
 *
 * The no-runtime-barrel STRUCTURE of the preload graph is not checked here
 * (the regex scan this test used to carry was fragile and only covered a
 * hardcoded file list); it is enforced by the `no-restricted-imports` entries
 * in apps/electron/eslint.config.mjs (POO-422 review: eslint is the repo's
 * established import-source guard — POO-403 R1) and, on the built artifact,
 * by the zod gate in scripts/assert-production-electron-output.ts.
 */

describe('POO-422 preload leaf modules', () => {
  it('types.ts re-exports the shell channels from the leaf (same module instance)', () => {
    expect(sharedTypes.SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL).toBe(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL)
    expect(sharedTypes.SHELL_OPEN_PATH_CHANNEL).toBe(SHELL_OPEN_PATH_CHANNEL)
    expect(SHELL_OPEN_PATH_CHANNEL).toBe('__shell:openPath')
    expect(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL).toBe('__shell:showItemInFolder')
  })

  it('transport/client.ts re-exports the server-core WsRpcClient identity', () => {
    // The same class object the barrel exports — the re-export moved to the
    // leaf specifier, not to a different binding (rule 04).
    expect(WsRpcClient).toBe(SERVER_CORE_BARREL_WS_RPC_CLIENT)
  })

  it('channel-map dispatches through the protocol channels leaf singleton', () => {
    // The values must be the wire-format channel strings (behavior unchanged,
    // rule 04) and the exact same RPC_CHANNELS object the leaf exports.
    expect(CHANNEL_MAP.getSessions.channel).toBe(PROTOCOL_RPC_CHANNELS.sessions.GET)
    expect(CHANNEL_MAP.sendMessage.channel).toBe(PROTOCOL_RPC_CHANNELS.sessions.SEND_MESSAGE)
    expect(CHANNEL_MAP.adminLogin.channel).toBe(PROTOCOL_RPC_CHANNELS.admin.LOGIN)
    expect(CHANNEL_MAP.onSessionEvent.channel).toBe(PROTOCOL_RPC_CHANNELS.sessions.EVENT)
  })
})
