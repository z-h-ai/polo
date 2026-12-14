import { describe, expect, test, beforeAll, afterEach, setDefaultTimeout } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

// POO-286 task G: a settled browser confirmation card (invalidated or
// outcome-unknown) that nobody closed stays in the session queue, and a
// strict queue-head read hides the next live confirmation behind it.
// The selection must prefer the first entry still awaiting an answer.
setDefaultTimeout(30_000)

if (typeof window === 'undefined') GlobalRegistrator.register()
;(window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
  getRuntimeEnvironment: () => 'desktop',
}

import { createElement } from 'react'

const { render, cleanup } = await import('@testing-library/react')
const { AppShellProvider, selectPendingPermission, usePendingPermission } = await import('../AppShellContext')
import type { AppShellContextType } from '../AppShellContext'
import type { PermissionRequest } from '../../../shared/types'

type Phase = NonNullable<PermissionRequest['browserAction']>['phase']

const browserCard = (requestId: string, phase: Phase): PermissionRequest => ({
  requestId,
  sessionId: 's',
  toolName: 'browser_tool',
  type: 'browser_action',
  description: 'confirm browser action',
  browserAction: { phase, fields: [], actionDigest: 'digest-' + requestId },
})

const toolCard = (requestId: string): PermissionRequest => ({
  requestId,
  sessionId: 's',
  toolName: 'bash',
  type: 'bash',
  description: 'run a command',
})

// POO-365: folder access cards ride the same queue as plain permission cards.
const folderCard = (requestId: string): PermissionRequest => ({
  requestId,
  sessionId: 's',
  toolName: 'bash',
  type: 'local_folder_access',
  description: 'confirm folder access',
  folderKeys: ['~/Downloads'],
  folderPaths: ['~/Downloads'],
})

describe('selectPendingPermission — a settled browser card must not hide the next live one', () => {
  test('an invalidated card in front does not hide a live request behind it', () => {
    const live = browserCard('live-2', 'awaiting_authorization')
    const queue = [browserCard('settled-1', 'invalidated_before_dispatch'), live]
    // The new live request is what the session displays...
    expect(selectPendingPermission(queue)).toBe(live)
    // ...and the selection-only approach keeps the settled card in the queue
    // (shown again once nothing is awaiting), it no longer occupies the
    // display slot.
    expect(queue).toHaveLength(2)
  })

  test('two live requests keep first-come-first-shown and nothing is dropped', () => {
    const first = browserCard('live-1', 'awaiting_authorization')
    const second = browserCard('live-2', 'awaiting_authorization')
    const queue = [first, second]
    expect(selectPendingPermission(queue)).toBe(first)
    expect(queue).toEqual([first, second])
  })

  test('an outcome-unknown card is never dropped; a live request behind it is shown', () => {
    const outcomeUnknown = browserCard('outcome-1', 'dispatched_outcome_unknown')
    const live = browserCard('live-2', 'awaiting_authorization')
    const queue = [outcomeUnknown, live]
    expect(selectPendingPermission(queue)).toBe(live)
    expect(queue).toContain(outcomeUnknown)
  })

  test('plain non-browser permission requests are unaffected: the head still wins', () => {
    const tool = toolCard('tool-1')
    const queue = [tool, browserCard('live-2', 'awaiting_authorization')]
    expect(selectPendingPermission(queue)).toBe(tool)
  })

  test('a POO-365 folder access card is a plain card: it neither hides nor is hidden by a live browser card', () => {
    const folder = folderCard('folder-1')
    expect(selectPendingPermission([folder, browserCard('live-2', 'awaiting_authorization')])).toBe(folder)
    expect(selectPendingPermission([browserCard('settled-1', 'invalidated_before_dispatch'), folder])).toBe(folder)
  })

  test('with nothing awaiting, the queue head (informational settled card) is shown', () => {
    const settled = browserCard('settled-1', 'invalidated_before_dispatch')
    const outcomeUnknown = browserCard('outcome-1', 'dispatched_outcome_unknown')
    expect(selectPendingPermission([settled])).toBe(settled)
    expect(selectPendingPermission([outcomeUnknown])).toBe(outcomeUnknown)
    expect(selectPendingPermission([])).toBeUndefined()
    expect(selectPendingPermission(undefined)).toBeUndefined()
  })
})

describe('usePendingPermission hook', () => {
  afterEach(() => cleanup())

  test('surfaces the live confirmation although a settled card sits at the queue head', () => {
    const settled = browserCard('settled-1', 'invalidated_before_dispatch')
    const live = browserCard('live-2', 'awaiting_authorization')
    const value = {
      pendingPermissions: new Map([['s', [settled, live]]]),
    } as unknown as AppShellContextType
    let shown: PermissionRequest | undefined
    function Probe() {
      shown = usePendingPermission('s')
      return null
    }
    render(createElement(AppShellProvider, { value, children: createElement(Probe) }))
    expect(shown).toBe(live)
  })

  test('returns undefined for a session without queued requests', () => {
    const value = {
      pendingPermissions: new Map(),
    } as unknown as AppShellContextType
    let shown: PermissionRequest | undefined
    function Probe() {
      shown = usePendingPermission('s')
      return null
    }
    render(createElement(AppShellProvider, { value, children: createElement(Probe) }))
    expect(shown).toBeUndefined()
  })
})
