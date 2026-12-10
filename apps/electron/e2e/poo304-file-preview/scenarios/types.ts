/**
 * Scenario contract for the POO-304 chat file preview E2E harness. Scenario
 * files only EXTEND this contract; the evidence receipts depend on the shape.
 */
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'
import type { BrowserAreaManager } from '../../../src/main/browser-area-manager'

/** capture(name, 'host') captures the host window; a WebContents target captures that page separately. */
export type CaptureTarget = 'host' | WebContents

export interface GuestConsoleError {
  scenario: string | null
  message: string
  url: string | null
  line: number
  webContentsId: number
}

/** A production-surface console error (no scenario attribution / line here —
 * the full record lives in runtime.json). */
export interface ConsoleErrorRecord {
  webContentsId: number
  message: string
  url: string | null
}

/** One recorded OS-boundary attempt (openUrl / openFile / showInFolder /
 * shell.openExternal). Scenarios assert against their own records; UNCLAIMED
 * records fail the run. */
export interface OsOpenRecord {
  scenario: string | null
  kind: string
  target: string
  claimed: boolean
  at: string
}

/** The recorded browserArea.openFile wire call (REF scenarios assert the
 * renderer-side ref payload on this). */
export interface OpenFileWireCall {
  scenario: string | null
  workspaceId: string | null
  input: Record<string, unknown>
  at: string
}

export interface PcCallRecord {
  method: string
  input: Record<string, unknown>
  at: string
  note?: string
}

export interface ScenarioContext {
  /** The host workbench window (1440×900) running the production host page. */
  host: BrowserWindow
  /** Production BrowserPaneManager under test. */
  manager: BrowserPaneManager
  /** The area truth — openFile / reference tabs / the U6 popout carrier. */
  browserArea: BrowserAreaManager
  /** REAL-home test workspace (`~/poo304-test-…`); removed after the run. */
  workspace: string
  /** HTML outside the session ∪ workspace scope dirs (TAB-03's source tab). */
  outsideHtml: string
  /** Fixture session id (`sess-p304`). */
  session: string
  /** Fixture workspace id (`ws-p304`). */
  workspaceId: string
  /** Write a JSON evidence file into the evidence dir; returns its absolute path. */
  evidence(name: string, data?: unknown): string
  /** Capture a PNG + receipt; target 'host' or a page webContents. Returns the PNG path. */
  capture(name: string, target: CaptureTarget): Promise<string>
  /**
   * Capture a PNG + receipt of a HOST-PAGE ELEMENT region (bounding-rect
   * crop of the full-page capture). Returns the PNG path, or null when the
   * selector matches nothing / the rect is empty — REALDOC's content
   * close-ups crop `[data-testid="office-preview-scroll"]` this way.
   */
  captureRegion(name: string, selector: string): Promise<string | null>
  /** Record a named assertion for the running scenario (goes into runtime.json). */
  check(name: string, ok: boolean, detail?: unknown): void
  /** Guest console errors (level=error) of the CURRENT scenario, in arrival order. */
  guestConsoleErrors(): GuestConsoleError[]
  /** Production-surface console errors (level=error) of the CURRENT scenario, in arrival order. */
  consoleErrors(): ConsoleErrorRecord[]
  /** The OS-boundary records attributed to the CURRENT scenario. */
  osOpens(): OsOpenRecord[]
  /** Mark the CURRENT scenario's OS records as expected (asserted handoffs). */
  claimOsOpens(): void
  /**
   * Claim the CURRENT scenario's production-surface console errors: the SEC
   * scenarios feed HOSTILE documents into the real renderers on the host
   * page, so untrusted-content noise is EXPECTED there. The claim is
   * recorded per entry in runtime.json — everything unclaimed still fails.
   */
  claimConsoleErrors(): void
  /** The browserArea.openFile wire calls of the CURRENT scenario. */
  openFileWires(): OpenFileWireCall[]
  /** The fixture project store's call log (method + input). */
  pcCalls(): PcCallRecord[]
  /** Configure the REF scenarios' fixture assets (REAL confirm gate). */
  configurePcAssets(assets: Array<{ id: string; name?: string; version?: number; grantBytes?: number; source?: 'probe-docx' | 'sparse' }>): void
  /** Delay every pcFetchProjectFile answer (REF-03's spinner observation). */
  setPcFetchDelay(ms: number): void
}

export interface Scenario {
  id: string
  title: string
  unit: string
  status: 'implemented'
  run(ctx: ScenarioContext): Promise<void>
}
