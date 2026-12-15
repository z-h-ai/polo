/**
 * POO-368 sidebar-UX scenario context contract. Extensions are additive only
 * (the poo265 discipline: 后续单元只扩不改).
 */
import type { BrowserWindow } from 'electron'
import type { BrowserPaneManager } from '../../../src/main/browser-pane-manager'
import type { BrowserAreaManager } from '../../../src/main/browser-area-manager'
import type { FixtureServer } from './fixture-server'

export type { FixtureServer }

export interface Scenario {
  id: string
  title: string
  unit: string
  /** 'implemented' runs in the default set; 'defined' is a placeholder that
   * fails loudly when explicitly selected. */
  status: 'implemented' | 'defined'
  /** Runs ONLY in the POO368_REDUCED_MOTION=1 pass (rule 17 reduced specs). */
  reducedOnly?: boolean
  run: (ctx: ScenarioContext) => Promise<void>
}

export interface ScenarioContext {
  host: BrowserWindow
  manager: BrowserPaneManager
  browserArea: BrowserAreaManager
  fixtureServer: FixtureServer
  /** The REAL-home test workspace root (poo368-test- prefix). */
  workspace: string
  session: string
  workspaceId: string
  /** True when this process runs the reduced-motion pass (SX-20). */
  reducedMotionPass: boolean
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
  pcCalls: () => Array<{ method: string; outcome: string; summary: string }>
  /** Arm/clear a coded fault on one pc method (SX-14's failure face). */
  configureFault: (method: string, fault: { code: string; message?: string; once?: boolean } | null) => void
  setLatency: (ms: number) => void
  /** Main-side park probe: per-instance hostMode/embedded truth (SX-05). */
  nativeFaces: () => Array<Record<string, unknown>>
  canvasApp: () => { appId: string; title: string; indexPath: string; version: number }
}
