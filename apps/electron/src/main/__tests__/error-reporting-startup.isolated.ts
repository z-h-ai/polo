import { describe, expect, it, mock } from 'bun:test'
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-222 K4, the toggle's startup state (OBS-RPT-02 / POO-227): what a
 * persisted "off" does at init, and what the init read may touch. Init runs
 * at module scope — the same order as the app, and each bun test callback is
 * its own async context — so this is its own file: the configured-branch
 * file starts from the default (on) and cannot re-init. Everything touches a
 * throwaway directory only, never the real ~/.polo-ai.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo227-error-reporting-startup-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory
// The Sentry SDK requires an Electron runtime version at import; tests run
// under plain bun.
;(process.versions as { electron?: string }).electron = '31.0.0'

/**
 * Production order at the time initErrorReporting runs (`index.ts` calls it
 * before config startup): `config.json` exists from an earlier run — with
 * the toggle persisted off and a workspace whose directory is gone — while
 * `config-defaults.json` is only synced later by `ensureConfigDir()`. The
 * regular config loader repairs such a workspace (`createWorkspaceAtPath`)
 * as a side effect of reading; the read at init must not.
 */
const missingWorkspacePath = join(configDirectory, 'workspace-that-does-not-exist')
writeFileSync(join(configDirectory, 'config.json'), JSON.stringify({
  workspaces: [{ id: 'e2e-workspace', name: 'E2E', slug: 'e2e', rootPath: missingWorkspacePath, createdAt: 0 }],
  activeWorkspaceId: 'e2e-workspace',
  activeSessionId: null,
  errorReportingEnabled: false,
}))

mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => join(configDirectory, name),
    getAppPath: () => configDirectory,
    getName: () => 'polo-ai-test',
    setName: () => undefined,
    getLocale: () => 'zh-CN',
    getSystemVersion: () => '0.0.0',
    getGPUInfo: async () => ({ gpuDevice: [] }),
    getAppMetrics: () => [],
    isReady: () => false,
    whenReady: () => new Promise(() => undefined),
    on: () => {},
    emit: () => {},
    once: () => {},
    removeListener: () => {},
    quit: () => {},
    exit: () => {},
    getVersion: () => '0.0.0-test',
  },
  BrowserWindow: class {},
  BrowserView: class {},
  autoUpdater: { on: () => {}, emit: () => {}, removeAllListeners: () => {} },
  Menu: { buildFromTemplate: () => ({}) },
  Notification: class {},
  Session: class {},
  WebContents: class {},
  clipboard: {},
  crashReporter: { start: () => {} },
  dialog: {},
  ipcMain: { handle: () => {}, on: () => {} },
  nativeImage: { createFromPath: () => ({}) },
  nativeTheme: {},
  net: {},
  powerMonitor: { on: () => {}, emit: () => {} },
  protocol: { handle: () => {}, registerSchemesAsPrivileged: () => {} },
  screen: { emit: () => {}, getPrimaryDisplay: () => ({ size: { width: 800, height: 600 }, scaleFactor: 1 }), on: () => {} },
  session: {},
  shell: {},
  webContents: { fromId: () => undefined, getAllWebContents: () => [] },
}))

const { initErrorReporting, startErrorReportingForwarding, isErrorReportingConfigured, isErrorReportingEnabled } = await import('../error-reporting')
const Sentry = await import('@sentry/electron/main')
const { enableDiagLog, readDiagTail } = await import('@polo-ai/shared/diagnostics')

enableDiagLog({ filePath: join(configDirectory, 'logs', 'diag.log') })
// A loopback-only DSN on a closed port: nothing can leave this machine.
initErrorReporting({ ingestUrl: 'http://e2ekey@127.0.0.1:1/1', release: '2.1.0-test', environment: 'test' })
startErrorReportingForwarding()

describe('error reporting startup state (POO-227)', () => {
  it('honors a persisted off at init, before the config defaults exist', () => {
    expect(existsSync(join(configDirectory, 'config-defaults.json'))).toBe(false)
    expect(isErrorReportingConfigured()).toBe(true)
    expect(isErrorReportingEnabled()).toBe(false)
    // The transport gates follow the same value.
    const transportOptions = Sentry.getClient()?.getOptions().transportOptions as { shouldSend: () => boolean; shouldStore: () => boolean } | undefined
    expect(transportOptions?.shouldSend()).toBe(false)
    expect(transportOptions?.shouldStore()).toBe(false)
  })

  it('records the same value in the startup status record', () => {
    // One source for the gate and the record: whatever a failed or missing
    // read falls back to is what `error_reporting_status` says.
    expect(readDiagTail(50).some(line => line.includes('"event":"error_reporting_status"') && line.includes('"configured":true') && line.includes('"enabled":false'))).toBe(true)
    // POO-343 review (P3): this config declares no admin URL AND
    // `config-defaults.json` does not exist yet (`ensureConfigDir()` has not
    // run) — the mirror's URL read throws at startup, so the record says
    // `pending`, not `unconfigured`: the sink queues for a lazy
    // re-resolution and mirrors once the config exists, so a permanent
    // "unconfigured" would mislead the diagnostics page.
    expect(readDiagTail(50).some(line => line.includes('"event":"error_reporting_status"') && line.includes('"sink":"pending"'))).toBe(true)
  })

  it('reads the toggle without repairing anything on the way', () => {
    // The regular loader would have created the missing workspace directory
    // as a side effect of the read, before ensureConfigDir() ever ran.
    expect(existsSync(missingWorkspacePath)).toBe(false)
    expect(existsSync(join(configDirectory, 'config-defaults.json'))).toBe(false)
    expect(existsSync(join(configDirectory, 'docs'))).toBe(false)
  })
})
