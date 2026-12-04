/**
 * Browser window lifecycle fns for a managed session (POO-265 U1b).
 *
 * The session-scoped window-lifecycle `BrowserPaneFns` (focus / release /
 * close / hide / list) used to be closures inside
 * `SessionManager.constructAgentUnlocked`. They are extracted here VERBATIM so
 * the agent-visibility filter (decision B) is unit-testable without a full
 * SessionManager; `SessionManager` spreads the factory result into its
 * `rawBrowserPaneFns` record, so the guard wrapping
 * (`guardManagedCallbackRecord`) applies to them exactly as before.
 *
 * Decision B (plan.md): the assistant must not see, select, focus, close or
 * hide USER-opened area tabs. Every entry point below that consumes the
 * instance list goes through {@link agentVisible}, which drops entries with
 * `role: 'user'`. Entries WITHOUT `role` — legacy instances and bound agent
 * tabs, including those from older desktop clients — pass unchanged.
 */

import type { BrowserPaneFns } from '@polo-ai/shared/agent'
import type { IBrowserPaneManager } from '../handlers/browser-pane-manager-interface'

/**
 * POO-265 U1b (decision B): the agent-facing view of browser windows for the
 * LOCAL path. User-opened area tabs carry `role: 'user'` and must be
 * invisible to every agent lifecycle command (windows / focus / close / hide
 * / release). Entries without `role` (legacy instances, older desktops) pass
 * through unchanged.
 */
export function agentVisible<T extends { role?: 'agent' | 'user' }>(windows: T[]): T[] {
  return windows.filter((w) => w.role !== 'user')
}

export interface BrowserWindowLifecycleFnsDeps {
  readonly bpm: IBrowserPaneManager
  readonly sessionId: string
  readonly workspaceId: string
  /** Scoped session logger (SessionManager's `sessionLog`). */
  readonly log: Pick<Console, 'info' | 'warn'>
}

/**
 * The session-scoped window-lifecycle BrowserPaneFns. Behavior is moved
 * verbatim from SessionManager; the only functional change is the
 * {@link agentVisible} filter on every `listInstancesAsync()` consumption.
 */
export function createBrowserWindowLifecycleFns(
  deps: BrowserWindowLifecycleFnsDeps,
): Pick<BrowserPaneFns, 'focusWindow' | 'releaseControl' | 'closeWindow' | 'hideWindow' | 'listWindows'> {
  const { bpm, workspaceId, log } = deps
  const sid = deps.sessionId

  const resolveLifecycleWindowTarget = async (command: 'release' | 'close' | 'hide', requestedInstanceId?: string) => {
    // POO-265 U1b (decision B): user-opened area tabs are invisible to the
    // agent's lifecycle targeting.
    const windows = agentVisible(await bpm.listInstancesAsync())

    if (windows.length === 0) {
      return { windows, reason: 'No browser windows are available. Use "open" first.' }
    }

    const validateTarget = (target: (typeof windows)[number] | undefined) => {
      if (!target) {
        return { ok: false as const, reason: `Browser window "${requestedInstanceId}" not found. Use "windows" to list available windows.` }
      }

      if (target.boundSessionId && target.boundSessionId !== sid) {
        return { ok: false as const, reason: `Browser window "${target.id}" is locked to session ${target.boundSessionId}.` }
      }

      if (!target.boundSessionId && target.ownerSessionId && target.ownerSessionId !== sid) {
        return { ok: false as const, reason: `Browser window "${target.id}" is currently owned by session ${target.ownerSessionId}.` }
      }

      return { ok: true as const, target }
    }

    if (requestedInstanceId) {
      const validated = validateTarget(windows.find((w) => w.id === requestedInstanceId))
      if (!validated.ok) {
        return { windows, reason: validated.reason }
      }
      return { windows, target: validated.target }
    }

    const fallbackTarget = windows.find((w) => w.boundSessionId === sid)
      ?? windows.find((w) => w.ownerSessionId === sid)

    if (!fallbackTarget) {
      return { windows, reason: `No ${command} target is currently associated with this session. Use "windows", then "${command} <id>".` }
    }

    const validated = validateTarget(fallbackTarget)
    if (!validated.ok) {
      return { windows, reason: validated.reason }
    }

    return { windows, target: validated.target }
  }

  return {
    focusWindow: async (targetInstanceId) => {
      // POO-265 U1b (decision B): user-opened area tabs are invisible to the
      // agent's focus targeting.
      const windows = agentVisible(await bpm.listInstancesAsync())
      if (windows.length === 0) {
        throw new Error('No browser windows available to focus. Use "open" first.')
      }

      const target = targetInstanceId
        ? windows.find(w => w.id === targetInstanceId)
        : windows.find(w => w.boundSessionId === sid || w.ownerSessionId === sid)

      if (!target) {
        if (targetInstanceId) {
          throw new Error(`Browser window "${targetInstanceId}" not found. Use "windows" to list available windows.`)
        }
        throw new Error('No browser window is currently bound to this session. Use "open --foreground" to create or reuse one.')
      }

      const availableToSession = !target.boundSessionId || target.boundSessionId === sid
      if (!availableToSession) {
        throw new Error(`Browser window "${target.id}" is locked to session ${target.boundSessionId}.`)
      }

      if (!target.boundSessionId) {
        bpm.bindSession(target.id, sid, { workspaceId })
      }

      bpm.focus(target.id)
      const focused = await bpm.getInstanceAsync(target.id)
      return {
        instanceId: target.id,
        title: focused?.title ?? target.title,
        url: focused?.currentUrl ?? target.url,
      }
    },
    releaseControl: async (requestedInstanceId) => {
      if (requestedInstanceId === 'all') {
        // POO-265 U1b (decision B): user-opened area tabs are invisible to
        // the agent's release targeting.
        const before = agentVisible(await bpm.listInstancesAsync())
        const beforeActive = before.filter((w) => !!w.agentControlActive).length
        bpm.clearAgentControl(sid)
        const after = agentVisible(await bpm.listInstancesAsync())
        const afterActive = after.filter((w) => !!w.agentControlActive).length
        const released = afterActive < beforeActive

        log.info(`[browser-pane] lifecycle release-all session=${sid} overlays=${beforeActive}->${afterActive}`)

        return {
          action: released ? 'released' : 'noop',
          requestedInstanceId,
          affectedIds: released ? before.filter((w) => !!w.agentControlActive).map((w) => w.id) : [],
          reason: released ? undefined : 'No active overlay was found for this session.',
        }
      }

      const resolution = await resolveLifecycleWindowTarget('release', requestedInstanceId)
      if (!resolution.target) {
        log.info(`[browser-pane] lifecycle release session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
        return {
          action: 'noop',
          requestedInstanceId,
          affectedIds: [],
          reason: resolution.reason,
        }
      }

      const result = bpm.clearAgentControlForInstance(resolution.target.id, sid)
      const action = result.released ? 'released' : 'noop'
      log.info(`[browser-pane] lifecycle release session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=${action} reason=${result.reason ?? 'none'}`)

      return {
        action,
        requestedInstanceId,
        resolvedInstanceId: resolution.target.id,
        affectedIds: result.released ? [resolution.target.id] : [],
        reason: result.reason,
      }
    },
    closeWindow: async (requestedInstanceId) => {
      const resolution = await resolveLifecycleWindowTarget('close', requestedInstanceId)
      if (!resolution.target) {
        log.info(`[browser-pane] lifecycle close session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
        return {
          action: 'noop',
          requestedInstanceId,
          affectedIds: [],
          reason: resolution.reason,
        }
      }

      bpm.destroyInstance(resolution.target.id)
      log.info(`[browser-pane] lifecycle close session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=closed`)

      return {
        action: 'closed',
        requestedInstanceId,
        resolvedInstanceId: resolution.target.id,
        affectedIds: [resolution.target.id],
      }
    },
    hideWindow: async (requestedInstanceId) => {
      const resolution = await resolveLifecycleWindowTarget('hide', requestedInstanceId)
      if (!resolution.target) {
        log.info(`[browser-pane] lifecycle hide session=${sid} requested=${requestedInstanceId ?? 'auto'} result=noop reason=${resolution.reason}`)
        return {
          action: 'noop',
          requestedInstanceId,
          affectedIds: [],
          reason: resolution.reason,
        }
      }

      bpm.hide(resolution.target.id)
      log.info(`[browser-pane] lifecycle hide session=${sid} requested=${requestedInstanceId ?? 'auto'} resolved=${resolution.target.id} result=hidden`)

      return {
        action: 'hidden',
        requestedInstanceId,
        resolvedInstanceId: resolution.target.id,
        affectedIds: [resolution.target.id],
      }
    },
    listWindows: async () => {
      // POO-265 U1b (decision B): the assistant's window list never includes
      // user-opened area tabs.
      return agentVisible(await bpm.listInstancesAsync())
    },
  }
}
