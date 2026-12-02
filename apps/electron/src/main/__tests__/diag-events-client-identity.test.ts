/**
 * POO-224 K5 · OBS-SRV-01 — the Electron main process injects the desktop
 * identity that every admin request then declares (`x-polo-client` and
 * `User-Agent`), using the real Node platform/arch vocabulary and the version
 * Electron reports.
 *
 * Review fix 1: a refused identity is no longer silent. The second describe
 * turns the K1 writer on against a temp dir (never `~/.polo-ai`) to prove the
 * `admin_client_identity_rejected` record is written on a refusal — with the
 * reason category only — and not on an acceptance or a clear. `initDiagEvents`
 * is never called.
 */

import { describe, it, expect, afterEach, beforeEach, mock } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const getVersion = mock(() => '0.33.2')
mock.module('electron', () => ({
  app: { getVersion, isPackaged: false },
}))

const { initAdminClientIdentity } = await import('../diag-events')
const {
  ADMIN_CLIENT_IDENTITY_HEADER_NAME,
  ADMIN_TRACE_ID_HEADER_NAME,
  ADMIN_TRACE_ID_PATTERN,
  AdminClient,
  setAdminClientIdentity,
} = await import('@polo-ai/shared/admin')
const {
  disableDiagLog,
  enableDiagLog,
  getDiagDroppedCount,
  getDiagLogPath,
  isDiagLogEnabled,
} = await import('@polo-ai/shared/diagnostics')

const originalFetch = globalThis.fetch
const TS_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
/** A version the server's clientIdentityPattern cannot accept (space, parentheses). */
const REFUSABLE_VERSION = '0.33.2-beta (dirty 7f3a9c2)'

/** Install a fetch that records the headers of the first call and answers 200. */
function installCapturingFetch(): { headers: Record<string, string> | undefined } {
  const captured: { headers: Record<string, string> | undefined } = { headers: undefined }
  globalThis.fetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    captured.headers ??= (init?.headers ?? {}) as Record<string, string>
    return new Response(JSON.stringify({ organizations: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  }) as unknown as typeof globalThis.fetch
  return captured
}

function expectNoIdentityHeader(headers: Record<string, string>): void {
  expect(ADMIN_CLIENT_IDENTITY_HEADER_NAME in headers).toBe(false)
  expect('User-Agent' in headers).toBe(false)
  expect('user-agent' in headers).toBe(false)
  // The trace id does not depend on the identity.
  expect(headers[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN)
}

/** What a file looks like, so a test can prove it changed nothing. */
function snapshot(path: string): { size?: number; mtimeMs?: number } {
  if (!existsSync(path)) return {}
  const stat = statSync(path)
  return { size: stat.size, mtimeMs: stat.mtimeMs }
}

afterEach(() => {
  globalThis.fetch = originalFetch
  setAdminClientIdentity(null)
  getVersion.mockImplementation(() => '0.33.2')
})

describe('initAdminClientIdentity (POO-224 K5)', () => {
  it('declares desktop/<app version>/<process.platform>/<process.arch> on admin requests', async () => {
    initAdminClientIdentity()
    const captured = installCapturingFetch()
    await new AdminClient('https://admin.example.com').listOrganizations('access-token')

    const sent = captured.headers!
    expect(getVersion).toHaveBeenCalled()
    expect(sent[ADMIN_CLIENT_IDENTITY_HEADER_NAME])
      .toBe(`desktop/0.33.2/${process.platform}/${process.arch}`)
    expect(sent['User-Agent'])
      .toBe(`Polo-AI-Desktop/0.33.2 (${process.platform}; ${process.arch})`)
    expect(sent[ADMIN_TRACE_ID_HEADER_NAME]).toMatch(ADMIN_TRACE_ID_PATTERN)
    // The values are what the server's clientIdentityPattern accepts.
    expect(sent[ADMIN_CLIENT_IDENTITY_HEADER_NAME]).toMatch(
      /^desktop\/[A-Za-z0-9][A-Za-z0-9._+-]{0,31}\/[a-z0-9][a-z0-9_-]{0,31}\/[a-z0-9][a-z0-9_-]{0,31}$/,
    )
  })

  it('is idempotent and re-reads the version on every call', async () => {
    initAdminClientIdentity()
    initAdminClientIdentity()
    getVersion.mockImplementation(() => '0.34.0')
    initAdminClientIdentity()

    const captured = installCapturingFetch()
    await new AdminClient('https://admin.example.com').listOrganizations('access-token')
    expect(captured.headers![ADMIN_CLIENT_IDENTITY_HEADER_NAME])
      .toBe(`desktop/0.34.0/${process.platform}/${process.arch}`)
  })
})

describe('initAdminClientIdentity refusal signal (POO-224 review fix 1)', () => {
  let tempDir: string
  let logPath: string

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'polo-diag-identity-'))
    logPath = join(tempDir, 'logs', 'diag.log')
  })

  afterEach(() => {
    // Same guard as the K1 writer tests: an enabled writer must point inside
    // this test's temp dir, never at the real ~/.polo-ai.
    const enabledPath = isDiagLogEnabled() ? getDiagLogPath() : null
    disableDiagLog()
    if (enabledPath !== null) {
      expect(enabledPath.startsWith(join(tmpdir(), 'polo-diag-identity-'))).toBe(true)
    }
    rmSync(tempDir, { recursive: true, force: true })
  })

  function logLines(): Array<Record<string, unknown>> {
    if (!existsSync(logPath)) return []
    return readFileSync(logPath, 'utf8')
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line) as Record<string, unknown>)
  }

  it('writes admin_client_identity_rejected with reason "version", and no identity header goes out', async () => {
    getVersion.mockImplementation(() => REFUSABLE_VERSION)
    enableDiagLog({ filePath: logPath })

    expect(() => initAdminClientIdentity()).not.toThrow()

    const lines = logLines()
    expect(lines).toHaveLength(1)
    expect(lines[0]).toEqual({
      ts: expect.stringMatching(TS_PATTERN),
      event: 'admin_client_identity_rejected',
      reason: 'version',
    })
    // Category only: neither the refused version nor the platform values nor
    // anything else reaches disk.
    const raw = readFileSync(logPath, 'utf8')
    for (const fragment of ['dirty', '7f3a9c2', '0.33.2', '0.34.0', 'Bearer', process.platform, process.arch]) {
      expect(raw).not.toContain(fragment)
    }
    expect(Object.keys(lines[0]!).sort()).toEqual(['event', 'reason', 'ts'])

    // The consequence the signal exists for: the whole run loses the headers.
    const captured = installCapturingFetch()
    await new AdminClient('https://admin.example.com').listOrganizations('access-token')
    expectNoIdentityHeader(captured.headers!)
  })

  it('names the platform/arch segments when they are the ones refused', () => {
    enableDiagLog({ filePath: logPath })
    const originalArch = Object.getOwnPropertyDescriptor(process, 'arch')!
    Object.defineProperty(process, 'arch', { value: 'ARM64', configurable: true })
    try {
      initAdminClientIdentity()
    } finally {
      Object.defineProperty(process, 'arch', originalArch)
    }

    expect(logLines()).toEqual([{
      ts: expect.stringMatching(TS_PATTERN),
      event: 'admin_client_identity_rejected',
      reason: 'platform_or_arch',
    }])
    expect(readFileSync(logPath, 'utf8')).not.toContain('ARM64')
  })

  it('writes nothing when the identity is accepted', () => {
    enableDiagLog({ filePath: logPath })

    expect(() => initAdminClientIdentity()).not.toThrow()

    expect(existsSync(logPath)).toBe(false)
    expect(getDiagDroppedCount()).toBe(0)
  })

  it('writes nothing when the identity is cleared', () => {
    enableDiagLog({ filePath: logPath })
    initAdminClientIdentity()

    // Clearing is a normal operation, not a refusal.
    expect(setAdminClientIdentity(null)).toBe(true)

    expect(existsSync(logPath)).toBe(false)
  })

  it('does not throw, write or block startup when the diag log is not initialised', async () => {
    getVersion.mockImplementation(() => REFUSABLE_VERSION)
    expect(isDiagLogEnabled()).toBe(false)
    // The default target (the real ~/.polo-ai on a user machine) must not change.
    const defaultTarget = getDiagLogPath()
    const before = snapshot(defaultTarget)

    expect(() => initAdminClientIdentity()).not.toThrow()

    expect(isDiagLogEnabled()).toBe(false)
    expect(snapshot(defaultTarget)).toEqual(before)

    const captured = installCapturingFetch()
    await new AdminClient('https://admin.example.com').listOrganizations('access-token')
    expectNoIdentityHeader(captured.headers!)
  })

  it('still clears the identity and does not throw when the diag write fails', async () => {
    // A regular file where the log directory should be: every write fails on
    // mkdir and is counted as dropped, never thrown.
    writeFileSync(join(tempDir, 'blocker'), 'not a directory')
    enableDiagLog({ filePath: join(tempDir, 'blocker', 'diag.log') })
    getVersion.mockImplementation(() => REFUSABLE_VERSION)

    expect(() => initAdminClientIdentity()).not.toThrow()
    expect(getDiagDroppedCount()).toBe(1)

    const captured = installCapturingFetch()
    await new AdminClient('https://admin.example.com').listOrganizations('access-token')
    expectNoIdentityHeader(captured.headers!)
  })
})
