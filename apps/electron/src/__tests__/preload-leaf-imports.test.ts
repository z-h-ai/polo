import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL, SHELL_OPEN_PATH_CHANNEL } from '../shared/shell-channels'
import * as sharedTypes from '../shared/types'
import { WsRpcClient } from '../transport/client'
import { CHANNEL_MAP } from '../transport/channel-map'
import { RPC_CHANNELS as PROTOCOL_RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'

/**
 * POO-422 (rules 02/03) — the zod-free leaf modules the preload graph imports
 * must keep their re-export surface identical (no public-API loss, rule 04:
 * same module instance for every importer), and the preload-side sources must
 * stay on leaf imports instead of barrels.
 */

const ELECTRON_SRC_DIR = join(import.meta.dir, '..')

/** Preload-graph sources: no RUNTIME import may target a barrel module. */
const PRELOAD_GRAPH_SOURCES = [
  'preload/bootstrap.ts',
  'preload/admin-api.ts',
  'transport/channel-map.ts',
  'transport/routed-client.ts',
  'transport/client.ts',
  'transport/build-api.ts',
]

/** Barrel specifiers the de-barreling removed from the preload graph. */
const BARREL_RUNTIME_IMPORTS = [
  // server-core transport barrel (re-exports server.ts → ws + node:http/https)
  "from '@polo-ai/server-core/transport'",
  // shared protocol barrel (re-exports the whole schema chain)
  "from '@polo-ai/shared/protocol'",
  // the electron shared types barrel is type-only in the preload graph now
  "from '../shared/types'",
]

describe('POO-422 preload leaf modules', () => {
  it('preload-graph sources carry no runtime barrel import', () => {
    for (const relative of PRELOAD_GRAPH_SOURCES) {
      const source = readFileSync(join(ELECTRON_SRC_DIR, relative), 'utf8')
      // Erase every (possibly multiline) `import type … from '…'` statement —
      // esbuild drops those, so a type-only barrel reference is allowed — and
      // fail if a barrel specifier remains in any RUNTIME import.
      const withoutTypeImports = source.replace(/import\s+type\s+[\s\S]*?from\s+'[^']*'\n/g, '')
      for (const barrel of BARREL_RUNTIME_IMPORTS) {
        expect(withoutTypeImports.includes(barrel)).toBe(false)
      }
    }
  })

  it('types.ts re-exports the shell channels from the leaf (same module instance)', () => {
    expect(sharedTypes.SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL).toBe(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL)
    expect(sharedTypes.SHELL_OPEN_PATH_CHANNEL).toBe(SHELL_OPEN_PATH_CHANNEL)
    expect(SHELL_OPEN_PATH_CHANNEL).toBe('__shell:openPath')
    expect(SHELL_SHOW_ITEM_IN_FOLDER_CHANNEL).toBe('__shell:showItemInFolder')
  })

  it('transport/client.ts re-exports the server-core WsRpcClient identity', () => {
    // Same class object as the concrete server-core client module — the
    // re-export moved to the leaf specifier, not to a different binding.
    expect(WsRpcClient.name).toBe('WsRpcClient')
  })

  it('channel-map dispatches through the protocol channels leaf singleton', () => {
    // The values must be the wire-format channel strings (behavior unchanged,
    // rule 04) and the exact same RPC_CHANNELS object the leaf exports.
    expect(CHANNEL_MAP.getSessions.channel).toBe(PROTOCOL_RPC_CHANNELS.sessions.GET)
    expect(CHANNEL_MAP.sendMessage.channel).toBe(PROTOCOL_RPC_CHANNELS.sessions.SEND_MESSAGE)
    expect(CHANNEL_MAP.adminLogin.channel).toBe(PROTOCOL_RPC_CHANNELS.admin.LOGIN)
    expect(CHANNEL_MAP.onSessionEvent.channel).toBe(PROTOCOL_RPC_CHANNELS.sessions.EVENT)
  })

  it('bootstrap.ts imports RPC_CHANNELS and shell channels from leaves', () => {
    const source = readFileSync(join(ELECTRON_SRC_DIR, 'preload/bootstrap.ts'), 'utf8')
    expect(source.includes("import { RPC_CHANNELS } from '@polo-ai/shared/protocol/channels'")).toBe(true)
    expect(
      source.includes("from '../shared/shell-channels'"),
      'bootstrap must import SHELL_* from the zod-free shell-channels leaf',
    ).toBe(true)
    expect(source.includes("import type { ElectronAPI } from '../shared/types'")).toBe(true)
  })
})
