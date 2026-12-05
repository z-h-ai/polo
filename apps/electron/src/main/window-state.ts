import { writeFileSync, existsSync, mkdirSync } from 'fs'
import { readJsonFileSync } from '@polo-ai/shared/utils/files'
import { CONFIG_DIR } from '@polo-ai/shared/config/paths'
import { mainLog } from './logger'
import { join } from 'path'

export interface WindowBounds {
  x: number
  y: number
  width: number
  height: number
}

export interface SavedWindow {
  type: 'main'
  workspaceId: string
  bounds: WindowBounds
  focused?: boolean
  // Full URL captured from webContents.getURL() at quit time.
  // May be localhost (dev) or file:// (prod) — both are safe to store because
  // createWindow() never loads this URL directly. It extracts query params
  // (workspaceId, route, focused, etc.) and rebuilds the URL from __dirname
  // (prod) or the current dev server (dev). See window-manager.ts restoreUrl.
  url?: string
}

export interface WindowState {
  windows: SavedWindow[]
  lastFocusedWorkspaceId?: string
}

// R-AT: resolve via the shared multi-instance-aware CONFIG_DIR (honors
// POLO_AI_CONFIG_DIR) — the previous hardcoded ~/.polo-ai made isolated
// instances share (and clobber) one window-state file.
const WINDOW_STATE_FILE = join(CONFIG_DIR, 'window-state.json')

/**
 * Save the current window state (windows with bounds and type)
 */
export function saveWindowState(state: WindowState): void {
  try {
    // Ensure config directory exists
    if (!existsSync(CONFIG_DIR)) {
      mkdirSync(CONFIG_DIR, { recursive: true })
    }

    writeFileSync(WINDOW_STATE_FILE, JSON.stringify(state, null, 2), 'utf-8')
    mainLog.info('[WindowState] Saved window state:', state.windows.length, 'windows')
  } catch (error) {
    mainLog.error('[WindowState] Failed to save window state:', error)
  }
}

/**
 * POO-265 U6 r1 (review M1): keep at most ONE saved main window per
 * workspace. A pre-fix build could persist a carrier window as a second
 * `type: 'main'` entry for its workspace; restoring that state verbatim
 * opened duplicate main windows on the next launch. First occurrence wins —
 * the saved order is the WindowManager's insertion order (oldest first), and
 * the `focused` flag travels with its own entry.
 */
export function dedupeSavedWindows(windows: SavedWindow[]): SavedWindow[] {
  const seen = new Set<string>()
  const kept: SavedWindow[] = []
  for (const saved of windows) {
    if (seen.has(saved.workspaceId)) continue
    seen.add(saved.workspaceId)
    kept.push(saved)
  }
  return kept
}

/**
 * Load the saved window state
 */
export function loadWindowState(): WindowState | null {
  try {
    if (!existsSync(WINDOW_STATE_FILE)) {
      return null
    }

    const raw = readJsonFileSync(WINDOW_STATE_FILE)

    // Validate format
    const state = raw as WindowState
    if (!Array.isArray(state.windows)) {
      mainLog.warn('[WindowState] Invalid window state file, ignoring')
      return null
    }

    mainLog.info('[WindowState] Loaded window state:', state.windows.length, 'windows')
    return state
  } catch (error) {
    mainLog.error('[WindowState] Failed to load window state:', error)
    return null
  }
}

/**
 * Clear the saved window state
 */
export function clearWindowState(): void {
  try {
    if (existsSync(WINDOW_STATE_FILE)) {
      writeFileSync(WINDOW_STATE_FILE, JSON.stringify({ windows: [] }, null, 2), 'utf-8')
      mainLog.info('[WindowState] Cleared window state')
    }
  } catch (error) {
    mainLog.error('[WindowState] Failed to clear window state:', error)
  }
}
