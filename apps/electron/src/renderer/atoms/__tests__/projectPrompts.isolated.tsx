/** POO-415 — the project-prompts atom's mount/scope/focus refresh throttle:
 * a SUCCESS within the last 30s (no error since) skips the refetch triggered
 * by a mount, a scope re-entry or a window focus; a FAILED load never
 * throttles (retry/focus refresh immediately, success re-arms); and
 * `refreshProjectPrompts()` — the path every picker open and directory
 * mutation rides — is a FORCED refresh that bypasses the throttle. Fresh
 * scopes (loadedAt=0) always fetch on mount. Real hook, real module-level
 * refresh registry, real Date.now (mocked to a controllable clock). */
import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({
    settings: {
      navigator: {
        userAgent:
          'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
      },
    },
  })
}

const { act, cleanup, render, screen, waitFor } = await import('@testing-library/react')
const { refreshProjectPrompts, useProjectPrompts } = await import('../projectPrompts')

type Scope = Parameters<typeof useProjectPrompts>[0] extends (infer S | null) ? S : never

// Controllable clock — the throttle compares Date.now() against loadedAt.
const realDateNow = Date.now
let now = 1_000_000
Date.now = () => now

let calls: string[] = []
let listError: Error | null = null

function mockElectronAPI() {
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    ppromptList: (input: { projectId: string }) => {
      calls.push(input.projectId)
      if (listError) return Promise.reject(listError)
      return Promise.resolve({
        prompts: [{ id: `${input.projectId}-p1`, name: 'Prompt 1' }],
        canReview: true,
        revision: 'rev-1',
      })
    },
  }
}

function Probe({ scope }: { scope: Scope }) {
  const { prompts, loadFailed } = useProjectPrompts(scope)
  return createElement('div', { 'data-testid': 'prompts-probe', 'data-failed': String(loadFailed) }, `prompts=${prompts.length}`)
}

function mount(scope: Scope) {
  return render(createElement(Probe, { scope }))
}

function dispatchFocus() {
  act(() => { window.dispatchEvent(new Event('focus')) })
}

async function settle() {
  await new Promise((r) => setTimeout(r, 20))
}

afterEach(() => {
  cleanup()
  Date.now = realDateNow
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  calls = []
  listError = null
})

describe('projectPrompts — 挂载/聚焦刷新 30s 成功节流（POO-415）', () => {
  it('mount fetches; a remount and a focus refresh within 30s of the success are throttled; past 30s focus fetches again', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-pp', productSpaceId: 'sp-pp', projectId: 'proj-fresh' }
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-fresh']))

      // 5s after the success: a scope re-entry (remount) is throttled away…
      now += 5_000
      view.unmount()
      const remount = mount(scope)
      await settle()
      expect(calls).toEqual(['proj-fresh'])

      // …and so is the window-focus refresh.
      dispatchFocus()
      await settle()
      expect(calls).toEqual(['proj-fresh'])

      // 31s after the success: the throttle window has passed.
      now += 26_000
      dispatchFocus()
      await waitFor(() => expect(calls).toEqual(['proj-fresh', 'proj-fresh']))
      remount.unmount()
    } finally {
      view.unmount()
    }
  })

  it('refreshProjectPrompts() is a FORCED refresh — it fetches even within the 30s window', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-pp', productSpaceId: 'sp-pp', projectId: 'proj-picker' }
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-picker']))

      now += 5_000
      await act(async () => { await refreshProjectPrompts() })
      await waitFor(() => expect(calls).toEqual(['proj-picker', 'proj-picker']))
      await waitFor(() => expect(screen.getByTestId('prompts-probe').textContent).toBe('prompts=1'))
    } finally {
      view.unmount()
    }
  })

  it('a FAILED load never throttles — the next focus refresh fires immediately, and success re-arms the throttle', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-pp', productSpaceId: 'sp-pp', projectId: 'proj-fail' }
    listError = new Error('rpc down')
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-fail']))
      await waitFor(() => expect(screen.getByTestId('prompts-probe').getAttribute('data-failed')).toBe('true'))

      // 1s after the FAILURE: the focus refresh goes through.
      now += 1_000
      listError = null
      dispatchFocus()
      await waitFor(() => expect(calls).toEqual(['proj-fail', 'proj-fail']))
      await waitFor(() => expect(screen.getByTestId('prompts-probe').textContent).toBe('prompts=1'))

      // The recovered success re-arms the throttle.
      now += 2_000
      dispatchFocus()
      await settle()
      expect(calls).toEqual(['proj-fail', 'proj-fail'])
    } finally {
      view.unmount()
    }
  })
})
