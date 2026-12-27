/**
 * POO-514 V6 — the front desk's state file (front-desk-state.json).
 *
 * Lives in the WORKSPACE MESSAGING DIR — the same directory as
 * bindings.json (the host injects that dir; server-core never guesses a
 * path). Contents:
 *   focus[projectId]                — the session each project's messages continue in
 *   pendingAsk[channelKey]          — the deferred ask (10 min expiry)
 *   lastRoute[channelKey]           — where this channel's last message landed
 *
 * Best-effort by the BindingStore's convention: a corrupt file degrades to
 * an empty state; a failed write logs and keeps the in-memory copy.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  FRONT_DESK_PENDING_ASK_TTL_MS,
  type FrontDeskFocus,
  type FrontDeskLastRoute,
  type FrontDeskPendingAsk,
  type FrontDeskStateStore,
} from './types.ts'

interface FrontDeskStateFile {
  focus?: Record<string, FrontDeskFocus>
  pendingAsk?: Record<string, FrontDeskPendingAsk>
  lastRoute?: Record<string, FrontDeskLastRoute>
}

const STATE_FILE = 'front-desk-state.json'

export function isPendingAskUsable(ask: FrontDeskPendingAsk | null | undefined, now: number): ask is FrontDeskPendingAsk {
  return !!ask && Array.isArray(ask.options) && ask.options.length > 0 && ask.expiresAt > now
}

export function createFrontDeskStateStore(messagingDir: string): FrontDeskStateStore {
  const filePath = join(messagingDir, STATE_FILE)
  let state: FrontDeskStateFile = load()

  function load(): FrontDeskStateFile {
    try {
      if (!existsSync(filePath)) return {}
      const parsed = JSON.parse(readFileSync(filePath, 'utf-8')) as FrontDeskStateFile
      if (!parsed || typeof parsed !== 'object') return {}
      return parsed
    } catch {
      // A corrupt file degrades to empty state — the next write replaces it.
      return {}
    }
  }

  function persist(): void {
    try {
      if (!existsSync(messagingDir)) mkdirSync(messagingDir, { recursive: true })
      writeFileSync(filePath, `${JSON.stringify(state, null, 2)}\n`, 'utf-8')
    } catch {
      // Best-effort: the in-memory copy stays authoritative for this run.
    }
  }

  return {
    getFocus(): FrontDeskFocus | null {
      return state.focus && Object.keys(state.focus).length > 0
        ? Object.values(state.focus).sort((a, b) => b.at - a.at)[0] ?? null
        : null
    },
    setFocus(focus: FrontDeskFocus): void {
      state.focus ??= {}
      // focus[projectId] — one focus session per project.
      if (focus.projectId) state.focus[focus.projectId] = focus
      persist()
    },
    getPendingAsk(channelKey: string): FrontDeskPendingAsk | null {
      const ask = state.pendingAsk?.[channelKey]
      return isPendingAskUsable(ask, Date.now()) ? ask : null
    },
    setPendingAsk(channelKey: string, ask: FrontDeskPendingAsk): void {
      state.pendingAsk ??= {}
      state.pendingAsk[channelKey] = { ...ask, expiresAt: Date.now() + FRONT_DESK_PENDING_ASK_TTL_MS }
      persist()
    },
    clearPendingAsk(channelKey: string): void {
      if (state.pendingAsk) {
        delete state.pendingAsk[channelKey]
        persist()
      }
    },
    getLastRoute(channelKey: string): FrontDeskLastRoute | null {
      return state.lastRoute?.[channelKey] ?? null
    },
    setLastRoute(channelKey: string, route: FrontDeskLastRoute): void {
      state.lastRoute ??= {}
      state.lastRoute[channelKey] = route
      persist()
    },
  }
}
