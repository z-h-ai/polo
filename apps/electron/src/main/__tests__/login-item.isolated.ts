/**
 * POO-391 U5 — the login-item module (isolated: the electron `app` double and
 * a swappable process.platform; nothing touches a real OS login registry).
 *
 * Proven contracts (USET-15 unit layer; the packaged-build behaviour itself is
 * needs_packaged_build):
 * - support is exactly `app.isPackaged && (darwin | win32)` — dev builds and
 *   unsupported platforms report unsupported;
 * - the read uses the platform-effective field: `openAtLogin` on darwin,
 *   `executableWillLaunchAtLogin` on win32;
 * - a write re-reads the registry: agreement succeeds, disagreement throws
 *   (the renderer flips the switch back and shows launchAtLoginFailed), and a
 *   throwing write propagates.
 */
import { describe, expect, it, mock, beforeEach, afterEach } from 'bun:test'

// ── doubles ──────────────────────────────────────────────────────────────────

interface LoginItemSettings {
  openAtLogin?: boolean
  executableWillLaunchAtLogin?: boolean
}

const appDouble = {
  isPackaged: true,
  lastSetCall: null as LoginItemSettings | null,
  registry: {
    openAtLogin: false,
    executableWillLaunchAtLogin: false,
  } as LoginItemSettings,
  getLoginItemSettings(): LoginItemSettings {
    return { ...this.registry }
  },
  setLoginItemSettings(settings: LoginItemSettings) {
    this.lastSetCall = settings
    // The real API writes `openAtLogin`; on Windows the effective
    // `executableWillLaunchAtLogin` follows it.
    if (settings.openAtLogin !== undefined) {
      this.registry.openAtLogin = settings.openAtLogin
      this.registry.executableWillLaunchAtLogin = settings.openAtLogin
    }
  },
}

let setShouldThrow = false

mock.module('electron', () => ({
  app: {
    get isPackaged() {
      return appDouble.isPackaged
    },
    getLoginItemSettings: () => appDouble.getLoginItemSettings(),
    setLoginItemSettings: (settings: LoginItemSettings) => {
      if (setShouldThrow) throw new Error('setLoginItemSettings exploded')
      appDouble.setLoginItemSettings(settings)
    },
  },
}))

// Swap the platform the module sees (main-process modules use process.platform
// directly — the renderer's getPlatform() seam does not exist here).
const realPlatform = process.platform
function setPlatform(platform: string): void {
  Object.defineProperty(process, 'platform', {
    value: platform,
    configurable: true,
  })
}

const { isLaunchAtLoginSupported, getLaunchAtLogin, setLaunchAtLogin } = await import('../login-item')

beforeEach(() => {
  appDouble.isPackaged = true
  appDouble.lastSetCall = null
  appDouble.registry = { openAtLogin: false, executableWillLaunchAtLogin: false }
  setShouldThrow = false
  setPlatform('darwin')
})

afterEach(() => {
  setPlatform(realPlatform)
})

describe('isLaunchAtLoginSupported', () => {
  it('is true only for packaged darwin/win32 builds', () => {
    setPlatform('darwin')
    expect(isLaunchAtLoginSupported()).toBe(true)
    setPlatform('win32')
    expect(isLaunchAtLoginSupported()).toBe(true)
  })

  it('is false on platforms without the login-item API we rely on', () => {
    setPlatform('linux')
    expect(isLaunchAtLoginSupported()).toBe(false)
  })

  it('is false for unpackaged (dev) builds even on darwin/win32', () => {
    appDouble.isPackaged = false
    setPlatform('darwin')
    expect(isLaunchAtLoginSupported()).toBe(false)
    setPlatform('win32')
    expect(isLaunchAtLoginSupported()).toBe(false)
  })
})

describe('getLaunchAtLogin', () => {
  it('reads openAtLogin on darwin', () => {
    appDouble.registry = { openAtLogin: true, executableWillLaunchAtLogin: true }
    expect(getLaunchAtLogin()).toBe(true)
    appDouble.registry = { openAtLogin: false, executableWillLaunchAtLogin: true }
    expect(getLaunchAtLogin()).toBe(false)
  })

  it('reads executableWillLaunchAtLogin on win32 (the effective answer)', () => {
    setPlatform('win32')
    // openAtLogin says yes but the effective launch answer is no → OFF.
    appDouble.registry = { openAtLogin: true, executableWillLaunchAtLogin: false }
    expect(getLaunchAtLogin()).toBe(false)
    appDouble.registry = { openAtLogin: false, executableWillLaunchAtLogin: true }
    expect(getLaunchAtLogin()).toBe(true)
  })
})

describe('setLaunchAtLogin', () => {
  it('writes openAtLogin and succeeds when the read-back agrees', () => {
    setLaunchAtLogin(true)
    expect(appDouble.lastSetCall).toEqual({ openAtLogin: true })
    expect(getLaunchAtLogin()).toBe(true)

    setLaunchAtLogin(false)
    expect(appDouble.lastSetCall).toEqual({ openAtLogin: false })
    expect(getLaunchAtLogin()).toBe(false)
  })

  it('throws when the registry does not reflect the write (silent mismatch)', () => {
    // Simulate security software / platform quirks swallowing the write.
    appDouble.setLoginItemSettings = () => {}
    expect(() => setLaunchAtLogin(true)).toThrow('write did not stick')
    expect(getLaunchAtLogin()).toBe(false)
  })

  it('propagates a throwing write', () => {
    setShouldThrow = true
    expect(() => setLaunchAtLogin(true)).toThrow('exploded')
  })
})
