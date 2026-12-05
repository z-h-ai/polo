/**
 * POO-265 U4b r1 M1 — `useBrowserAreaSync()`'s return-object identity.
 *
 * AppShell leans on the identity of the returned controls in two places:
 *   (a) `React.useEffect(() => { void browserArea.setActiveSession(...) },
 *       [browserArea, session.selected])` — an unstable identity re-fires the
 *       `browser-area:set-active-session` IPC on every render of the shell;
 *   (b) the `appShellContextValue` useMemo lists `browserArea` as a
 *       dependency — an unstable identity rebuilds the context value each
 *       render, re-rendering every `useAppShellContext()` consumer.
 *
 * This file locks the contract: SAME inputs → SAME object reference across
 * renders, and re-renders of the same session do not repeat the
 * set-active-session IPC. (Before the r1 fix, 7 renders produced 7 distinct
 * objects and 10 re-renders fired 11 IPCs.) Adapted from the reviewer's
 * `hook-identity.test.ts` reproduction. Run per-file:
 * `bun test ./apps/electron/src/renderer/hooks/__tests__/use-browser-area-sync.identity.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const calls: string[] = []
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    isChannelAvailable: () => false,
    browserArea: {
      list: async () => [],
      setActiveSession: async (input: unknown) => { calls.push(`setActiveSession:${JSON.stringify(input)}`) },
      setControlSupported: async () => {},
      setAreaFocus: async () => {},
      openUrl: async () => null, openNewTab: async () => null, activateTab: async () => null, closeTab: async () => null,
      restoreClosedTab: async () => null, moveTab: async () => null, setCollapsed: async () => null,
      onStateChanged: () => () => {}, onRemoved: () => () => {}, onFlashTab: () => () => {}, onControlChanged: () => () => {},
    },
  },
})

const React = await import('react')
const { render, act } = await import('@testing-library/react')
const { Provider } = await import('jotai')
const { useBrowserAreaSync } = await import('../use-browser-area-sync')

describe('useBrowserAreaSync return identity (AppShell assumptions, U4b r1 M1)', () => {
  it('the controls object keeps ONE reference across renders with the same inputs', () => {
    const seen = new Set<unknown>()
    function Host() {
      const controls = useBrowserAreaSync({ currentSessionId: 's1', activeWorkspaceId: 'ws', remoteWorkspaceId: null })
      seen.add(controls)
      return null
    }
    const view = render(React.createElement(Provider, null, React.createElement(Host)))
    for (let i = 0; i < 6; i++) view.rerender(React.createElement(Provider, null, React.createElement(Host)))
    // The r1 bug documented 7 distinct objects over 7 renders; the contract is 1.
    expect(seen.size).toBe(1)
  })

  it('re-renders of the SAME session do not repeat the set-active-session IPC', async () => {
    calls.length = 0
    function Shell({ tick }: { tick: number }) {
      const browserArea = useBrowserAreaSync({ currentSessionId: 's1', activeWorkspaceId: 'ws', remoteWorkspaceId: null })
      // Verbatim shape of AppShell.tsx's registration effect.
      React.useEffect(() => {
        void browserArea.setActiveSession('s1')
      }, [browserArea])
      return React.createElement('span', null, String(tick))
    }
    const view = render(React.createElement(Provider, null, React.createElement(Shell, { tick: 0 })))
    await act(async () => {})
    const afterMount = calls.length
    for (let tick = 1; tick <= 10; tick++) {
      await act(async () => { view.rerender(React.createElement(Provider, null, React.createElement(Shell, { tick }))) })
    }
    // Mount registers once; the 10 same-session re-renders add nothing
    // (the r1 bug documented afterMount=1 then 11 total).
    expect(afterMount).toBe(1)
    expect(calls.length).toBe(1)
  })

  it('a useMemo keyed on the controls object computes once across re-renders (the AppShellContext value pattern)', () => {
    let computed = 0
    let renders = 0
    function Shell({ tick }: { tick: number }) {
      renders += 1
      const browserArea = useBrowserAreaSync({ currentSessionId: 's1', activeWorkspaceId: 'ws', remoteWorkspaceId: null })
      const contextValue = React.useMemo(() => { computed += 1; return { rightSidebarButton: browserArea.setCollapsed } }, [browserArea])
      return React.createElement('span', { 'data-c': String(contextValue.rightSidebarButton.length) }, String(tick))
    }
    const view = render(React.createElement(Provider, null, React.createElement(Shell, { tick: 0 })))
    for (let tick = 1; tick <= 10; tick++) view.rerender(React.createElement(Provider, null, React.createElement(Shell, { tick })))
    // The context value memo must hit (the r1 bug documented computed === renders).
    expect(computed).toBe(1)
    expect(renders).toBe(11)
  })
})
