/**
 * Scenario contract for the POO-359 branch session files E2E harness. Scenario
 * files only EXTEND this contract; the evidence receipts depend on the shape.
 */
import type { BrowserWindow, WebContents } from 'electron'
import type { BrowserAreaManager } from '../../../src/main/browser-area-manager'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'
import type { SessionManager } from '../../../../../packages/server-core/src/sessions/SessionManager'

/** capture(name, 'host') captures the host window; a WebContents target captures that page separately. */
export type CaptureTarget = 'host' | WebContents

export interface SourceSessionInput {
  workspaceRoot: string
  /** Session directory name (sanitized id, e.g. `sess-src01`). */
  sessionId: string
  /** Extra header stamps (productSpaceId / accountId / projectId / sdkSessionId…). */
  header?: Record<string, unknown>
  /** Raw message lines (JSON objects; embed absolute source paths directly). */
  messages?: Array<Record<string, unknown>>
  /** Content dirs seeded under the session dir (paths relative to it). */
  contentDirs?: Record<string, Array<{ path: string; content: string | Buffer }>>
}

export interface BranchFixtureInput {
  workspaceRoot: string
  /** The hand-written source session id. */
  sourceSessionId: string
  branchFromMessageId: string
  /** Personal committed space wiring (BRFE-04). When set, the source is
   * seeded as a managed session bound to the space/account/project. */
  space?: { productSpaceId: string; accountId: string; projectId: string; projectName: string }
  /** Extra CreateSessionOptions (name etc. — never branch keys). */
  createOptions?: Record<string, unknown>
}

export interface BranchFixtureResult {
  sessionId: string
  /** The branch session directory (normalized, like getSessionPath). */
  branchDir: string
  sourceDir: string
  /** createStoreRoot the branch landed in (workspace root or project store root). */
  storeRoot: string
  session: Record<string, unknown>
}

export interface ScenarioContext {
  /** The host anchor window (1440×900, minimal page). */
  host: BrowserWindow
  /** Invoke a channel over the REAL WsRpcServer / production files handlers. */
  rpc(channel: string, ...args: unknown[]): Promise<unknown>
  /**
   * Branch a hand-written source session through the REAL
   * SessionManager.createSession (branchFromSessionId / branchFromMessageId).
   * The only isolated seam is the agent preflight (getOrCreateAgent — real
   * backends need provider credentials; the repo's own branch tests stub the
   * exact same seam).
   */
  branch(input: BranchFixtureInput): Promise<BranchFixtureResult>
  /** Hand-write a session dir (jsonl header + message lines + content dirs). */
  writeSourceSession(input: SourceSessionInput): { sessionDir: string; sourceDir: string }
  /** REAL-home workspace root fresh per call (`~/poo359-e2e-<ts>-<suffix>`). */
  makeTestRoot(suffix: string): string
  /** The workspace id passed to SessionManager.createSession. */
  workspaceId: string
  /** Write a JSON evidence file into the evidence dir; returns its absolute path. */
  evidence(name: string, data?: unknown): string
  /** Capture a PNG + receipt; target 'host' or a page webContents. Returns the PNG path. */
  capture(name: string, target: CaptureTarget): Promise<string>
  /** The REAL BrowserAreaManager under test (BRFE-03). */
  browserArea: BrowserAreaManager
  /** The REAL BrowserPaneManager (area carrier plumbing). */
  manager: BrowserPaneManager
  /** Point the area's scope/session-dir resolvers + active session at a fixture. */
  configureArea(input: { sessionId: string; sessionDir: string; workspaceRoot: string }): void
  /** Destroy the area + embedded panes for a session (between faces/scenarios). */
  resetArea(sessionId: string): Promise<void>
  /** The production carrier window for a session's area, if popped out. */
  carrierWindow(sessionId: string): Electron.BrowserWindow | null
  /** Pop the area out into a real carrier window (production renderer page). */
  popOut(sessionId: string): void
  check(name: string, ok: boolean, detail?: unknown): void
  /** Structured note kept in runtime.json under fixtureNotes (diagnostics). */
  note(key: string, value: unknown): void
}

export interface Scenario {
  id: string
  title: string
  unit: string
  status: 'implemented'
  run(ctx: ScenarioContext): Promise<void>
}

/** Re-exported so scenarios can type local manager captures without a second import site. */
export type { SessionManager }
