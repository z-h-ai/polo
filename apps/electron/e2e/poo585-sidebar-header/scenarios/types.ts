/**
 * POO-585 universal-editor scenario context contract (cloned from poo449's,
 * which cloned poo368's). Extensions over poo449 are additive only and carry
 * the U14 harness surfaces:
 * - injectFileEditResult: the synthetic session-event injection (interface D);
 * - configureWriteFault / fileWriteCalls / fileEditCalls: the production
 *   write-pipeline fault injection + wire logs;
 * - clipboardWrite: real Electron clipboard for the SBH-HOLD-14 paste guard;
 * - sendMessageCalls / notificationCalls: the popout send bridge and the
 *   appliedAfterWait notification recorders;
 * - carriers: the popout carrier windows (SBH-HOLD-35 drives them directly).
 */
import type { BrowserWindow } from 'electron'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'
import type { BrowserAreaManager } from '../../../src/main/browser-area-manager'
import type { FileEditOp, FileEditChangeRecord, FileEditNotDone } from '@polo-ai/shared/protocol'
import type { FixtureServer } from './fixture-server'

export type { FixtureServer }

export interface Scenario {
  id: string
  title: string
  unit: string
  /** 'implemented' runs in the default set; 'defined' is a placeholder that
   * fails loudly when explicitly selected; 'manual' (SBH-HOLD-06-DIAG precedent)
   * is an explicit-run-only diagnostic — never in the default set, selected
   * by id (POO585_SCENARIOS=SBH-HOLD-06-DIAG) when its evidence is needed. U14
   * acceptance scenarios ship everything implemented — this harness never
   * skips. */
  status: 'implemented' | 'defined' | 'manual'
  run: (ctx: ScenarioContext) => Promise<void>
}

/** The synthetic injection payload (interface D), main-side documented. */
export interface InjectInput {
  sessionId?: string
  path?: string
  toolUseId?: string
  edits?: FileEditOp[]
  status?: 'applied' | 'partial' | 'nothing-to-do' | 'deferred' | 'blocked' | 'failed'
  changes?: FileEditChangeRecord[]
  notDone?: FileEditNotDone[]
  note?: string
  needsReply?: boolean
  points?: { point: string; done: number; notDone: number }[]
  forkedPath?: string
  appliedAfterWait?: boolean
  heldBy?: string
  eventType?: 'file_edit_result' | 'open_file_in_sidebar'
  title?: string
}

export interface ScenarioContext {
  host: BrowserWindow
  manager: BrowserPaneManager
  browserArea: BrowserAreaManager
  fixtureServer: FixtureServer
  /** The REAL-home test workspace root (poo585-test- prefix). */
  workspace: string
  session: string
  workspaceId: string
  evidence: (name: string, data?: unknown) => string
  capture: (name: string, target?: 'host' | Electron.WebContents) => Promise<string>
  /** Bound per scenario run by the runner — calling the base instance throws. */
  check: (name: string, ok: boolean, detail?: unknown) => void
  /** evaluate JavaScript in the host page (the harness bridge surface). */
  js: <T = unknown>(expr: string) => Promise<T>
  until: (probe: () => unknown | Promise<unknown>, ms?: number) => Promise<void>
  guestConsoleErrors: () => Array<{ webContentsId: number; message: string; url: string | null; line: number }>
  consoleErrors: () => Array<{ webContentsId: number; message: string; url: string | null }>
  /** Declare this scenario's production-surface console errors expected. */
  claimConsoleErrors: () => void
  osOpens: () => Array<{ kind: string; target: string; claimed: boolean }>
  /** Declare this scenario's recorded OS opens expected. */
  claimOsOpens: () => void
  dialogs: () => Array<Record<string, unknown>>
  openFileWires: () => Array<{ scenario: string | null; workspaceId: string | null; input: Record<string, unknown>; at: string }>
  /** POO-585: the production write-pipeline wire log (per scenario). */
  fileWriteCalls: () => Array<{ input: Record<string, unknown>; outcome: string }>
  /** POO-585: the production edit-pipeline wire log (per scenario). */
  fileEditCalls: () => Array<{ request: string; outcome: string }>
  /** POO-585: the synthetic session-event injection (interface D). */
  injectFileEditResult: (input: InjectInput) => Promise<unknown>
  /** POO-585: arm/clear the structured write fault (SBH-HOLD-25). */
  configureWriteFault: (fault: { operation?: 'write' | 'rename' | 'fsync' | 'history'; errno?: string | null; remainingFailures: number } | null) => void
  /** POO-585: the REAL Electron clipboard (SBH-HOLD-14's paste guard). */
  clipboardWrite: (text: string) => void
  /** POO-585: the popout direct-send bridge + notification recorders. */
  sendMessageCalls: () => Array<{ sessionId: unknown; message: unknown; options: unknown }>
  notificationCalls: () => Array<{ title: unknown; body: unknown }>
  /** POO-585: the live popout carrier windows (SBH-HOLD-35). */
  carriers: () => Electron.BrowserWindow[]
  pcCalls: () => Array<{ method: string; outcome: string; summary: string }>
  /** Arm/clear a coded fault on one pc method. */
  configureFault: (method: string, fault: { code: string; message?: string; once?: boolean } | null) => void
  setLatency: (ms: number) => void
  /** Main-side park probe: per-instance hostMode/embedded truth. */
  nativeFaces: () => Array<Record<string, unknown>>
}
