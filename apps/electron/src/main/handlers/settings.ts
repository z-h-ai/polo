import { RPC_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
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
    const { setLaunchAtLogin } = await import('../login-item')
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
  // shared atoms). ANY failure rejects → the UI shows resetFailed.
  //
  // Never touched: language, ~/.polo-ai/preferences.json, errorReportingEnabled,
  // dismissedUpdateVersion, autoUpdateEnabled, remembered grants, tabBrowser.
  server.handle(RPC_CHANNELS.settings.RESET_DEFAULTS, async () => {
    const storage = await import('@polo-ai/shared/config/storage')

    // 1. Delete the reset key set (names mirror StoredConfig; verified 2026-12-20).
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

    // 2. Main-process side effects — each may throw; the first failure aborts.
    const { setKeepAwakeSetting } = await import('../power-manager')
    setKeepAwakeSetting(false)

    const { updateConfiguredProxySettings } = await import('../network-proxy')
    // The default (off) proxy state: disabled with no endpoints. The storage
    // setter deletes the key entirely when everything is empty, so this
    // cannot resurrect a networkProxy entry step 1 removed.
    await updateConfiguredProxySettings({ enabled: false })

    const { isLaunchAtLoginSupported, setLaunchAtLogin } = await import('../login-item')
    if (isLaunchAtLoginSupported()) {
      setLaunchAtLogin(false)
    }

    const { resetZoom } = await import('../ui-zoom')
    resetZoom()

    // 3. Push the freshest input triple (same channel/payload as U3's write
    // handlers) so open composers pick up the reset immediately.
    server.push(RPC_CHANNELS.input.CHANGED, { to: 'all' }, {
      autoCapitalisation: storage.getAutoCapitalisation(),
      sendMessageKey: storage.getSendMessageKey(),
      spellCheck: storage.getSpellCheck(),
    })
  })
}
