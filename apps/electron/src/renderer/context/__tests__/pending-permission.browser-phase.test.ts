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
const { AppShellProvider, selectPendingPermission, usePendingPermission, upsertPendingPermission, retainPermissionsAfterComplete } = await import('../AppShellContext')
import type { AppShellContextType } from '../AppShellContext'
import type { PermissionRequest } from '../../../shared/types'

type Phase = NonNullable<PermissionRequest['browserAction']>['phase']
type Card = NonNullable<NonNullable<PermissionRequest['browserAction']>['card']>

const browserCard = (requestId: string, phase: Phase): PermissionRequest => ({
  requestId,
  sessionId: 's',
  toolName: 'browser_tool',
  type: 'browser_action',
  description: 'confirm browser action',
  browserAction: { phase, fields: [], actionDigest: 'digest-' + requestId },
})

// POO-378: a request carrying the structured card (new server); `card` absent
// = old server. Card payload shape is irrelevant to the queue logic — the
// phases and the mere presence of the card are what the pure functions read.
const businessCard: Card = {
  variant: 'business',
  main: { key: 'pay', amount: '120.00', currency: 'CNY' },
  facts: [{ key: 'domain', value: 'shop.example.com' }],
  command: 'pay --order PO-1 --amount 120.00 --currency CNY',
  scope: 'once',
}

const cardedBrowserCard = (requestId: string, phase: Phase): PermissionRequest => ({
  requestId,
  sessionId: 's',
  toolName: 'browser_tool',
  type: 'browser_action',
  description: 'confirm browser action',
  browserAction: { phase, fields: [], actionDigest: 'digest-' + requestId, card: businessCard },
})

// POO-400 rule 8: the external-page card variant. Queue logic reads phases and
// the mere presence of a card — the external variant must behave identically
// (a settled re-emit leaves the queue to the info reminder, never the input area).
const externalCard: Card = {
  variant: 'external',
  main: { key: 'evaluate' },
  facts: [
    { key: 'site', value: 'bailian.console.aliyun.com' },
    { key: 'title', value: '模型服务与算力管理控制台' },
  ],
  command: 'evaluate location.href + ";" + document.title',
  scope: 'once',
}

const externalBrowserCard = (requestId: string, phase: Phase): PermissionRequest => ({
  requestId,
  sessionId: 's',
  toolName: 'browser_tool',
  type: 'browser_action',
  description: 'confirm browser action',
  browserAction: { phase, fields: [], actionDigest: 'digest-' + requestId, card: externalCard },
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

// POO-378 rules 16/17: a settled browser request that carries the structured
// `card` never occupies the input area — its post-hoc reminder travels as a
// transient `info` system message. Both queue mutations the App event handler
// performs are pure functions here.
describe('POO-378 card-bearing browser requests leave the queue to the info reminder', () => {
  test('a non-awaiting browser request carrying a card is removed from the queue and never enqueued', () => {
    // The settled re-emit of a card the user never answered: any stale queue
    // entry under the same requestId is dropped, and nothing is appended...
    const live = browserCard('live-2', 'awaiting_authorization')
    const settledCarded = cardedBrowserCard('settled-1', 'dispatched_outcome_unknown')
    expect(upsertPendingPermission([settledCarded, live], settledCarded)).toEqual([live])
    expect(upsertPendingPermission([live], cardedBrowserCard('settled-1', 'invalidated_before_dispatch'))).toEqual([live])

    // ...while a LIVE card-bearing request still enqueues normally, replacing
    // any previous entry with the same requestId.
    expect(upsertPendingPermission([browserCard('live-1', 'invalidated_before_dispatch')], cardedBrowserCard('live-1', 'awaiting_authorization')))
      .toEqual([cardedBrowserCard('live-1', 'awaiting_authorization')])
    // Non-browser requests keep the plain upsert (replace-by-requestId).
    expect(upsertPendingPermission([toolCard('tool-1')], toolCard('tool-1'))).toEqual([toolCard('tool-1')])
  })

  test('a non-awaiting browser request without a card (old server) keeps the POO-286 behaviour', () => {
    // Old servers never send the `info` reminder — the settled card itself is
    // the only reminder, so it must still be enqueued (POO-286).
    const oldServerSettled = browserCard('settled-1', 'invalidated_before_dispatch')
    expect(upsertPendingPermission([], oldServerSettled)).toEqual([oldServerSettled])
    const queue = [cardedBrowserCard('carded-1', 'awaiting_authorization')]
    expect(upsertPendingPermission(queue, oldServerSettled)).toEqual([cardedBrowserCard('carded-1', 'awaiting_authorization'), oldServerSettled])
  })

  test('a settled EXTERNAL card leaves the queue to the info reminder like any carded browser request', () => {
    // POO-400: an external settled re-emit (timeout/abort/page-changed) is
    // retired from the queue — its reminder travels as the info message; a
    // live external card still enqueues normally.
    const live = externalBrowserCard('external-live-2', 'awaiting_authorization')
    expect(upsertPendingPermission([externalBrowserCard('external-settled-1', 'dispatched_outcome_unknown'), live], externalBrowserCard('external-settled-1', 'invalidated_before_dispatch')))
      .toEqual([live])
    expect(upsertPendingPermission([live], externalBrowserCard('external-settled-1', 'invalidated_before_dispatch')))
      .toEqual([live])
    // ...and completion drops every external card, keeping card-less requests.
    const externalAwaiting = externalBrowserCard('external-awaiting', 'awaiting_authorization')
    const externalSettled = externalBrowserCard('external-settled', 'dispatched_outcome_unknown')
    const plainSettled = browserCard('plain-settled', 'invalidated_before_dispatch')
    expect(retainPermissionsAfterComplete([externalAwaiting, externalSettled, plainSettled]))
      .toEqual([plainSettled])
  })

  test('complete drops every browser card that carries a card and keeps other requests', () => {
    // Card-bearing browser requests: dropped in EVERY phase — a settled
    // re-emit never enqueues (first test), so an awaiting leftover here is a
    // card whose turn ended before the user answered; its reminder arrives
    // via `info` as well.
    const cardedAwaiting = cardedBrowserCard('carded-awaiting', 'awaiting_authorization')
    const cardedSettled = cardedBrowserCard('carded-settled', 'dispatched_outcome_unknown')
    // Card-less browser requests keep the POO-286 retention: a settled card
    // stays queued (it IS the reminder), a live awaiting card is cleared.
    const plainSettled = browserCard('plain-settled', 'invalidated_before_dispatch')
    const plainAwaiting = browserCard('plain-awaiting', 'awaiting_authorization')
    expect(retainPermissionsAfterComplete([cardedAwaiting, cardedSettled, plainSettled, plainAwaiting]))
      .toEqual([plainSettled])
  })
})
