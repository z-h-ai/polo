import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { Provider, createStore } from 'jotai'
import { createElement, useRef, type RefObject } from 'react'

/**
 * POO-249 / P8 accessibility focus-return contract for useProjectMembersPanelHost:
 *
 * - Calling closePanel() while the panel is already closed (e.g. ChatPage's
 *   sessionId reset effect on mount / session switch) must be a no-op: it must
 *   NOT steal keyboard focus onto triggerRef.current and must NOT invoke
 *   onOnboardingClosed.
 * - Opening the panel (openPanel / openInvitePanel) and then calling
 *   closePanel() MUST still close the panel and return focus to
 *   triggerRef.current (P8 accessibility contract), while a redundant second
 *   closePanel() stays a no-op.
 * - Same-tick open + close keeps openRef in sync.
 * - Onboarding auto-open close invokes onOnboardingClosed instead of focusing
 *   triggerRef.current, and a subsequent closePanel() while closed does not
 *   re-invoke either.
 */

GlobalRegistrator.register()

const { act, cleanup, render } = await import('@testing-library/react')
const { useProjectMembersPanelHost } = await import('../useProjectMembersPanelHost')
const { projectEntryAtom, projectOnboardingIntentAtom } = await import('@/atoms/project-entry')

afterEach(() => {
  cleanup()
})

type HostHandle = ReturnType<typeof useProjectMembersPanelHost>
type HostRecorder = { current: HostHandle | null }

interface ProbeProps {
  recorder: HostRecorder
  triggerRef: RefObject<HTMLButtonElement | null>
  enabled?: boolean
  onboardingScope?: { accountId: string; productSpaceId: string } | null
  canInvite?: boolean
  onOnboardingClosed?: () => void
}

function Probe({
  recorder,
  triggerRef,
  enabled = true,
  onboardingScope = null,
  canInvite = false,
  onOnboardingClosed,
}: ProbeProps) {
  const laneRef = useRef<HTMLDivElement | null>(null)
  recorder.current = useProjectMembersPanelHost({
    enabled,
    laneRef,
    toolPaneOccupied: false,
    triggerRef,
    onboardingScope,
    canInvite,
    onOnboardingClosed,
  })
  return createElement(
    'div',
    { ref: laneRef },
    createElement('button', { ref: triggerRef, type: 'button', 'data-testid': 'pc-members-button' }, 'Members'),
  )
}

function flushTimers(): Promise<void> {
  return act(async () => {
    await new Promise(resolve => setTimeout(resolve, 10))
  })
}

function mountHost(options: {
  store?: ReturnType<typeof createStore>
  enabled?: boolean
  onboardingScope?: { accountId: string; productSpaceId: string } | null
  canInvite?: boolean
  onOnboardingClosed?: () => void
} = {}) {
  const store = options.store ?? createStore()
  const recorder: HostRecorder = { current: null }
  const triggerRef: RefObject<HTMLButtonElement | null> = { current: null }
  const view = render(
    createElement(
      Provider,
      { store },
      createElement(Probe, {
        recorder,
        triggerRef,
        enabled: options.enabled,
        onboardingScope: options.onboardingScope,
        canInvite: options.canInvite,
        onOnboardingClosed: options.onOnboardingClosed,
      }),
    ),
  )
  const button = triggerRef.current
  if (!button) throw new Error('trigger button did not mount')
  const focusSpy = mock(() => {})
  button.focus = focusSpy
  return { view, store, recorder, triggerRef, focusSpy }
}

describe('useProjectMembersPanelHost focus-return contract (POO-249 / P8)', () => {
  it('does NOT focus triggerRef or run onOnboardingClosed when closePanel() is called while already closed', async () => {
    const onOnboardingClosed = mock(() => {})
    const { recorder, focusSpy } = mountHost({ onOnboardingClosed })

    expect(recorder.current?.open).toBe(false)

    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(recorder.current?.open).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(0)
    expect(onOnboardingClosed).toHaveBeenCalledTimes(0)
  })

  it('returns focus to triggerRef when closing an opened panel (P8), and ignores a subsequent close while closed', async () => {
    const { recorder, focusSpy } = mountHost()

    act(() => {
      recorder.current?.openPanel()
    })
    expect(recorder.current?.open).toBe(true)

    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(recorder.current?.open).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    // A second closePanel() while already closed must not steal focus again.
    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps openRef in sync when openPanel() and closePanel() happen within the same tick', async () => {
    const { recorder, focusSpy } = mountHost()

    act(() => {
      recorder.current?.openPanel()
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(recorder.current?.open).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)

    // Subsequent close while already closed stays a no-op.
    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('keeps openRef in sync for openInvitePanel() + closePanel() and resets directoryLanding', async () => {
    const { recorder, focusSpy } = mountHost()

    act(() => {
      recorder.current?.openInvitePanel()
    })
    expect(recorder.current?.open).toBe(true)
    expect(recorder.current?.directoryLanding).toBe(true)

    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(recorder.current?.open).toBe(false)
    expect(recorder.current?.directoryLanding).toBe(false)
    expect(focusSpy).toHaveBeenCalledTimes(1)
  })

  it('invokes onOnboardingClosed once when closing an onboarding auto-opened panel, without focusing triggerRef', async () => {
    const store = createStore()
    const scope = { accountId: 'acc-1', productSpaceId: 'space-1' }
    store.set(projectEntryAtom, {
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      generation: 1,
      phase: 'ready',
      origin: 'create',
    })
    store.set(projectOnboardingIntentAtom, {
      accountId: scope.accountId,
      productSpaceId: scope.productSpaceId,
      generation: 1,
    })

    const onOnboardingClosed = mock(() => {})
    const { recorder, focusSpy } = mountHost({
      store,
      onboardingScope: scope,
      canInvite: true,
      onOnboardingClosed,
    })

    expect(recorder.current?.open).toBe(true)
    expect(recorder.current?.onboardingAutoOpen).toBe(true)

    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(recorder.current?.open).toBe(false)
    expect(recorder.current?.onboardingAutoOpen).toBe(false)
    expect(onOnboardingClosed).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledTimes(0)

    // Calling closePanel() again while closed must NOT focus triggerRef or re-run onOnboardingClosed.
    act(() => {
      recorder.current?.closePanel()
    })
    await flushTimers()

    expect(onOnboardingClosed).toHaveBeenCalledTimes(1)
    expect(focusSpy).toHaveBeenCalledTimes(0)
  })
})
