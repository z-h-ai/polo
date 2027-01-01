import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  jest,
  mock,
} from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, useState, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import type { AuditLine, PairRecord, PairRequestedEvent } from '@polo-ai/shared/protocol'

/** The listPairs answer shape (matches the ElectronAPI contract; the protocol
 * package exports no named alias for it). */
interface ListPairsResponse {
  enabled: boolean
  pairs: PairRecord[]
}

// AC-C3-1/2/3/4/6/8/9 + the renderer half of AC-C3-13 (AC-C3-13's "online
// paired connection closed" is the C1 server side — this suite proves the
// page rides extAccessRevokePair and drops the row). Runs in its OWN bun
// process (isolated suite); nothing touches disk — the whole data seam is
// the window.electronAPI extAccess sextet stubbed below.

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

// ── heavy host components: stub to the page's contract ──────────────────────
mock.module('@/components/app-shell/PanelHeader', () => ({
  PanelHeader: ({ title }: { title: string }) => createElement('div', null, title),
}))
mock.module('@/components/ui/scroll-area', () => ({
  ScrollArea: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}))
// HeaderMenu pulls the styled-dropdown graph; the page only passes a route.
mock.module('@/components/ui/HeaderMenu', () => ({
  HeaderMenu: () => createElement('div', { 'data-testid': 'header-menu-stub' }),
}))
// Radix Switch needs a browser pointer pipeline happy-dom only partially
// provides; the page treats it as a checked/onCheckedChange passthrough.
mock.module('@/components/ui/switch', () => ({
  Switch: ({ checked, onCheckedChange }: { checked: boolean; onCheckedChange: (checked: boolean) => void }) => createElement('button', {
    type: 'button',
    role: 'switch',
    'aria-checked': checked,
    onClick: () => onCheckedChange(!checked),
  }),
}))
// The shared ConfirmDialog double: same contract (cancel/ESC never write;
// confirm runs the write once, closes on success) rendered as plain buttons.
mock.module('@/components/ui/confirm-dialog', () => ({
  useConfirmDialog: () => {
    const [spec, setSpec] = useState<Record<string, unknown> | null>(null)
    return {
      requestConfirm: (next: Record<string, unknown>) => setSpec(next),
      confirmElement: createElement(
        'div',
        { 'data-testid': 'ext-access-confirm-double' },
        spec === null ? null : [
          createElement('div', { 'data-testid': 'ext-access-revoke-confirm-title' }, String(spec.title)),
          createElement('div', { 'data-testid': 'ext-access-revoke-confirm-body' }, String(spec.description)),
          createElement('button', {
            type: 'button',
            'data-testid': 'ext-access-revoke-confirm-cancel',
            onClick: () => setSpec(null),
          }, 'cancel'),
          createElement('button', {
            type: 'button',
            'data-testid': 'ext-access-revoke-confirm-confirm',
            onClick: () => {
              void Promise.resolve((spec.onConfirm as (() => Promise<void> | void) | undefined)?.()).then(() => setSpec(null))
            },
          }, 'confirm'),
        ],
      ),
    }
  },
}))

// ── window.electronAPI seam (the C0 invokeCoded sextet + listeners) ─────────
const listPairsMock = mock(async (): Promise<ListPairsResponse> => ({ enabled: true, pairs: [] }))
const pairRespondMock = mock(async (_pairId: string, _allow: boolean): Promise<{ ok: true }> => ({ ok: true }))
const revokePairMock = mock(async (_pairId: string): Promise<{ ok: true }> => ({ ok: true }))
const setEnabledMock = mock(async (_enabled: boolean): Promise<{ ok: true; enabled: boolean }> => ({ ok: true, enabled: _enabled }))
const auditTailMock = mock(async (_limit?: number): Promise<{ lines: AuditLine[]; filePath?: string }> => ({ lines: [] }))
const homeDirMock = mock(async (): Promise<string> => '/home/tester')

type Listener = (event: never) => void
const listenerRegistry = new Map<string, Set<Listener>>()
function firePush(name: string, event: unknown): void {
  for (const cb of listenerRegistry.get(name) ?? []) (cb as (e: unknown) => void)(event)
}
function listenerMock(name: string) {
  return (cb: Listener) => {
    if (!listenerRegistry.has(name)) listenerRegistry.set(name, new Set())
    listenerRegistry.get(name)!.add(cb)
    return () => { listenerRegistry.get(name)!.delete(cb) }
  }
}

Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    extAccessListPairs: listPairsMock,
    extAccessPairRespond: pairRespondMock,
    extAccessRevokePair: revokePairMock,
    extAccessSetEnabled: setEnabledMock,
    extAccessAuditTail: auditTailMock,
    getHomeDir: homeDirMock,
    onExtAccessChanged: listenerMock('changed'),
    onExtAccessPairRequested: listenerMock('pairRequested'),
    onExtAccessPairResolved: listenerMock('pairResolved'),
    onExtAccessConfirmResolved: listenerMock('confirmResolved'),
  },
})

// Display-only clipboard seam (AC-C3-8 rides it).
const clipboardWrites: string[] = []
Object.defineProperty(window.navigator, 'clipboard', {
  configurable: true,
  value: {
    writeText: async (text: string) => { clipboardWrites.push(text) },
  },
})

const { cleanup, render, screen, fireEvent, waitFor, act } = await import('@testing-library/react')
const { default: ExternalAccessSettingsPage } = await import('../ExternalAccessSettingsPage')

function renderPage() {
  return render(createElement(I18nextProvider, { i18n }, createElement(ExternalAccessSettingsPage)))
}

// ── fixtures ─────────────────────────────────────────────────────────────────
const FUTURE = Date.now() + 4 * 60 * 1000
const PENDING_ID = 'pair-pending-0001'
const APPROVED_ID = 'pair-approved-0001'

function pendingRecord(overrides: Partial<PairRecord> = {}): PairRecord {
  return {
    pairId: PENDING_ID,
    name: 'contract-checker',
    status: 'pending',
    createdAt: new Date(FUTURE - 60_000).toISOString(),
    expiresAt: new Date(FUTURE).toISOString(),
    ...overrides,
  }
}

function approvedRecord(overrides: Partial<PairRecord> = {}): PairRecord {
  return {
    pairId: APPROVED_ID,
    name: 'scout-cli',
    status: 'approved',
    createdAt: new Date(FUTURE - 10 * 60_000).toISOString(),
    approvedAt: new Date(FUTURE - 5 * 60_000).toISOString(),
    approvedByAccountId: 'acc-1001',
    approvedByWorkspaceId: 'ws-01',
    lastSeenAt: new Date(FUTURE - 30_000).toISOString(),
    ...overrides,
  }
}

function requestedEvent(): PairRequestedEvent {
  return {
    pairId: PENDING_ID,
    name: 'contract-checker',
    pid: 4242,
    cliVersion: '0.131.0',
    workspaceId: 'ws-01',
    requestedAt: new Date(FUTURE - 60_000).toISOString(),
    expiresAt: new Date(FUTURE).toISOString(),
  }
}

function auditLine(seq: number, overrides: Partial<AuditLine> = {}): AuditLine {
  return {
    v: 1,
    seq,
    ts: new Date(FUTURE - seq * 1000).toISOString(),
    source: 'cli-direct',
    capability: 'project.create',
    risk: 'standard',
    summary: 'create project "X"',
    outcome: 'allowed',
    durationMs: 120,
    ...overrides,
  }
}

beforeEach(async () => {
  await i18n.changeLanguage('en')
  listenerRegistry.clear()
  listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [] }))
  auditTailMock.mockImplementation(async () => ({ lines: [] }))
  pairRespondMock.mockImplementation(async () => ({ ok: true }))
  revokePairMock.mockImplementation(async () => ({ ok: true }))
  setEnabledMock.mockImplementation(async (enabled) => ({ ok: true, enabled }))
  listPairsMock.mockClear()
  auditTailMock.mockClear()
  pairRespondMock.mockClear()
  revokePairMock.mockClear()
  setEnabledMock.mockClear()
  homeDirMock.mockClear()
  clipboardWrites.length = 0
})

afterEach(() => {
  cleanup()
  try {
    jest.useRealTimers()
  } catch {
    // already real
  }
})

describe('ExternalAccessSettingsPage — AC-C3-1 five sections render', () => {
  it('renders master switch, pending, authorized, audit and hint blocks', async () => {
    renderPage()
    await waitFor(() => expect(listPairsMock).toHaveBeenCalled())
    expect(screen.getByTestId('ext-access-enabled-toggle')).toBeTruthy()
    expect(screen.getByTestId('ext-access-pending-empty')).toBeTruthy()
    expect(screen.getByTestId('ext-access-authorized-empty')).toBeTruthy()
    // Audit block: the file-path row (empty tail renders the empty state, no table).
    expect(screen.getByTestId('ext-access-audit-path')).toBeTruthy()
    expect(screen.getByTestId('ext-access-audit-path-copy')).toBeTruthy()
    expect(screen.getByTestId('ext-access-audit-empty')).toBeTruthy()
    // Hint: the one-line polo pair.
    expect(screen.getByText(/polo pair/)).toBeTruthy()
    // No「打开」bridge anywhere in the audit block (裁决 3): only path + copy.
    expect(screen.queryByTestId('ext-access-audit-open')).toBeNull()
  })
})

describe('ExternalAccessSettingsPage — AC-C3-2 approve/deny + countdown', () => {
  it('approve rides pairRespond(id,true) and the re-read moves the row to authorized', async () => {
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [pendingRecord()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId(`ext-access-pending-row-${PENDING_ID}`)).toBeTruthy())

    // The pending card shows PID + CLI version from the pairRequested push
    // and the countdown face.
    firePush('pairRequested', requestedEvent())
    await waitFor(() => expect(screen.getByTestId(`ext-access-pending-countdown-${PENDING_ID}`)).toBeTruthy())
    expect(screen.getByTestId(`ext-access-pending-row-${PENDING_ID}`).textContent).toContain('4242')
    expect(screen.getByTestId(`ext-access-pending-row-${PENDING_ID}`).textContent).toContain('0.131.0')
    // Self-reported note (AC-C3-9's pair-card half).
    expect(screen.getByTestId(`ext-access-pending-row-${PENDING_ID}`).textContent).toContain('self-reported')

    // Approve → one respond, then the mock re-read answers "approved" — the
    // SAME pairId now carries the approval facts.
    pairRespondMock.mockImplementation(async (pairId, allow) => {
      expect(pairId).toBe(PENDING_ID)
      expect(allow).toBe(true)
      return { ok: true }
    })
    listPairsMock.mockImplementation(async () => ({
      enabled: true,
      pairs: [pendingRecord({
        status: 'approved' as const,
        approvedAt: new Date(Date.now()).toISOString(),
        approvedByAccountId: 'acc-1001',
        lastSeenAt: new Date(Date.now()).toISOString(),
      })],
    }))
    fireEvent.click(screen.getByTestId(`ext-access-pending-approve-${PENDING_ID}`))
    await waitFor(() => expect(pairRespondMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId(`ext-access-authorized-row-${PENDING_ID}`)).toBeTruthy())
    expect(screen.queryByTestId(`ext-access-pending-row-${PENDING_ID}`)).toBeNull()
    expect(pairRespondMock).toHaveBeenCalledTimes(1)
  })

  it('deny rides pairRespond(id,false) and the row leaves the pending list', async () => {
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [pendingRecord()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId(`ext-access-pending-row-${PENDING_ID}`)).toBeTruthy())
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [{ ...pendingRecord(), status: 'denied' as const }] }))
    fireEvent.click(screen.getByTestId(`ext-access-pending-deny-${PENDING_ID}`))
    await waitFor(() => expect(pairRespondMock).toHaveBeenCalledTimes(1))
    expect(pairRespondMock.mock.calls[0]).toEqual([PENDING_ID, false])
    await waitFor(() => expect(screen.queryByTestId(`ext-access-pending-row-${PENDING_ID}`)).toBeNull())
  })

  it('the pending countdown ticks and the expired face replaces the actions', async () => {
    jest.useFakeTimers()
    const soon = Date.now() + 2_500
    listPairsMock.mockImplementation(async () => ({
      enabled: true,
      pairs: [pendingRecord({ expiresAt: new Date(soon).toISOString() })],
    }))
    renderPage()
    // Resolve the initial reads under fake timers.
    await act(async () => {})
    const countdown = await waitFor(() => screen.getByTestId(`ext-access-pending-countdown-${PENDING_ID}`))
    expect(countdown.textContent).toContain('0:02')
    // Cross the deadline → the expired badge appears, buttons disable.
    await act(async () => { jest.advanceTimersByTime(3_000) })
    const row = screen.getByTestId(`ext-access-pending-row-${PENDING_ID}`)
    expect(row.textContent).toContain('Expired')
    expect((screen.getByTestId(`ext-access-pending-approve-${PENDING_ID}`) as HTMLButtonElement).disabled).toBe(true)
    expect((screen.getByTestId(`ext-access-pending-deny-${PENDING_ID}`) as HTMLButtonElement).disabled).toBe(true)
  })
})

describe('ExternalAccessSettingsPage — AC-C3-3/13 revoke double confirm', () => {
  it('cancel keeps the row and never calls revokePair', async () => {
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [approvedRecord()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId(`ext-access-authorized-row-${APPROVED_ID}`)).toBeTruthy())
    fireEvent.click(screen.getByTestId(`ext-access-authorized-revoke-${APPROVED_ID}`))
    // Double confirm is up, naming the pair; the row is still there.
    expect(screen.getByTestId('ext-access-revoke-confirm-title').textContent).toContain('Revoke')
    expect(screen.getByTestId('ext-access-revoke-confirm-body').textContent).toContain('scout-cli')
    expect(screen.getByTestId(`ext-access-authorized-row-${APPROVED_ID}`)).toBeTruthy()
    fireEvent.click(screen.getByTestId('ext-access-revoke-confirm-cancel'))
    expect(revokePairMock).toHaveBeenCalledTimes(0)
    expect(screen.getByTestId(`ext-access-authorized-row-${APPROVED_ID}`)).toBeTruthy()
  })

  it('confirm rides revokePair exactly once and the row disappears', async () => {
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [approvedRecord()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId(`ext-access-authorized-row-${APPROVED_ID}`)).toBeTruthy())
    fireEvent.click(screen.getByTestId(`ext-access-authorized-revoke-${APPROVED_ID}`))
    revokePairMock.mockImplementation(async (pairId) => {
      expect(pairId).toBe(APPROVED_ID)
      return { ok: true }
    })
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [] }))
    fireEvent.click(screen.getByTestId('ext-access-revoke-confirm-confirm'))
    await waitFor(() => expect(revokePairMock).toHaveBeenCalledTimes(1))
    await waitFor(() => expect(screen.getByTestId('ext-access-authorized-empty')).toBeTruthy())
  })
})

describe('ExternalAccessSettingsPage — AC-C3-4 master switch (renderer half)', () => {
  it('toggling off rides extAccessSetEnabled(false); the page renders the off state', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-enabled-toggle')).toBeTruthy())
    expect((screen.getByTestId('ext-access-enabled-toggle').querySelector('[role="switch"]') as HTMLElement).getAttribute('aria-checked')).toBe('true')
    listPairsMock.mockImplementation(async () => ({ enabled: false, pairs: [] }))
    fireEvent.click(screen.getByTestId('ext-access-enabled-toggle').querySelector('[role="switch"]')!)
    await waitFor(() => expect(setEnabledMock).toHaveBeenCalledTimes(1))
    expect(setEnabledMock.mock.calls[0]).toEqual([false])
    await waitFor(() => expect((screen.getByTestId('ext-access-enabled-toggle').querySelector('[role="switch"]') as HTMLElement).getAttribute('aria-checked')).toBe('false'))
    // The cap-side EXT_ACCESS_DISABLED gate and the unaffected conversation
    // tools are the C1 server behavior — not provable in this renderer suite.
  })
})

describe('ExternalAccessSettingsPage — AC-C3-6 audit rows', () => {
  it('renders the recent audit tail (newest first)', async () => {
    auditTailMock.mockImplementation(async (limit) => {
      expect(limit).toBe(200)
      return { lines: [auditLine(1), auditLine(2, { outcome: 'confirm_denied' as const, risk: 'high' as const })] }
    })
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-audit-row-2')).toBeTruthy())
    expect(screen.getByTestId('ext-access-audit-row-1')).toBeTruthy()
    expect(screen.getByTestId('ext-access-audit-row-2').textContent).toContain('project.create')
    expect(screen.getByTestId('ext-access-audit-row-2').textContent).toContain('Confirmed — denied')
    // The page calls auditTail with the 200 cap (最近 200 条).
    expect(auditTailMock).toHaveBeenCalledWith(200)
  })

  // POO-670 review (orphan key): settings.externalAccess.audit.empty existed in
  // all seven locales with no reference — an empty tail now renders the copy.
  it('an empty audit tail renders the empty state copy (no table)', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-audit-empty')).toBeTruthy())
    expect(screen.getByTestId('ext-access-audit-empty').textContent).toContain('No audit entries yet')
    expect(screen.queryByTestId('ext-access-audit-table')).toBeNull()
  })

  // POO-673 C6 (summaryKey 渲染贯通): a line carrying the structured key
  // renders the CURRENT locale's leaf copy; a line without one keeps the
  // server-rendered `summary` fallback (first row vs second row).
  it('audit summary prefers the per-locale summaryKey and falls back to summary', async () => {
    auditTailMock.mockImplementation(async () => ({
      lines: [
        auditLine(1, {
          summaryKey: 'capability.project.create.summary.default',
          summaryParams: { name: '季度OKR' },
        }),
        auditLine(2, { summary: 'legacy server-rendered summary' }),
      ],
    }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-audit-row-2')).toBeTruthy())
    // The keyed line renders the leaf copy (locale interpolation, not the raw
    // key and not the legacy summary); the unkeyed line keeps `summary`.
    const keyed = screen.getByTestId('ext-access-audit-row-1').textContent
    expect(keyed).toContain(String(i18n.t('capability.project.create.summary.default', { name: '季度OKR' })))
    expect(keyed).not.toContain('legacy server-rendered summary')
    expect(keyed).not.toContain('capability.project.create.summary.default')
    expect(screen.getByTestId('ext-access-audit-row-2').textContent).toContain('legacy server-rendered summary')
  })

  it('a coded EXT_ACCESS_* failure surfaces the per-code copy (error.* family stays C0)', async () => {
    const coded = new Error('polo-rpc-code:EXT_ACCESS_RATE_LIMITED:stub')
    ;(coded as { code?: string }).code = 'EXT_ACCESS_RATE_LIMITED'
    listPairsMock.mockImplementation(async () => { throw coded })
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-error-banner')).toBeTruthy())
    expect(screen.getByTestId('ext-access-error-banner').textContent).toContain('Too many pending requests')
  })
})

describe('ExternalAccessSettingsPage — AC-C3-8/9 audit path copy + authorized row facts', () => {
  it('shows the audit file path with a copy button (no open), copying the exact path', async () => {
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [approvedRecord()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-audit-path')).toBeTruthy())
    expect(screen.getByTestId('ext-access-audit-path').textContent).toBe('/home/tester/.polo-ai/external-access/audit.jsonl')
    expect(screen.queryByTestId('ext-access-audit-open')).toBeNull()
    fireEvent.click(screen.getByTestId('ext-access-audit-path-copy'))
    await waitFor(() => expect(clipboardWrites).toEqual(['/home/tester/.polo-ai/external-access/audit.jsonl']))
  })

  it('the authorized row shows approved time, account and last-used (AC-C3-9)', async () => {
    listPairsMock.mockImplementation(async () => ({ enabled: true, pairs: [approvedRecord()] }))
    renderPage()
    await waitFor(() => expect(screen.getByTestId(`ext-access-authorized-row-${APPROVED_ID}`)).toBeTruthy())
    const row = screen.getByTestId(`ext-access-authorized-row-${APPROVED_ID}`)
    expect(row.textContent).toContain('acc-1001')
    expect(row.textContent).toContain('Last used')
    expect(row.textContent).toContain('Active')
  })

  // POO-670 review P2-4: the server is the path authority (CONFIG_DIR may move
  // via POLO_AI_CONFIG_DIR) — when the auditTail response carries `filePath`
  // the page shows AND copies it, not the home-dir inference.
  it('prefers the server-provided audit filePath over the home-dir inference (display + copy same value)', async () => {
    const serverPath = '/custom/polo-config/external-access/audit.jsonl'
    auditTailMock.mockImplementation(async (limit) => {
      expect(limit).toBe(200)
      return { lines: [], filePath: serverPath }
    })
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-audit-path')).toBeTruthy())
    expect(screen.getByTestId('ext-access-audit-path').textContent).toBe(serverPath)
    fireEvent.click(screen.getByTestId('ext-access-audit-path-copy'))
    await waitFor(() => expect(clipboardWrites).toEqual([serverPath]))
  })

  it('keeps the home-dir inference when a re-read answers without filePath (no clobber)', async () => {
    renderPage()
    await waitFor(() => expect(screen.getByTestId('ext-access-audit-path')).toBeTruthy())
    expect(screen.getByTestId('ext-access-audit-path').textContent).toBe('/home/tester/.polo-ai/external-access/audit.jsonl')
    // A later push-driven re-read without the optional field must not blank the path.
    firePush('changed', undefined)
    await act(async () => {})
    expect(screen.getByTestId('ext-access-audit-path').textContent).toBe('/home/tester/.polo-ai/external-access/audit.jsonl')
  })
})
