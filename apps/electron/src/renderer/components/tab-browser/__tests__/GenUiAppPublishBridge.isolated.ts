/**
 * POO-341 — the app tab's ⋯ menu 「保存到空间」 result toast.
 *
 * The menu dispatches `craft:publish-genui-app` WITHOUT a result listener
 * (the inline cards register theirs before dispatching), so its outcome used
 * to vanish. The bridge claims only UNCLAIMED requestIds and toasts their
 * result — success (existing `genui.app.savedToMyApps` /
 * `genui.app.savedAsNewVersion` copy) AND failure (the same error-code
 * mapping the card uses); claimed (card-initiated) requests keep the card's
 * own inline result state and never toast.
 *
 * Real event constants + the real listener registry from GenUiAppCard; the
 * bridge component itself is not mounted (the ProductSpace/AppShell contexts
 * are out of scope here — the watchdog is a pure module export). Run
 * per-file:
 * `bun test ./apps/electron/src/renderer/components/tab-browser/__tests__/GenUiAppPublishBridge.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const {
  GENUI_APP_PUBLISH_RESULT_EVENT,
  dispatchGenUiAppPublishResult,
  hasGenUiAppPublishResultListener,
  onGenUiAppPublishResult,
} = await import('@polo-ai/ui/chat/GenUiAppCard')
const { watchUnclaimedPublishResult } = await import('../GenUiAppPublishBridge')

type GenUiAppPublishResult = import('@polo-ai/ui/chat/GenUiAppCard').GenUiAppPublishResult

describe('watchUnclaimedPublishResult (⋯ menu 保存到空间 result toast, POO-341)', () => {
  it('an UNCLAIMED requestId (the ⋯ menu dispatch) reports its FAILURE once', () => {
    expect(hasGenUiAppPublishResultListener('menu-save-1')).toBe(false)
    const results: GenUiAppPublishResult[] = []
    watchUnclaimedPublishResult({ requestId: 'menu-save-1' }, (result) => { results.push(result) })

    // The watchdog claimed it — the registry now says so.
    expect(hasGenUiAppPublishResultListener('menu-save-1')).toBe(true)
    dispatchGenUiAppPublishResult({ requestId: 'menu-save-1', ok: false, error: 'boom', errorCode: 'save-failed' })
    expect(results).toEqual([{ requestId: 'menu-save-1', ok: false, error: 'boom', errorCode: 'save-failed' }])

    // One-shot: a second (bogus) answer must not double-report.
    dispatchGenUiAppPublishResult({ requestId: 'menu-save-1', ok: true })
    expect(results).toHaveLength(1)
    expect(hasGenUiAppPublishResultListener('menu-save-1')).toBe(false)
  })

  it('an UNCLAIMED requestId reports SUCCESS too — with the new-version verdict', () => {
    const results: GenUiAppPublishResult[] = []
    watchUnclaimedPublishResult({ requestId: 'menu-save-2' }, (result) => { results.push(result) })
    dispatchGenUiAppPublishResult({ requestId: 'menu-save-2', ok: true, savedAsNewVersion: true })
    expect(results).toEqual([{ requestId: 'menu-save-2', ok: true, savedAsNewVersion: true }])
    expect(hasGenUiAppPublishResultListener('menu-save-2')).toBe(false)
  })

  it('a CLAIMED requestId (a card registered its listener first) is left to the card', () => {
    const cardSeen: GenUiAppPublishResult[] = []
    const unsubscribe = onGenUiAppPublishResult('card-save-1', (result) => { cardSeen.push(result) })
    expect(hasGenUiAppPublishResultListener('card-save-1')).toBe(true)

    const results: GenUiAppPublishResult[] = []
    watchUnclaimedPublishResult({ requestId: 'card-save-1' }, (result) => { results.push(result) })
    dispatchGenUiAppPublishResult({ requestId: 'card-save-1', ok: false, errorCode: 'no-active-space' })

    // The card got the answer; the watchdog never fired.
    expect(cardSeen).toHaveLength(1)
    expect(results).toHaveLength(0)
    unsubscribe()
    expect(hasGenUiAppPublishResultListener('card-save-1')).toBe(false)
  })

  it('the publish result event carries requestId filtering (registry contract parity with pin)', () => {
    // Re-asserts the pre-existing contract the registry bookkeeping rides on:
    // an unrelated requestId never reaches the handler, unsubscribes work.
    const seen: GenUiAppPublishResult[] = []
    const unsubscribe = onGenUiAppPublishResult('filter-save-1', (result) => { seen.push(result) })
    dispatchGenUiAppPublishResult({ requestId: 'other', ok: false })
    dispatchGenUiAppPublishResult({ requestId: 'filter-save-1', ok: true })
    dispatchGenUiAppPublishResult({ requestId: 'filter-save-1', ok: false })
    unsubscribe()
    dispatchGenUiAppPublishResult({ requestId: 'filter-save-1', ok: false })
    expect(seen).toEqual([
      { requestId: 'filter-save-1', ok: true },
      { requestId: 'filter-save-1', ok: false },
    ])
  })
})
