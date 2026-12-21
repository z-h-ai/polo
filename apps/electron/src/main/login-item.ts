/**
 * POO-391 U5 — login-item (开机自动启动) truth.
 *
 * The OS login-item registry is the ONLY source of truth: there is no
 * config.json key (two copies of the answer always drift — plan conclusion 6).
 * Support is limited to packaged builds on the platforms whose login-item
 * APIs the app actually relies on (macOS / Windows); dev builds and other
 * platforms report unsupported so the settings row never renders.
 *
 * Windows reads `executableWillLaunchAtLogin` (the effective answer, taking
 * the per-user startup approval into account); every other supported platform
 * reads `openAtLogin`. A write is only considered successful when a read-back
 * agrees — a silent mismatch (security software, platform quirks) throws so
 * the renderer can flip the switch back and say so.
 */

import { app } from 'electron'

/** Only packaged builds on darwin/win32 expose the「开机自动启动」row. */
export function isLaunchAtLoginSupported(): boolean {
  if (!app.isPackaged) return false
  return process.platform === 'darwin' || process.platform === 'win32'
}

/** Read the CURRENT login-item state from the OS (no cached copy). */
export function getLaunchAtLogin(): boolean {
  const settings = app.getLoginItemSettings()
  if (process.platform === 'win32') {
    return settings.executableWillLaunchAtLogin === true
  }
  return settings.openAtLogin === true
}

/**
 * Write the login item, then read it back: a mismatch or a thrown write is a
 * failure (throws) so the caller can revert the UI and surface
 * `settings.general.launchAtLoginFailed`.
 */
export function setLaunchAtLogin(enabled: boolean): void {
  app.setLoginItemSettings({ openAtLogin: enabled })
  if (getLaunchAtLogin() !== enabled) {
    throw new Error(
      `launchAtLogin: write did not stick (wanted ${enabled}, read back ${!enabled})`,
    )
  }
}
