import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import { pushTyped, type RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from './handler-deps'

export const GUI_HANDLED_CHANNELS = [
  RPC_CHANNELS.power.SET_KEEP_AWAKE,
  RPC_CHANNELS.settings.SET_NETWORK_PROXY,
  // POO-391 U5: launch-at-login + restore-default-settings are main-process
  // only (Electron app APIs + this device's config file).
  RPC_CHANNELS.launchAtLogin.GET,
  RPC_CHANNELS.launchAtLogin.SET,
  RPC_CHANNELS.settings.RESET_DEFAULTS,
] as const

// ============================================================
// GUI-only settings (require Electron-specific APIs)
// ============================================================

export function registerSettingsGuiHandlers(server: RpcServer, _deps: HandlerDeps): void {
  // Set keep awake while running setting (requires Electron power-manager)
  server.handle(RPC_CHANNELS.power.SET_KEEP_AWAKE, async (_ctx, enabled: boolean) => {
    const { setKeepAwakeWhileRunning } = await import('@polo-ai/shared/config/storage')
    const { setKeepAwakeSetting } = await import('../power-manager')
    // Save to config
    setKeepAwakeWhileRunning(enabled)
    // Update the power manager's cached value and power state
    setKeepAwakeSetting(enabled)
  })

  // Set network proxy settings (requires Electron session proxy)
  server.handle(RPC_CHANNELS.settings.SET_NETWORK_PROXY, async (_ctx, settings: import('@polo-ai/shared/config/types').NetworkProxySettings) => {
    const { updateConfiguredProxySettings } = await import('../network-proxy')
    await updateConfiguredProxySettings(settings)
  })

  // ============================================================
  // POO-391 U5: launch-at-login (OS login-item registry is the only truth)
  // ============================================================

  server.handle(RPC_CHANNELS.launchAtLogin.GET, async () => {
    const { isLaunchAtLoginSupported, getLaunchAtLogin } = await import('../login-item')
    const supported = isLaunchAtLoginSupported()
    // An unsupported platform has no meaningful answer — report OFF so a
    // stray renderer can never render the row as "on".
    const enabled = supported ? getLaunchAtLogin() : false
    return { supported, enabled }
  })

  server.handle(RPC_CHANNELS.launchAtLogin.SET, async (_ctx, enabled: boolean) => {
    const { isLaunchAtLoginSupported, setLaunchAtLogin } = await import('../login-item')
    // Defensive gate (review-C): the renderer only renders the row when this
    // build/platform supports login items — never let a stray caller reach
    // the OS API on a platform where the answer is meaningless.
    if (!isLaunchAtLoginSupported()) {
      throw new Error('launchAtLogin: not supported on this platform/build')
    }
    // Throws when the write did not stick → the renderer reverts the switch
    // and surfaces settings.general.launchAtLoginFailed.
    setLaunchAtLogin(enabled)
  })

  // ============================================================
  // POO-391 U5: restore-default-settings
  // ============================================================
  //
  // Main-process half of「恢复默认设置」: delete the fixed reset key set from
  // this device's config.json (key DELETION, not default writes — restores
  // the "never set" semantics, plan conclusion 7) and run the Electron side
  // effects the renderer cannot reach (keep-awake cache, proxy session,
  // login item, UI zoom). The renderer afterwards resets its own layers
  // (theme mode/font/color theme, workspace permission defaults, the three
  // shared atoms). A hard failure (config write, keep-awake, proxy, zoom)
  // still rejects → the UI shows resetFailed.
  //
  // POO-391 review-C M3: the login-item step is best-effort — a failed write
  // is reported as a warning in the return value instead of aborting the
  // remaining steps, and the `input:changed` push runs in `finally` so open
  // composers pick up the reset even on a partial failure.
  //
  // Never touched: language, ~/.polo-ai/preferences.json, errorReportingEnabled,
  // dismissedUpdateVersion, autoUpdateEnabled, remembered grants, tabBrowser.
  server.handle(RPC_CHANNELS.settings.RESET_DEFAULTS, async () => {
    const storage = await import('@polo-ai/shared/config/storage')
    const warnings: string[] = []

    try {
      // 1. UI zoom back to 100% FIRST: resetZoom persists the level it
      // applies, so running it after the key deletion below would re-write
      // `uiZoomLevel: 0` and lose the「从未设置」semantics the deletion exists
      // to restore (review-C).
      const { resetZoom } = await import('../ui-zoom')
      resetZoom()

      // 2. Delete the reset key set (names mirror StoredConfig; verified 2026-12-20).
      storage.updateStoredConfig(config => {
        delete config.notificationsEnabled
        delete config.notificationSoundEnabled
        delete config.keepAwakeWhileRunning
        delete config.networkProxy
        delete config.sendMessageKey
        delete config.spellCheck
        delete config.autoCapitalisation
        delete config.browserToolEnabled
        delete config.generativeUiInlineEnabled
        delete config.generativeUiCanvasEnabled
        delete config.richToolDescriptions
        delete config.colorTheme
        delete config.uiZoomLevel
      })

      // 3. Remaining main-process side effects.
      const { setKeepAwakeSetting } = await import('../power-manager')
      // POO-469: keep-awake ships ON (prevent-app-suspension tier) — restoring
      // defaults returns to that default, not to off.
      setKeepAwakeSetting(true)

      const { updateConfiguredProxySettings } = await import('../network-proxy')
      // The default (off) proxy state: disabled with no endpoints. The storage
      // setter deletes the key entirely when everything is empty, so this
      // cannot resurrect a networkProxy entry step 2 removed.
      await updateConfiguredProxySettings({ enabled: false })

      // Best-effort (review-C M3): a login item that refuses to unregister is
      // a warning, not a reason to skip the zoom reset or the input push.
      const { isLaunchAtLoginSupported, setLaunchAtLogin } = await import('../login-item')
      if (isLaunchAtLoginSupported()) {
        try {
          setLaunchAtLogin(false)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          warnings.push(`launchAtLogin: ${message}`)
          console.error('[settings:resetDefaults] login-item unregister failed:', error)
        }
      }
    } finally {
      // 4. Push the freshest input triple (same channel/payload as U3's write
      // handlers) so open composers pick up the reset immediately — even when
      // a step above failed and the RPC is about to reject (review-C M3).
      pushTyped(server, RPC_CHANNELS.input.CHANGED, { to: 'all' }, {
        autoCapitalisation: storage.getAutoCapitalisation(),
        sendMessageKey: storage.getSendMessageKey(),
        spellCheck: storage.getSpellCheck(),
      })
    }

    return { ok: true, warnings }
  })
}
