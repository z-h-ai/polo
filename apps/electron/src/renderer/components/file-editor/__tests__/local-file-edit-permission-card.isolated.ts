/**
 * POO-450 (U12, UEE-31) — the external-location write authorization card:
 * the check rides `file:edit writeGrant check`, each of the four keys maps to
 * its own grant LEVEL (`once` / `session` / `project`), 不允许 NEVER issues a
 * grant call (拒绝→不改), a granted answer settles the host, and a refusal /
 * transport failure keeps the card up with the failure line.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/local-file-edit-permission-card.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const stubT = (key: string, opts?: Record<string, unknown>) => (opts ? `${key} ${JSON.stringify(opts)}` : key)

mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))

const grantRequests: Array<Record<string, unknown>> = []
let nextGrantResponse: unknown = { op: 'writeGrant', result: { status: 'granted' } }
let nextCheckResponse: unknown = { op: 'writeGrant', result: { required: true, granted: false, writeScope: 'external' } }
let failGrant = false

function installElectronApi() {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      fileEdit: async (request: Record<string, unknown>) => {
        if (request.op === 'writeGrant' && request.action === 'check') {
          grantRequests.push(request)
          return nextCheckResponse
        }
        if (request.op === 'writeGrant' && request.action === 'grant') {
          grantRequests.push(request)
          if (failGrant) throw new Error('transport gone')
          return nextGrantResponse
        }
        throw new Error(`unexpected request ${JSON.stringify(request)}`)
      },
    },
  })
}

const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { LocalFileEditPermissionCard, useFileWriteGrant } = await import('../LocalFileEditPermissionCard')

const PATH = '/Users/me/Downloads/年报.csv'

interface Harness {
  settled: Array<'granted' | 'not-needed' | 'denied'>
  denied: number
  phase: string
  controller: { recheck: () => void }
}

/** Mounts card + hook together, mirroring the host wiring (the card shows
 * while the grant is needed / failed; the host closes it on settle/deny). */
function Harness(props: { path: string | null; sessionId?: string }) {
  const controller = useFileWriteGrant(props.path, {
    sessionId: props.sessionId,
    onSettled: (phase) => { harness.settled.push(phase) },
  })
  harness.phase = controller.phase
  harness.controller = controller
  if (props.path === null) return null
  if (controller.phase !== 'needed' && controller.phase !== 'unavailable' && controller.phase !== 'checking') return null
  return createElement(LocalFileEditPermissionCard as unknown as (props: Record<string, unknown>) => React.ReactElement, {
    path: props.path,
    fileName: '年报.csv',
    controller,
    onDeny: () => { harness.denied += 1 },
  })
}

const harness: Harness = { settled: [], denied: 0, phase: 'checking', controller: null as never }

const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  installElectronApi()
  grantRequests.length = 0
  nextGrantResponse = { op: 'writeGrant', result: { status: 'granted' } }
  nextCheckResponse = { op: 'writeGrant', result: { required: true, granted: false, writeScope: 'external' } }
  failGrant = false
  harness.settled.length = 0
  harness.denied = 0
})

afterEach(() => {
  cleanup()
  return settle()
})

async function renderCard() {
  await act(async () => {
    render(createElement(Harness, { path: PATH }))
  })
  await waitFor(() => expect(screen.getByTestId('file-edit-permission-card')).toBeTruthy())
  await waitFor(() => expect(harness.phase).toBe('needed'))
  // The check request rode writeGrant check with the absolute path.
  expect(grantRequests).toEqual([{ op: 'writeGrant', action: 'check', path: PATH }])
}

describe('POO-450 U12 LocalFileEditPermissionCard: the four keys → their grant levels', () => {
  it('允许一次 → once', async () => {
    await renderCard()
    await act(async () => { fireEvent.click(screen.getByTestId('file-edit-permission-once')) })
    await waitFor(() => expect(harness.phase).toBe('granted'))
    expect(grantRequests[1]).toEqual({ op: 'writeGrant', action: 'grant', path: PATH, level: 'once' })
    expect(harness.settled).toEqual(['granted'])
  })

  it('这次对话都允许 → session (the sessionId scopes the remembered grant)', async () => {
    cleanup()
    await act(async () => {
      render(createElement(Harness, { path: PATH, sessionId: 'sess-9' }))
    })
    await waitFor(() => expect(harness.phase).toBe('needed'))
    await act(async () => { fireEvent.click(screen.getByTestId('file-edit-permission-session')) })
    await waitFor(() => expect(harness.phase).toBe('granted'))
    expect(grantRequests[1]).toEqual({ op: 'writeGrant', action: 'grant', path: PATH, level: 'session', sessionId: 'sess-9' })
  })

  it('以后都不再问 → project (the persistent level)', async () => {
    await renderCard()
    await act(async () => { fireEvent.click(screen.getByTestId('file-edit-permission-project')) })
    await waitFor(() => expect(harness.phase).toBe('granted'))
    expect(grantRequests[1]).toEqual({ op: 'writeGrant', action: 'grant', path: PATH, level: 'project' })
  })

  it('不允许 closes WITHOUT any grant call (拒绝→不改)', async () => {
    await renderCard()
    await act(async () => { fireEvent.click(screen.getByTestId('file-edit-permission-deny')) })
    await settle()
    expect(grantRequests).toHaveLength(1) // the check only
    expect(grantRequests.every((r) => r.action !== 'grant')).toBe(true)
    expect(harness.denied).toBe(1)
    expect(harness.settled).toEqual([]) // deny is the host's business — the card never settles it as granted
    expect(harness.phase).toBe('needed')
  })
})

describe('POO-450 U12 LocalFileEditPermissionCard: the verdict edges', () => {
  it('already granted / own scope → no card needed, the host settles immediately', async () => {
    nextCheckResponse = { op: 'writeGrant', result: { required: true, granted: true, writeScope: 'external' } }
    await act(async () => {
      render(createElement(Harness, { path: PATH }))
    })
    await waitFor(() => expect(harness.phase).toBe('not-needed'))
    expect(harness.settled).toEqual(['not-needed'])
    expect(screen.queryByTestId('file-edit-permission-card')).toBeNull()

    nextCheckResponse = { op: 'writeGrant', result: { required: false, granted: true, writeScope: 'own' } }
    cleanup()
    await act(async () => {
      render(createElement(Harness, { path: PATH }))
    })
    await waitFor(() => expect(harness.phase).toBe('not-needed'))
  })

  it('a refused / failed grant keeps the card up with the failure line (no silent grant)', async () => {
    await renderCard()
    nextGrantResponse = { op: 'writeGrant', result: { status: 'failed', reason: 'out-of-scope' } }
    await act(async () => { fireEvent.click(screen.getByTestId('file-edit-permission-once')) })
    await settle()
    expect(screen.getByTestId('file-edit-permission-error').textContent).toContain('fileEditor.permission.grantFailed')
    expect(harness.settled).toEqual([])

    failGrant = true
    await act(async () => { fireEvent.click(screen.getByTestId('file-edit-permission-project')) })
    await settle()
    expect(screen.getByTestId('file-edit-permission-error').textContent).toContain('fileEditor.permission.grantFailed')
    expect(harness.settled).toEqual([])
    expect(harness.phase).toBe('unavailable')
  })

  it('no bridge (missing api) degrades OPEN — no requests, the card shows the failure line', async () => {
    delete (window as unknown as { electronAPI?: unknown }).electronAPI
    await act(async () => {
      render(createElement(Harness, { path: PATH }))
    })
    await settle()
    expect(harness.phase).toBe('unavailable')
    expect(grantRequests).toEqual([])
    expect(harness.settled).toEqual([])
    expect(screen.getByTestId('file-edit-permission-error').textContent).toContain('fileEditor.permission.grantFailed')
  })
})
