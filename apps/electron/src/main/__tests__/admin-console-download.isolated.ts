import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'

type DownloadHandler = (_event: unknown, item: FakeDownloadItem) => void

type FakeDownloadItem = {
  filename: string
  saveDialogOptions: Array<Record<string, unknown>>
  savePathCalls: string[]
  prevented: boolean
  getFilename(): string
  setSaveDialogOptions(options: Record<string, unknown>): void
  setSavePath(path: string): void
}

type FakeSession = {
  partition: string
  downloadHandlers: DownloadHandler[]
  on(event: string, handler: DownloadHandler): void
}

const sessions = new Map<string, FakeSession>()

function getOrCreateSession(partition: string): FakeSession {
  let ses = sessions.get(partition)
  if (!ses) {
    ses = {
      partition,
      downloadHandlers: [],
      on: (event, handler) => {
        if (event === 'will-download') ses!.downloadHandlers.push(handler)
      },
    }
    sessions.set(partition, ses)
  }
  return ses
}

function makeItem(filename: string): FakeDownloadItem {
  const item: FakeDownloadItem = {
    filename,
    saveDialogOptions: [],
    savePathCalls: [],
    prevented: false,
    getFilename: () => item.filename,
    setSaveDialogOptions: (options) => {
      item.saveDialogOptions.push(options)
    },
    setSavePath: (path) => {
      item.savePathCalls.push(path)
    },
  }
  return item
}

mock.module('electron', () => ({
  session: {
    fromPartition: (partition: string) => getOrCreateSession(partition),
  },
}))
// admin-console transitively imports payment-center → webview-security, whose
// real module graph (app-sdk-service, ui-card-registry, electron ipcMain...)
// cannot load under bun test. The download test never exercises the gate —
// replace the whole module (complete named-export surface, bun validates
// static imports for every importer).
mock.module('../webview-security', () => ({
  setPaymentCenterPolicy: () => {},
  setPaymentCenterPartitionRegistrar: () => {},
  setAdminConsolePolicy: () => {},
  setAdminConsoleDownloadInstaller: () => {},
}))
mock.module('../logger', () => ({
  windowLog: {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  },
  // webview-security's module graph also imports mainLog (logger re-export
  // consumers) — the mock factory must provide every statically imported
  // binding (bun validates named exports for static imports).
  mainLog: {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  },
}))

const { adminConsolePartitionForAccount } = await import('../../shared/tab-browser-partition')
const { attachAdminConsoleDownloadHandler, __resetAdminConsoleForTests } = await import('../admin-console')

const ACCOUNT = 'account-a'
const ENTERPRISE_PARTITION = adminConsolePartitionForAccount(ACCOUNT, 'enterprise')
const CREATOR_PARTITION = adminConsolePartitionForAccount(ACCOUNT, 'creator')

beforeEach(() => {
  sessions.clear()
  __resetAdminConsoleForTests()
})

afterEach(() => {
  __resetAdminConsoleForTests()
})

describe('admin console download policy (POO-326 U5, rule 13)', () => {
  it('arms once per partition: a second attach does not add a second will-download handler', () => {
    attachAdminConsoleDownloadHandler(ENTERPRISE_PARTITION)
    expect(getOrCreateSession(ENTERPRISE_PARTITION).downloadHandlers).toHaveLength(1)

    attachAdminConsoleDownloadHandler(ENTERPRISE_PARTITION)
    expect(getOrCreateSession(ENTERPRISE_PARTITION).downloadHandlers).toHaveLength(1)

    // Each side's partition arms independently.
    attachAdminConsoleDownloadHandler(CREATOR_PARTITION)
    expect(getOrCreateSession(CREATOR_PARTITION).downloadHandlers).toHaveLength(1)
  })

  it('the handler only raises the save dialog with the filename as defaultPath — never setSavePath, never preventDefault', () => {
    attachAdminConsoleDownloadHandler(ENTERPRISE_PARTITION)

    const item = makeItem('invoice-2026-11.pdf')
    getOrCreateSession(ENTERPRISE_PARTITION).downloadHandlers[0]!({}, item)
    expect(item.saveDialogOptions).toEqual([{ defaultPath: 'invoice-2026-11.pdf' }])
    expect(item.savePathCalls).toEqual([])
    expect(item.prevented).toBe(false)
  })

  it('foreign partitions never arm a download handler', () => {
    attachAdminConsoleDownloadHandler('persist:payment-center-forged')
    attachAdminConsoleDownloadHandler('persist:tab-app-whatever')
    expect(getOrCreateSession('persist:payment-center-forged').downloadHandlers).toHaveLength(0)
    expect(getOrCreateSession('persist:tab-app-whatever').downloadHandlers).toHaveLength(0)
  })
})
