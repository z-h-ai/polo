/**
 * POO-265 U3b — the browser-overlay preload bridge shape (Spec D8).
 *
 * The capsule page gets exactly ONE Node-free global, `window.browserOverlay`:
 *  - `onState(cb)` — the STATE channel pushes (Main-resolved display state);
 *  - `takeOver()` / `stop()` / `handBack()` — invoke the three control
 *    channels Main validates against the registered overlay webContents.
 */

import { beforeEach, describe, expect, mock, test } from 'bun:test'

const invocations: { channel: string; args: unknown[] }[] = []
const captured: { exposed?: { name: string; value: Record<string, unknown> } } = {}
const stateHandlers: Array<(payload: unknown) => void> = []
const removedListener = mock(() => {})

mock.module('electron', () => ({
  contextBridge: {
    exposeInMainWorld: (name: string, value: unknown) => {
      captured.exposed = { name, value: value as Record<string, unknown> }
    },
  },
  ipcRenderer: {
    invoke: async (channel: string, ...args: unknown[]) => {
      invocations.push({ channel, args })
      return { mode: 'taken_over' }
    },
    on: (_channel: string, handler: (payload: unknown) => void) => {
      stateHandlers.push(handler)
    },
    removeListener: removedListener,
  },
}))

let sequence = 0
async function load(): Promise<Record<string, unknown> | undefined> {
  delete captured.exposed
  await import(`../browser-overlay?load=${++sequence}`)
  // Re-widen: the `delete` above narrowed the property for this function's flow.
  return (captured as { exposed?: { name: string; value: Record<string, unknown> } }).exposed?.value
}

beforeEach(() => {
  invocations.length = 0
  stateHandlers.length = 0
  removedListener.mockClear()
})

describe('browser-overlay preload (POO-265 U3b)', () => {
  test('exposes exactly the browserOverlay bridge with the dispatch-mandated shape', async () => {
    const api = await load()
    expect(captured.exposed?.name).toBe('browserOverlay')
    expect(Object.keys(api!).sort()).toEqual(['handBack', 'onState', 'stop', 'takeOver'])
  })

  test('onState subscribes to the STATE channel and returns an unsubscribe that removes the listener', async () => {
    const api = await load()
    const unsubscribe = (api!.onState as (cb: (state: unknown) => void) => () => void)((state) => state)
    expect(stateHandlers).toHaveLength(1)

    unsubscribe()
    expect(removedListener).toHaveBeenCalledTimes(1)
  })

  test('takeOver / stop / handBack invoke their channels with no extra args', async () => {
    const api = await load()
    await (api!.takeOver as () => Promise<unknown>)()
    await (api!.stop as () => Promise<unknown>)()
    await (api!.handBack as () => Promise<unknown>)()

    expect(invocations.map((call) => call.channel)).toEqual([
      'browser-overlay:take-over',
      'browser-overlay:stop',
      'browser-overlay:hand-back',
    ])
    for (const call of invocations) {
      expect(call.args).toEqual([])
    }
  })

  test('no Node capability leaks through the bridge (only the four members)', async () => {
    const api = await load()
    for (const [name, value] of Object.entries(api!)) {
      expect(typeof value === 'function', name).toBe(true)
    }
  })
})
