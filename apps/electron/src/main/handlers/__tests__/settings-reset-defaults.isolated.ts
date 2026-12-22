/**
 * POO-391 U5 — the `settings:resetDefaults` main-process handler (isolated:
 * config storage and every Electron side-effect module are doubles; nothing
 * touches the real config.json or OS state).
 *
 * Proven contracts:
 * - the fixed reset key set is DELETED from the stored config (never-set
   semantics); keys outside the set are preserved verbatim;
 * - the main-process side effects run in order with their default
 *   arguments: keep-awake ON (POO-469 default), proxy off, login item off
 *   (skipped on unsupported platforms), UI zoom reset;
 * - the freshest input triple is pushed on `input:changed` `{ to: 'all' }`
 *   (same channel/payload as U3's write handlers) — in `finally`, so even a
 *   failing run delivers it (review-C M3);
 * - a failing login-item write does NOT abort the remaining steps: it comes
 *   back as a warning in `{ ok, warnings }` (review-C M3);
 * - any OTHER failing step still rejects the RPC (the renderer shows
 *   resetFailed).
 */
import { describe, expect, it, mock, beforeEach } from 'bun:test'
import { RPC_CHANNELS } from '@polo-ai/shared/protocol'

// ── doubles ──────────────────────────────────────────────────────────────────

// Storage double: an in-memory "config.json" the handler mutates in place.
let storedConfig: Record<string, unknown>
mock.module('@polo-ai/shared/config/storage', () => ({
  updateStoredConfig: (update: (config: Record<string, unknown>) => unknown) => {
    resetOrder.push('delete-keys')
    update(storedConfig)
    return true
  },
  getAutoCapitalisation: () => storedConfig.autoCapitalisation ?? false,
  getSendMessageKey: () => storedConfig.sendMessageKey ?? 'enter',
  getSpellCheck: () => storedConfig.spellCheck ?? false,
}))

const keepAwakeCalls: boolean[] = []
mock.module('../../power-manager', () => ({
  setKeepAwakeSetting: (enabled: boolean) => { keepAwakeCalls.push(enabled) },
}))

const proxyCalls: unknown[] = []
let proxyShouldThrow = false
mock.module('../../network-proxy', () => ({
  updateConfiguredProxySettings: async (settings: unknown) => {
    if (proxyShouldThrow) throw new Error('proxy session exploded')
    proxyCalls.push(settings)
  },
}))

const loginItem = {
  supported: true,
  failFirstSet: false,
  setCalls: [] as boolean[],
}
mock.module('../../login-item', () => ({
  isLaunchAtLoginSupported: () => loginItem.supported,
  setLaunchAtLogin: (enabled: boolean) => {
    if (loginItem.setCalls.length === 0 && loginItem.failFirstSet) {
      loginItem.failFirstSet = false
      throw new Error('login item write exploded')
    }
    loginItem.setCalls.push(enabled)
  },
}))

// The zoom double mimics the real resetZoom: it PERSISTS level 0 into the
// stored config (exactly what setZoomLevel → setUiZoomLevel does), so the
// tests can pin the handler's ordering — the key deletion must run AFTER the
// zoom reset or it would lose the「从未设置」semantics (review-C).
const zoomResets = { count: 0 }
const resetOrder: string[] = []
mock.module('../../ui-zoom', () => ({
  resetZoom: () => {
    zoomResets.count += 1
    resetOrder.push('reset-zoom')
    storedConfig.uiZoomLevel = 0
  },
}))

// ── harness ──────────────────────────────────────────────────────────────────

const registered = new Map<string, (...args: unknown[]) => Promise<unknown>>()
const pushes: Array<{ channel: string; target: unknown; payload: unknown }> = []

const serverDouble = {
  handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => {
    registered.set(channel, fn)
  },
  push: (channel: string, target: unknown, payload: unknown) => {
    pushes.push({ channel, target, payload })
  },
}

const { registerSettingsGuiHandlers } = await import('../settings')

/** A config with every reset key set AND untouched keys that must survive. */
function seedConfig(): void {
  storedConfig = {
    // reset keys (all present, all non-default to prove deletion)
    notificationsEnabled: false,
    notificationSoundEnabled: false,
    keepAwakeWhileRunning: true,
    networkProxy: { enabled: true, httpProxy: 'http://proxy:8080' },
    sendMessageKey: 'cmd-enter',
    spellCheck: true,
    autoCapitalisation: true,
    browserToolEnabled: false,
    generativeUiInlineEnabled: false,
    generativeUiCanvasEnabled: false,
    richToolDescriptions: false,
    colorTheme: 'dracula',
    uiZoomLevel: 1.224,
    // outside the reset set — MUST survive verbatim
    autoUpdateEnabled: false,
    dismissedUpdateVersion: '0.80.0',
    errorReportingEnabled: false,
    gitBashPath: 'C:\\Git\\bin',
    workspaces: [{ id: 'ws-1', rootPath: '/tmp/demo' }],
    activeWorkspaceId: 'ws-1',
    tabBrowser: { installedApps: [] },
  }
}

function callReset(): Promise<unknown> {
  const handler = registered.get(RPC_CHANNELS.settings.RESET_DEFAULTS)
  if (!handler) throw new Error('resetDefaults handler not registered')
  return handler(undefined)
}

function callLaunchAtLoginSet(enabled: boolean): Promise<unknown> {
  const handler = registered.get(RPC_CHANNELS.launchAtLogin.SET)
  if (!handler) throw new Error('launchAtLogin SET handler not registered')
  return handler(undefined, enabled)
}

beforeEach(() => {
  seedConfig()
  keepAwakeCalls.length = 0
  proxyCalls.length = 0
  proxyShouldThrow = false
  loginItem.supported = true
  loginItem.setCalls = []
  zoomResets.count = 0
  resetOrder.length = 0
  pushes.length = 0
  registered.clear()
  registerSettingsGuiHandlers(serverDouble as never, {} as never)
})

describe('settings:resetDefaults', () => {
  it('deletes exactly the reset key set and preserves everything else', async () => {
    await callReset()

    for (const key of [
      'notificationsEnabled',
      'notificationSoundEnabled',
      'keepAwakeWhileRunning',
      'networkProxy',
      'sendMessageKey',
      'spellCheck',
      'autoCapitalisation',
      'browserToolEnabled',
      'generativeUiInlineEnabled',
      'generativeUiCanvasEnabled',
      'richToolDescriptions',
      'colorTheme',
      'uiZoomLevel',
    ]) {
      expect(Object.hasOwn(storedConfig, key)).toBe(false)
    }
    // Untouched keys survive verbatim.
    expect(storedConfig.autoUpdateEnabled).toBe(false)
    expect(storedConfig.dismissedUpdateVersion).toBe('0.80.0')
    expect(storedConfig.errorReportingEnabled).toBe(false)
    expect(storedConfig.gitBashPath).toBe('C:\\Git\\bin')
    expect(storedConfig.workspaces).toEqual([{ id: 'ws-1', rootPath: '/tmp/demo' }])
    expect(storedConfig.activeWorkspaceId).toBe('ws-1')
    expect(storedConfig.tabBrowser).toEqual({ installedApps: [] })
  })

  it('runs every main-process side effect with its default value', async () => {
    await callReset()

    // POO-469: keep-awake ships ON (prevent-app-suspension tier) — restore
    // defaults returns to that default. Proxy and login item still default off.
    expect(keepAwakeCalls).toEqual([true])
    expect(proxyCalls).toEqual([{ enabled: false }])
    expect(loginItem.setCalls).toEqual([false])
    expect(zoomResets.count).toBe(1)
  })

  it('pushes the freshest input triple on input:changed to all windows', async () => {
    await callReset()

    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.channel).toBe(RPC_CHANNELS.input.CHANGED)
    expect(pushes[0]!.target).toEqual({ to: 'all' })
    // The keys were just deleted → the getters report the shipped defaults.
    expect(pushes[0]!.payload).toEqual({
      autoCapitalisation: false,
      sendMessageKey: 'enter',
      spellCheck: false,
    })
  })

  it('skips the login-item side effect on unsupported platforms', async () => {
    loginItem.supported = false
    await callReset()

    expect(loginItem.setCalls).toEqual([])
    expect(keepAwakeCalls).toEqual([true])
    expect(zoomResets.count).toBe(1)
  })

  it('resets the zoom BEFORE deleting the keys — the persisted level 0 is removed again', async () => {
    await callReset()

    // review-C: resetZoom persists `uiZoomLevel: 0`; the deletion must come
    // afterwards or the final config keeps a 0 instead of the「从未设置」
    // (key absent) state the renderer's null atom mirrors.
    expect(resetOrder).toEqual(['reset-zoom', 'delete-keys'])
    expect(Object.hasOwn(storedConfig, 'uiZoomLevel')).toBe(false)
  })

  it('rejects when a side effect fails (proxy session) — but the input push still went out', async () => {
    proxyShouldThrow = true
    await expect(callReset()).rejects.toThrow('proxy session exploded')
    // review-C M3: the input:changed push lives in `finally`, so open
    // composers learn about the reset even when the RPC rejects.
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.channel).toBe(RPC_CHANNELS.input.CHANGED)
  })

  it('a failing login-item write becomes a warning and does NOT interrupt zoom reset or the push', async () => {
    loginItem.failFirstSet = true
    const result = await callReset() as { ok: boolean; warnings: string[] }

    // Best-effort (review-C M3): the RPC SUCCEEDS with a warning…
    expect(result.ok).toBe(true)
    expect(result.warnings).toHaveLength(1)
    expect(result.warnings[0]).toContain('login item write exploded')
    // …and the two steps after the login item still ran.
    expect(zoomResets.count).toBe(1)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]!.payload).toEqual({
      autoCapitalisation: false,
      sendMessageKey: 'enter',
      spellCheck: false,
    })
  })
})

describe('launchAtLogin SET (POO-391 review-C: platform gate)', () => {
  it('writes through the login-item module on a supported platform', async () => {
    await callLaunchAtLoginSet(true)
    expect(loginItem.setCalls).toEqual([true])
  })

  it('rejects WITHOUT touching the OS on an unsupported platform/build', async () => {
    loginItem.supported = false
    await expect(callLaunchAtLoginSet(true)).rejects.toThrow('not supported on this platform/build')
    expect(loginItem.setCalls).toEqual([])
  })
})
