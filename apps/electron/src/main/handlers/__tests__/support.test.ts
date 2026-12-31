/**
 * POO-226 K3 · OBS-FB-02..05 — main-process orchestration of the one-click
 * feedback package: the preview is what gets sent, the submit boundary
 * refuses before any request, the diagnostics page aggregates this device's
 * facts, and no handler ever rejects.
 */
import { describe, expect, it, mock } from 'bun:test'
import { LOCAL_ONLY_CHANNELS, REMOTE_ELIGIBLE_CHANNELS } from '@polo-ai/shared/protocol'
import type { RpcServer } from '@polo-ai/server-core/transport'
import type { HandlerDeps } from '../handler-deps'
import { RPC_CHANNELS } from '../../../shared/types'
import type { SupportHandlerPorts } from '../support'
import type { MemoryRecordFeedbackLine } from '@polo-ai/shared/support'

// `../diag-events` and `../logger` read Electron at call time only; the stub
// keeps the module graph loadable outside Electron.
mock.module('electron', () => ({
  app: { getVersion: () => '0.0.0-test', isPackaged: false },
}))

type HandlerFn = (ctx: { clientId: string }, ...args: unknown[]) => Promise<unknown>

const ADMIN_URL = 'https://admin.test'
const RECEIPT = { reportNumber: 'FB-ABCD-EFGH', receivedAt: '2026-11-30T01:00:00.000Z' }
const HOSTILE_LINE = JSON.stringify({ ts: '2026-11-30T01:00:00.000Z', event: 'raw', note: 'password=CorrectHorseBattery! mail=someone@example.com' })
const FAILURES = [
  { at: '2026-11-30T01:00:00.000Z', method: 'POST', pathTemplate: '/api/auth/login', errorCode: 'INVALID_CREDENTIALS', status: 401, requestId: 'req_5f2c9a3e-1b4d-4c8e-9a0f-2b3c4d5e6f70', durationMs: 12 },
  { at: '2026-11-30T01:00:05.000Z', method: 'GET', pathTemplate: '/api/me', errorCode: 'SERVER_ERROR', status: 500, durationMs: 3 },
]

function createPorts(overrides: Partial<SupportHandlerPorts> = {}): SupportHandlerPorts & { calls: { submit: unknown[][]; probe: string[] } } {
  const calls = { submit: [] as unknown[][], probe: [] as string[] }
  return {
    calls,
    adminUrl: () => ADMIN_URL,
    readAccessToken: async () => 'stored-token',
    readDiagTail: () => ['{"event":"app_start","version":"0.33.2"}', HOSTILE_LINE],
    readRecentFailures: () => FAILURES,
    readDelegateRecords: () => [],
    // POO-260 U-C4 (D13): tests pin the memory-records source so the package
    // is deterministic (the production default reads the real config dir).
    readMemoryRecords: () => [],
    diagLog: () => ({ enabled: true, path: '/tmp/poo226-test/logs/diag.log' }),
    inspectCredentialStore: async () => ({ status: 'ready' }),
    appInfo: () => ({ version: '0.33.2', build: 'dev', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: false }),
    probeConnectivity: async (adminUrl: string) => {
      calls.probe.push(adminUrl)
      return { status: 'reachable', latencyMs: 12 }
    },
    submit: async (...args: unknown[]) => {
      calls.submit.push(args)
      return { ok: true, ...RECEIPT, anonymous: false }
    },
    ...overrides,
  }
}

function createServer(): RpcServer & { handlers: Map<string, HandlerFn> } {
  const handlers = new Map<string, HandlerFn>()
  return {
    handlers,
    handle(channel: string, handler: unknown) {
      handlers.set(channel, handler as HandlerFn)
    },
    push() {},
    async invokeClient() {},
    hasClientCapability() {
      return false
    },
    findClientsWithCapability() {
      return []
    },
  }
}

function createDeps(): HandlerDeps & { revealed: (string | undefined)[]; opened: (string | undefined)[] } {
  const revealed: (string | undefined)[] = []
  const opened: (string | undefined)[] = []
  return {
    revealed,
    opened,
    sessionManager: {} as HandlerDeps['sessionManager'],
    platform: {
      appRootPath: '',
      resourcesPath: '',
      isPackaged: false,
      appVersion: '0.0.0-test',
      isDebugMode: true,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      imageProcessor: { getMetadata: async () => null, process: async () => Buffer.from('') },
      showItemInFolder: (path: string) => revealed.push(path),
      openPath: async (path: string) => {
        opened.push(path)
      },
    },
  } as unknown as HandlerDeps & { revealed: (string | undefined)[]; opened: (string | undefined)[] }
}

async function register(overrides: Partial<SupportHandlerPorts> = {}) {
  const { registerSupportGuiHandlers } = await import('../support')
  const server = createServer()
  const deps = createDeps()
  const ports = createPorts(overrides)
  registerSupportGuiHandlers(server, deps, ports)
  const handler = (channel: string) => server.handlers.get(channel)!
  return { server, deps, ports, handler }
}

describe('support handler registration (OBS-FB-01)', () => {
  it('handles the four local-only support channels', async () => {
    const { server } = await register()
    const channels = Object.values(RPC_CHANNELS.support)
    expect(channels).toEqual(['support:previewReport', 'support:submitReport', 'support:diagnosticsInfo', 'support:openDiagLogFolder'])
    expect([...server.handlers.keys()].sort()).toEqual([...channels].sort())
    for (const channel of channels) {
      expect(LOCAL_ONLY_CHANNELS.has(channel)).toBe(true)
      expect(REMOTE_ELIGIBLE_CHANNELS.has(channel)).toBe(false)
    }
  })
})

describe('supportPreviewReport (OBS-FB-02)', () => {
  it('assembles the redacted package with a per-attachment summary', async () => {
    const { handler } = await register()
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, { category: 'bug' })) as any
    expect(preview.adminUrl).toBe(ADMIN_URL)
    expect(preview.authenticated).toBe(true)
    expect(preview.draft).not.toHaveProperty('message')
    expect(preview.draft.category).toBe('bug')
    expect(preview.draft.clientVersion).toBe('0.33.2')
    expect(preview.draft.clientPlatform).toBe('darwin/arm64 25.6.0')
    expect(preview.draft.lastFailedRequestId).toBe('req_5f2c9a3e-1b4d-4c8e-9a0f-2b3c4d5e6f70')
    expect(preview.items).toEqual([
      { index: 0, name: 'diag-tail.ndjson', contentType: 'application/x-ndjson', bytes: Buffer.byteLength(preview.draft.attachments[0].content, 'utf8'), entries: 2 },
      { index: 1, name: 'recent-failures.json', contentType: 'application/json', bytes: Buffer.byteLength(preview.draft.attachments[1].content, 'utf8'), entries: 2 },
    ])
    const serialized = JSON.stringify(preview)
    expect(serialized).not.toContain('CorrectHorseBattery')
    expect(serialized).not.toContain('someone@example.com')
    expect(serialized).not.toContain('stored-token')
    // Still the server's shape: the package can go out as-is once the
    // description is added.
    expect(Object.keys(preview.draft).sort()).toEqual(['attachments', 'category', 'clientPlatform', 'clientVersion', 'lastFailedRequestId'])
  })

  it('honours the toggles, defaults everything missing to "on" and reports the anonymous state', async () => {
    const { handler } = await register({
      readRecentFailures: () => [],
      readAccessToken: async () => null,
      adminUrl: () => undefined,
    })
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, {
      category: 'feature',
      includeRecentFailures: false,
      includeDiagTail: false,
    })) as any
    expect(preview.draft).toEqual({ category: 'feature', attachments: [], clientVersion: '0.33.2', clientPlatform: 'darwin/arm64 25.6.0' })
    expect(preview.items).toEqual([])
    expect(preview.authenticated).toBe(false)
    expect(preview.adminUrl).toBeNull()

    const defaults = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, 'garbage')) as any
    expect(defaults.draft.category).toBe('bug')
    // POO-260 U-C4 (D13): the memory-records row rides the same untickable
    // diag-tail family. The pinned empty source here yields no memory rows;
    // a dedicated POO-260 assertion covers the row family below.
    expect(defaults.draft.attachments.map((attachment: any) => attachment.name)).toEqual(['diag-tail.ndjson'])
  })

  it('shows the service URL as the submission will use it', async () => {
    const { handler } = await register({ adminUrl: () => `  ${ADMIN_URL}/  ` })
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, {})) as any
    expect(preview.adminUrl).toBe(ADMIN_URL)
  })

  it('POO-533 (M8/RC-02): includeDiagTail on attaches the delegate-records file, without task text', async () => {
    const entry = {
      v: 1,
      delegateId: 'delegate-1',
      parentToolUseId: 'tool-9',
      turnId: 'turn-9',
      kind: 'delegate' as const,
      title: 'contract-01.pdf',
      taskSummary: 'SECRET TASK TEXT should never travel',
      tierRequested: 'runner',
      modelRequested: 'run-fast',
      tierResolved: 'runner',
      modelActual: 'actual-model-id',
      usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150 },
      cost: { total: 0.01 },
      status: 'completed',
      progress: { done: 1, total: 1 },
      returnSummary: 'SECRET RETURN TEXT should never travel',
      startedAt: 1_000_000,
      durationMs: 2_000,
    }
    const { handler } = await register({ readDelegateRecords: () => [entry] })
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, { category: 'bug' })) as any
    const names = preview.draft.attachments.map((a: any) => a.name)
    expect(names).toContain('delegate-records.ndjson')
    const attachment = preview.draft.attachments[names.indexOf('delegate-records.ndjson')]
    expect(attachment.contentType).toBe('application/x-ndjson')
    // RC-02: task text (both directions) never leaves the machine; the model
    // and cost fields are the attachment's PURPOSE, but the redaction pass
    // has run.
    expect(preview.draft.attachments.map((a: any) => a.content).join('')).not.toContain('SECRET TASK TEXT')
    expect(preview.draft.attachments.map((a: any) => a.content).join('')).not.toContain('SECRET RETURN TEXT')
    expect(attachment.content).toContain('actual-model-id')
    // The attachment is its own row in the preview.
    expect(preview.items.some((item: any) => item.name === 'delegate-records.ndjson')).toBe(true)
  })

  it('POO-260 U-C4 (D13): includeDiagTail on ships the redacted memory-records row (keywords never travel)', async () => {
    const entries: MemoryRecordFeedbackLine[] = [
      { ts: 1, kind: 'skip', outcome: 'turn_undone', ids: ['S:g1:1'] },
      // keywords/cost/usage 刻意混进来——附件构建必须剥除（红线测试）。
      { ts: 2, kind: 'extract', outcome: 'ok', ids: ['S:g2:1'], keywords: ['排期', '绝不出本机'], cost: 0.01, usage: { total: 3 } } as unknown as MemoryRecordFeedbackLine,
    ]
    const { handler } = await register({ readMemoryRecords: () => entries })
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, { includeDiagTail: true })) as any
    const names = preview.draft.attachments.map((attachment: any) => attachment.name)
    expect(names).toContain('memory-records.ndjson')
    const attachment = preview.draft.attachments[names.indexOf('memory-records.ndjson')]
    expect(attachment.contentType).toBe('application/x-ndjson')
    const lines = attachment.content.trimEnd().split('\n')
    expect(lines).toHaveLength(2)
    const parsed = lines.map((line: string) => JSON.parse(line))
    // newest first; ONLY ts/kind/outcome/ids — keywords/cost/usage stripped.
    expect(parsed[0]).toEqual({ ts: 2, kind: 'extract', outcome: 'ok', ids: ['S:g2:1'] })
    expect(parsed[1]).toEqual({ ts: 1, kind: 'skip', outcome: 'turn_undone', ids: ['S:g1:1'] })
    expect(attachment.content).not.toContain('绝不出本机')
    expect(preview.items.some((item: any) => item.name === 'memory-records.ndjson')).toBe(true)
  })

  it('POO-533 (M8): includeDiagTail off ships NO delegate-records attachment', async () => {
    const entry = {
      v: 1, delegateId: 'd', kind: 'delegate' as const, status: 'completed', startedAt: 1,
    }
    const { handler } = await register({ readDelegateRecords: () => [entry] })
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, {
      category: 'bug',
      includeDiagTail: false,
    })) as any
    expect(preview.draft.attachments.map((a: any) => a.name)).not.toContain('delegate-records.ndjson')
  })

  it('offers the user\'s last failed request, not the feedback flow\'s own (fix1)', async () => {
    // A rate-limited report and a failed connectivity probe both land in the
    // ring; reopened afterwards, the preview must still name the sign-in.
    const { handler } = await register({
      readRecentFailures: () => [
        ...FAILURES,
        { at: '2026-11-30T01:00:10.000Z', method: 'POST', pathTemplate: '/api/support/reports', errorCode: 'rate_limited', status: 429, requestId: 'req_report_429', durationMs: 40 },
        { at: '2026-11-30T01:00:11.000Z', method: 'GET', pathTemplate: '/api/auth/config', errorCode: 'TIMEOUT', requestId: 'req_probe_timeout', durationMs: 8000 },
      ],
    })
    const preview = (await handler(RPC_CHANNELS.support.PREVIEW_REPORT)({ clientId: 'c' }, {})) as any
    expect(preview.draft.lastFailedRequestId).toBe('req_5f2c9a3e-1b4d-4c8e-9a0f-2b3c4d5e6f70')
    // Only the offered id skips them: the attachment still carries every entry.
    // (POO-260 U-C4: assert by NAME — the untickable row family may interleave
    // delegate-records/memory-records between diag-tail and recent-failures.)
    expect(preview.items.find((item: any) => item.name === 'recent-failures.json')).toMatchObject({ name: 'recent-failures.json', entries: 4 })
    expect(preview.draft.attachments[1].content).toContain('req_report_429')
    expect(preview.draft.attachments[1].content).toContain('req_probe_timeout')
  })
})

describe('supportSubmitReport (OBS-FB-03/04)', () => {
  it('submits the renderer object with the device identity and the stored token', async () => {
    const { handler, ports } = await register()
    const outcome = await handler(RPC_CHANNELS.support.SUBMIT_REPORT)({ clientId: 'c' }, {
      category: 'bug',
      message: 'Login fails every time.',
      attachments: [{ name: 'notes.txt', contentType: 'text/plain', content: 'hello' }],
      clientVersion: 'tampered',
      clientPlatform: 'tampered',
    })
    expect(outcome).toEqual({ ok: true, ...RECEIPT, anonymous: false })
    expect(ports.calls.submit).toHaveLength(1)
    const [adminUrl, payload, token] = ports.calls.submit[0] as [string, Record<string, unknown>, string]
    expect(adminUrl).toBe(ADMIN_URL)
    expect(token).toBe('stored-token')
    expect(payload).toEqual({
      category: 'bug',
      message: 'Login fails every time.',
      attachments: [{ name: 'notes.txt', contentType: 'text/plain', content: 'hello' }],
      clientVersion: '0.33.2',
      clientPlatform: 'darwin/arm64 25.6.0',
    })
  })

  it('refuses locally what the server would refuse, without a request', async () => {
    const { handler, ports } = await register()
    const outcome = await handler(RPC_CHANNELS.support.SUBMIT_REPORT)({ clientId: 'c' }, {
      category: 'bug',
      message: 'x'.repeat(10),
      attachments: [],
      extra: 1,
    })
    expect(outcome).toMatchObject({ ok: false, reason: 'invalid', errorCode: 'support_report_invalid_payload', issues: ['(root)'] })
    const empty = await handler(RPC_CHANNELS.support.SUBMIT_REPORT)({ clientId: 'c' }, { category: 'bug', message: '   ', attachments: [] })
    expect(empty).toMatchObject({ ok: false, reason: 'invalid', issues: ['message'] })
    expect(ports.calls.submit).toHaveLength(0)
  })

  it('passes a refusal through unchanged and never rejects when the port throws', async () => {
    const { handler } = await register({
      readAccessToken: async () => null,
      submit: async () => ({ ok: false, reason: 'rate_limited', errorCode: 'rate_limited', anonymous: true, status: 429, retryAfterSeconds: 86395, rateLimitWindow: 'day', requestId: 'req_rate_limited' }),
    })
    const outcome = await handler(RPC_CHANNELS.support.SUBMIT_REPORT)({ clientId: 'c' }, { category: 'bug', message: 'hello', attachments: [] })
    expect(outcome).toMatchObject({ ok: false, reason: 'rate_limited', retryAfterSeconds: 86395, rateLimitWindow: 'day', requestId: 'req_rate_limited' })

    const throwing = await register({
      readAccessToken: async () => null,
      submit: async () => {
        throw new Error('port exploded')
      },
    })
    const settled = await throwing.handler(RPC_CHANNELS.support.SUBMIT_REPORT)({ clientId: 'c' }, { category: 'bug', message: 'hello', attachments: [] })
    expect(settled).toEqual({ ok: false, reason: 'unreachable', errorCode: 'support_report_local_failure', anonymous: true })
  })
})

describe('supportDiagnosticsInfo (OBS-FB-05)', () => {
  it('aggregates version, service URL, connectivity, credential file and log location', async () => {
    const { handler, ports } = await register()
    const info = (await handler(RPC_CHANNELS.support.DIAGNOSTICS_INFO)({ clientId: 'c' })) as any
    expect(info).toEqual({
      app: { version: '0.33.2', build: 'dev', os: 'darwin', osRelease: '25.6.0', arch: 'arm64', packaged: false },
      adminUrl: ADMIN_URL,
      diagLog: { enabled: true, path: '/tmp/poo226-test/logs/diag.log' },
      credentialStore: { status: 'ready' },
      connectivity: { status: 'reachable', latencyMs: 12 },
    })
    expect(ports.calls.probe).toEqual([ADMIN_URL])
  })

  it('reports not_configured without a probe and an unreadable store when inspection fails', async () => {
    const { handler, ports } = await register({
      adminUrl: () => '   ',
      inspectCredentialStore: async () => {
        throw new Error('locked')
      },
    })
    const info = (await handler(RPC_CHANNELS.support.DIAGNOSTICS_INFO)({ clientId: 'c' })) as any
    expect(info.adminUrl).toBeNull()
    expect(info.connectivity).toEqual({ status: 'not_configured' })
    expect(info.credentialStore).toEqual({ status: 'unreadable', reason: 'inspect_failed' })
    expect(ports.calls.probe).toEqual([])
  })
})

describe('supportOpenDiagLogFolder', () => {
  it('reveals the log file, or its folder before the first write', async () => {
    const existing = await register({ diagLog: () => ({ enabled: true, path: import.meta.path }) })
    await existing.handler(RPC_CHANNELS.support.OPEN_DIAG_LOG_FOLDER)({ clientId: 'c' })
    expect(existing.deps.revealed).toEqual([import.meta.path])
    expect(existing.deps.opened).toEqual([])

    const missing = await register({ diagLog: () => ({ enabled: true, path: '/nonexistent/poo226/logs/diag.log' }) })
    await missing.handler(RPC_CHANNELS.support.OPEN_DIAG_LOG_FOLDER)({ clientId: 'c' })
    expect(missing.deps.revealed).toEqual([])
    expect(missing.deps.opened).toEqual(['/nonexistent/poo226/logs'])
  })
})
