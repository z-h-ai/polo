import { afterEach, describe, expect, it, mock } from 'bun:test'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * POO-361 (rule 06 / TAR-09 client side) — the client-error mirror of
 * `session_tool_args_rejected` records: one rejected session-tool call is
 * reported as the existing business_failure category, its message carries the
 * tool name and the reason kind (the server groups by exactly that), and the
 * only tag is the allowlisted `error_code`. A record without a tool name is
 * never mirrored.
 *
 * Harness: the configured branch of error-reporting.isolated.ts — mocked
 * `electron` (nothing touches a real app), the REAL Sentry SDK pointed at a
 * loopback-only DSN (nothing can leave this machine), envelopes observed
 * through the client's `beforeEnvelope` hook. The diagnostic log is enabled
 * first, then error reporting initializes and hooks the stream — the same
 * order as production, at module scope (each bun test callback is its own
 * async context). Everything touches throwaway directories only.
 */

const configDirectory = mkdtempSync(join(tmpdir(), 'poo361-error-reporting-'))
process.env.POLO_AI_CONFIG_DIR = configDirectory
// The Sentry SDK requires an Electron runtime version at import (it parses
// `process.versions.electron`); tests run under plain bun.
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

const { initErrorReporting, startErrorReportingForwarding } = await import('../error-reporting')
const Sentry = await import('@sentry/electron/main')
const { enableDiagLog, disableDiagLog, writeDiagEvent } = await import('@polo-ai/shared/diagnostics')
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

// Production startup order: the diagnostic log comes up first, then error
// reporting initializes and hooks the stream. Port 1 is closed — nothing can
// be delivered; envelopes are observed in `beforeEnvelope` before that.
mkdirSync(join(configDirectory, 'logs'), { recursive: true })
enableDiagLog({ filePath: join(configDirectory, 'logs', 'diag.log') })
const CONFIGURED_DSN = 'http://e2ekey@127.0.0.1:1/1'
initErrorReporting({ ingestUrl: CONFIGURED_DSN, release: '2.1.0-test', environment: 'test' })
startErrorReportingForwarding()

/** Events the client emitted, pulled from `beforeEnvelope` (no network needed). */
const sentEvents: Array<Record<string, unknown>> = []
const client = Sentry.getClient()
if (!client) throw new Error('Sentry client did not initialize')
client.on('beforeEnvelope', (envelope) => {
  const items = envelope[1] ?? []
  for (const [, payload] of items) {
    if (typeof payload === 'string' || payload instanceof Uint8Array) {
      try { sentEvents.push(JSON.parse(typeof payload === 'string' ? payload : new TextDecoder().decode(payload))) } catch { /* not an event item */ }
    } else if (payload && typeof payload === 'object') {
      sentEvents.push(payload as Record<string, unknown>)
    }
  }
})

/**
 * Capture pipelines settle across microtasks (event processing → beforeSend →
 * envelope) and the transport's first send creates the offline store.
 */
async function afterCapture(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300))
}

/** The one event carrying `fragment` in its message. */
function eventWith(fragment: string): Record<string, unknown> {
  const found = sentEvents.find((event) => typeof event.message === 'string' && event.message.includes(fragment))
  if (!found) throw new Error(`no sent event contains ${fragment}; sent: ${JSON.stringify(sentEvents)}`)
  return found
}

function tagsOf(event: Record<string, unknown>): Record<string, string> {
  return (event.tags as Record<string, string> | undefined) ?? {}
}

// The SDK puts process-wide baseline tags (os, arch, event.environment, …) on
// EVERY envelope; the mirror's own contribution must be judged against that
// baseline. One control business failure (a different family) measures it.
writeDiagEvent({ event: 'app_prev_run_abnormal_exit', lastStartAt: new Date().toISOString() })
const baselineTagKeys = new Set<string>()
const controlSettled = afterCapture().then(() => {
  const control = eventWith('Previous run exited abnormally')
  for (const key of Object.keys(tagsOf(control))) {
    if (key !== 'signal') baselineTagKeys.add(key)
  }
  sentEvents.length = 0
})

/** The tag keys the mirror itself added to one event (baseline subtracted). */
function mirrorTagKeys(event: Record<string, unknown>): string[] {
  return Object.keys(tagsOf(event)).filter((key) => !baselineTagKeys.has(key)).sort()
}

afterEach(() => {
  sentEvents.length = 0
})

describe('the session_tool_args_rejected client-error mirror (POO-361 rule 06)', () => {
  it('mirrors a rejection as business_failure with the tool name and the unknown_keys kind', async () => {
    await controlSettled
    writeDiagEvent({
      event: 'session_tool_args_rejected',
      toolName: 'project_context_search',
      kind: 'unknown_keys',
      unknownKeys: ['displayName', 'intent'],
      issues: ["args: Unrecognized key(s) in object: 'displayName', 'intent'"],
      model: 'deepseek-chat',
    })
    await afterCapture()
    const event = eventWith('project_context_search')
    // Level + message: the existing business_failure category, grouped by
    // tool name and reason kind.
    expect(event.level).toBe('error')
    expect(event.message).toContain('Session tool arguments rejected: project_context_search (unknown_keys)')
    // The only tag the mirror adds is the allowlisted error_code (the os/arch
    // and event.* tags are the SDK's process-wide baseline).
    expect(mirrorTagKeys(event)).toEqual(['error_code'])
    expect(tagsOf(event).error_code).toBe('unknown_keys')
    // The names-only record never carries argument values — nothing to leak.
    expect(JSON.stringify(event)).not.toContain('Build Hour')
  })

  it('maps the invalid kind to error_code "invalid"', async () => {
    await controlSettled
    writeDiagEvent({
      event: 'session_tool_args_rejected',
      toolName: 'request_user_input',
      kind: 'invalid',
      issues: ['args.questions: Required'],
    })
    await afterCapture()
    const event = eventWith('request_user_input')
    expect(event.message).toContain('Session tool arguments rejected: request_user_input (invalid)')
    expect(mirrorTagKeys(event)).toEqual(['error_code'])
    expect(tagsOf(event).error_code).toBe('invalid')
  })

  it('never mirrors a record without a tool name', async () => {
    await controlSettled
    const before = sentEvents.length
    // A record whose toolName is missing (the writer drops the field when the
    // caller passes nothing) must not become a client error.
    writeDiagEvent({ event: 'session_tool_args_rejected', kind: 'invalid', issues: ['args.scope: Required'] })
    await afterCapture()
    expect(sentEvents.length).toBe(before)
  })
})
