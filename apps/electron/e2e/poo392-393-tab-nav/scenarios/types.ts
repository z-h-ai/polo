/**
 * POO-392/393 tab-nav scenario context contract. Additive only (the poo265
 * discipline: 后续单元只扩不改).
 */
import type { BrowserWindow } from 'electron'
import type { TabInstance } from '../../../src/shared/tab-browser-types'

export interface Scenario {
  id: string
  title: string
  unit: string
  /** 'implemented' runs in the default set; 'skipped' is registered with a
   * reason and never runs (the EVIDENCE table lists it explicitly). */
  status: 'implemented' | 'skipped'
  /** Why a scenario is 'skipped' (required for the EVIDENCE table). */
  skipReason?: string
  /** Acceptance scenario number(s) this harness entry maps to. */
  covers: string
  run: (ctx: ScenarioContext) => Promise<void>
}

export interface SettingsRowProbe {
  id: string | null
  label: string | null
}

export interface StripTabProbe {
  id: string
  type: string
  active: boolean
  title: string
  closeable: boolean
}

export interface ScenarioContext {
  host: BrowserWindow
  workspace: string
  session: string
  workspaceId: string
  evidence: (name: string, data?: unknown) => string
  capture: (name: string) => Promise<string>
  /** Bound per scenario run by the runner — calling the base instance throws. */
  check: (name: string, ok: boolean, detail?: unknown) => void
  /** Non-judging production-behavior observation (recorded into evidence). */
  recordObservation: (note: string, detail?: unknown) => void
  /** Emit a stub channel to the host page (native-menu / deep-link paths). */
  emit: (channel: string, ...args: unknown[]) => void
  /** evaluate JavaScript in the host page (the harness bridge surface). */
  js: <T = unknown>(expr: string) => Promise<T>
  until: (probe: () => unknown | Promise<unknown>, ms?: number) => Promise<void>
  consoleErrors: () => Array<{ webContentsId: number; message: string; url: string | null }>
  /** Declare this scenario's production-surface console errors expected. */
  claimConsoleErrors: () => void
  dialogs: () => Array<Record<string, unknown>>
  /** Every fixture pc call (method/outcome) in process order. */
  pcCalls: () => Array<{ method: string; outcome: string; summary: string }>
  /** Every fixture pm call (method/outcome) in process order. */
  pmCalls: () => Array<{ method: string; outcome: string; summary: string }>
  /** Audited fixture-stub calls (cancelProcessing and friends). */
  stubCalls: (method: string) => Array<{ scenario: string | null; args: unknown[]; at: string }>
  /** The pm save wire latency (PTB-11's saving-freeze window). */
  setPmLatency: (ms: number) => void
  /** The fixture's current saved project summary (what a reopen would show). */
  pmSummary: () => { id: string; name: string; purpose: string; instructions: string }
}

/** Helper-facing shape of a strip tab div (TopBar). */
export type { TabInstance }
