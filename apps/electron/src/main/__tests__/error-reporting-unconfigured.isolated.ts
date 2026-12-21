import { describe, expect, it, mock } from 'bun:test'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-222 K4, the not-configured branch (OBS-RPT-05): without a build-time
 * ingest URL nothing initializes — no Sentry client, no capture, no network —
 * and the startup status record says so. Runs isolated with the same
 * throwaway-directory setup as error-reporting.isolated.ts; init runs at
 * module scope because each bun test callback is its own async context.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo227-error-reporting-off-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory
;(process.versions as { electron?: string }).electron = '31.0.0'

mock.module('electron', () => ({
  app: {
    isPackaged: false,
    getPath: (name: string) => join(configDirectory, name),
    getAppPath: () => configDirectory,
    getName: () => 'polo-ai-test',
    getLocale: () => 'zh-CN',
    getSystemVersion: () => '0.0.0',
    getGPUInfo: async () => ({ gpuDevice: [] }),
    getAppMetrics: () => [],
    isReady: () => false,
    whenReady: () => new Promise(() => undefined),
    on: () => {},
    emit: () => {},
    quit: () => {},
    exit: () => {},
    getVersion: () => '0.0.0-test',
  },
  BrowserWindow: class {},
  BrowserView: class {},
  autoUpdater: { on: () => {}, emit: () => {}, removeAllListeners: () => {} },
  Menu: { buildFromTemplate: () => ({}) },
  crashReporter: { start: () => {} },
  dialog: {},
  nativeTheme: {},
  net: {},
  shell: {},
  clipboard: {},
  ipcMain: { handle: () => {}, on: () => {} },
  nativeImage: { createFromPath: () => ({}) },
  powerMonitor: { on: () => {}, emit: () => {} },
  protocol: { handle: () => {}, registerSchemesAsPrivileged: () => {} },
  screen: { emit: () => {}, getPrimaryDisplay: () => ({ size: { width: 800, height: 600 }, scaleFactor: 1 }), on: () => {} },
  session: {},
  webContents: { fromId: () => undefined, getAllWebContents: () => [] },
}))

const { initErrorReporting, startErrorReportingForwarding } = await import('../error-reporting')
const Sentry = await import('@sentry/electron/main')
const { enableDiagLog, writeDiagEvent, readDiagTail, onDiagEvent } = await import('@polo-ai/shared/diagnostics')
const { ensureConfigDir } = await import('@polo-ai/shared/config/storage')

ensureConfigDir()
const { writeFileSync: writeConfigFile } = await import('node:fs')
writeConfigFile(join(configDirectory, 'config-defaults.json'), JSON.stringify({
  version: '1.0',
  description: 'test defaults',
  defaults: { errorReportingEnabled: true },
  workspaceDefaults: {},
}))
writeConfigFile(join(configDirectory, 'config.json'), JSON.stringify({
  workspaces: [],
  activeWorkspaceId: null,
  activeSessionId: null,
}))

enableDiagLog({ filePath: join(configDirectory, 'logs', 'diag.log') })
const statusRecords: Array<Record<string, unknown>> = []
onDiagEvent((record) => {
  if (record.event === 'error_reporting_status') statusRecords.push({ ...record })
})
initErrorReporting({ ingestUrl: undefined, release: '1.0.0-test', environment: 'test' })
startErrorReportingForwarding()

describe('error reporting without a build-time ingest URL (OBS-RPT-05)', () => {
  it('never initializes a Sentry client, so nothing can be captured or sent', () => {
    expect(Sentry.getClient()).toBeUndefined()
    Sentry.captureException(new Error('must not be reported password=hunter2'))
    // No client means no envelope pipeline at all; the assertion is the
    // client's absence — the transport-level zero-request proof is the
    // loopback E2E (scripts/electron-error-reporting-e2e.ts, `unconfigured`
    // mode asserts a request count of exactly zero on the receiver).
  })

  it('records the reporting status as configured=false in the diagnostic stream', () => {
    expect(statusRecords.some((record) => record.configured === false && record.enabled === true)).toBe(true)
    // POO-343: without a build-time ingest URL the mirror sink never starts
    // either — "not configured ⇒ everything off".
    expect(statusRecords.some((record) => record.configured === false && record.sink === 'unconfigured')).toBe(true)
    expect(readDiagTail(50).some((line) => line.includes('error_reporting_status') && line.includes('"configured":false'))).toBe(true)
  })

  it('does not forward business failures written after startup', () => {
    // Without a URL the forwarding subscription was never installed, so a
    // business failure stays a local diagnostic record — and the only network
    // surface (the client) does not exist.
    writeDiagEvent({ event: 'admin_login_server_result', method: 'password', ok: false, errorCode: 'INVALID_CREDENTIALS' })
    expect(readDiagTail(50).some((line) => line.includes('admin_login_server_result'))).toBe(true)
  })

  it('never wires the POO-437 timing sink: records stay local, nothing queues (POO-437)', async () => {
    // "Not configured ⇒ everything off": initErrorReporting returned before
    // initTimingSink, so the upload channel is inert — the local diag log
    // still receives the record, the upload queue never fills.
    const { recordTurnTiming, getTimingQueueLengthForTests, clearTimingQueue, normalizeTurnTimingRecord } = await import('@polo-ai/shared/diagnostics')
    const valid = normalizeTurnTimingRecord({
      v: 1, appVersion: '0.83.0', platform: 'darwin-arm64', sessionKind: 'desktop', billing: 'none',
      newSession: false, modelFamily: 'unknown', stopReason: 'end_turn',
      sendToAgentReadyMs: null, agentReadyToChatStartingMs: null,
      chatStartingToFirstActivityMs: null, chatStartingToFirstTextMs: null,
      totalMs: 5, steps: 0, retries: 0, httpErrors: 0,
    })!
    recordTurnTiming(valid)
    expect(getTimingQueueLengthForTests()).toBe(0)
    expect(readDiagTail(50).some((line) => line.includes('"turn_timing"'))).toBe(true)
    clearTimingQueue()
  })
})
