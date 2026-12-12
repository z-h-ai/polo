/**
 * Scenario contract for the POO-265 unified-browser E2E harness.
 *
 * Later units (U4b onwards) only EXTEND this contract (e.g. add canvas or
 * file-tab helpers); they must not change the shape of the members below —
 * the skeleton scenarios and the evidence receipts depend on them.
 */
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'
import type { BrowserAreaManager } from '../../../src/main/browser-area-manager'

/** capture(name, 'host') captures the host window; a WebContents target captures that page separately. */
export type CaptureTarget = 'host' | WebContents

export interface FixtureServer {
  /** Actual bound port (127.0.0.1). */
  readonly port: number
  /** Absolute fixture URL for a path, e.g. url('/links.html'). */
  url(path: string): string
  /** Total request count (no argument) or the count for one path. */
  hits(path?: string): number
  /** Full per-path count map (goes into runtime.json). */
  counts(): Record<string, number>
  /** N4: clear all hit counters (the harness calls this before every scenario; a scenario may re-zero mid-run). */
  reset(): void
}

/** R1: one console error fired by a page under test (guest — anything that is not a production surface, see main.ts). Evidence only — never auto-fails the run. */
export interface GuestConsoleError {
  /** Scenario running when the message fired ('null' outside any scenario). */
  scenario: string | null
  message: string
  /** Page URL at message time. */
  url: string | null
  /** Line number in the log source. */
  line: number
  webContentsId: number
}

export interface ScenarioContext {
  /** The host workbench window (1440×900) running the production host page. */
  host: BrowserWindow
  /** Production BrowserPaneManager under test. */
  manager: BrowserPaneManager
  /** POO-265 U8 (U8a): the area truth — `browserArea.openFile(...)` creates file tabs directly (no renderer link interception). */
  /** U6: the same manager owns the independent-window carrier (`popOut` / `returnToSidebar` / `getPopoutWindows`). */
  browserArea: BrowserAreaManager
  /** Local http fixture server (links/form/find/occlusion/local-html pages). */
  fixtureServer: FixtureServer
  /** Local temp workspace dir; contains a fixtures/local-html copy. Removed after the run. */
  workspace: string
  /** Fixture session id (`sess-a`). */
  session: string
  /** Fixture workspace id (`ws-a`). */
  workspaceId: string
  /** Write a JSON evidence file into the evidence dir; returns its absolute path. */
  evidence(name: string, data?: unknown): string
  /** Capture a PNG + receipt (never composited); target 'host' or a page webContents. Returns the PNG path. */
  capture(name: string, target: CaptureTarget): Promise<string>
  /** Record a named assertion for the running scenario (goes into runtime.json). */
  check(name: string, ok: boolean, detail?: unknown): void
  /**
   * R1/R7: console errors (level=error) fired by pages under test (guest —
   * everything that is not a production surface, see main.ts), scoped to the
   * CURRENTLY RUNNING scenario and in arrival order. These never auto-fail
   * the run — scenarios positively assert on them (e.g. BROWSER-02 asserts
   * the out-of-whitelist image was blocked by CSP). Returns a copy; the full
   * cross-scenario list stays in runtime.json.
   */
  guestConsoleErrors(): GuestConsoleError[]
  /**
   * BROWSER-07: configure the answer the dialog.showMessageBox stub returns.
   * Production requestDestroy pops a native confirm dialog when the assistant
   * controls the tab; the harness stubs it (records into runtime.json's
   * `dialogs`). Default 0 = the production cancelId — cancel. Reset to 0
   * before every scenario.
   */
  setDialogResponse(response: number): void
  /**
   * U9 (BROWSER-13): the recorded native confirm-dialog copy since the
   * scenario started (title / message / detail / buttons; the native dialog
   * is part of the copy-scan scope). Reset per scenario like the other
   * recorders.
   */
  dialogs(): Array<Record<string, unknown>>
  /**
   * U9 (B13 smoke): the `shell.openExternal` records (recorder stub)
   * attributed to the CURRENT scenario, and the claim switch — a scenario
   * that asserts the system-browser handoff marks its opens as expected so
   * the run-end guard only fails on UNCLAIMED opens.
   */
  externalOpens(): Array<{ scenario: string | null; url: string; claimed: boolean }>
  claimExternalOpens(): void
  /**
   * U7 (BROWSER-10): the area context-menu TEMPLATES built since the
   * scenario started (the harness records them in Main and neutralizes the
   * native popup — a native menu is unanswerable in automation). The D12
   * item list is asserted through this.
   */
  contextMenus(): Array<Record<string, unknown>>
  /**
   * U6U7 r1 (BROWSER-10 ⌘F): the counted relay-chain legs — findInPage calls
   * reaching BPM through the fixture bridge, the ENGINE's found-in-page
   * events on any webContents, and the Main onFindResult relays. Reset per
   * scenario.
   */
  findCounters(): { findInPageCalls: number; foundInPageEvents: number; findResultRelays: number }
  /** POO-265 U5: the recorded browserArea.pinCanvasTab AUDIT-leg calls (reset per scenario). */
  canvasPinCalls(): Array<Record<string, unknown>>
  /** POO-265 U5: evaluate JS inside the canvas guest page (BROWSER-09's guest-state check). */
  canvasGuestEval(expr: string): Promise<unknown>
  /**
   * integ fix: non-throwing readiness probe for the REAL canvas carrier —
   * true once the guest webContents exists (it lives inside the Main-side
   * carrier BrowserView and is created only after the carrier page loaded its
   * `<webview>` and the guest navigated to the bundle). The host page's
   * `[data-testid="native-canvas-surface"]` placeholder mounts well before
   * this, so carrier-dependent waits must probe HERE, not at the DOM.
   */
  canvasCarrierReady(): boolean
  /**
   * r2 (review Nit-1): the Main-side mount truth for the session's canvas
   * carrier — the webContents id of the window the REQUESTED APP's embedded
   * view currently lives in, null when unmounted (r2 review Nit-C: keyed by
   * appId — a session may carry several apps). The web-tab counterpart is
   * `(manager.getInstance(id) as any).embeddedHostWindow`.
   */
  canvasMountedIn(appId: string): number | null
  /** POO-265 U5: the fixture canvas app payload (matches main.ts's laid-out bundle). */
  canvasApp(): { appId: string; title: string; indexPath: string; version?: number }
}

export type ScenarioStatus = 'implemented' | 'defined' | 'smoke'

export interface Scenario {
  /** Registry id, e.g. 'SMOKE-01', 'BROWSER-01'. */
  id: string
  /** Human title (one line). */
  title: string
  /** Unit that implements this scenario per the Plan Proof table (H0 for the smoke). */
  unit: string
  /**
   * 'implemented' scenarios run by default; 'defined' ones throw 'not
   * implemented'; 'smoke' scenarios (U8b: SMOKE-CDN) run ONLY when explicitly
   * selected via POO265_SCENARIOS and their failures are recorded without
   * failing the run's exit code (the real-CDN smoke must not block acceptance
   * on an offline runner — U8 dispatch).
   */
  status: ScenarioStatus
  run(ctx: ScenarioContext): Promise<void>
}
