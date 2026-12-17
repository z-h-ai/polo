/** POO-402 R5 (M3) — the callable-skills atom's picker-open refresh
 * throttle: a SUCCESS within the last 30s (no error since) skips the
 * refetch (each fetch costs 1 list RPC + 3 grant requests per space skill,
 * and every `/` slash command opens the panel); a FAILED load never
 * throttles (retry/focus refresh immediately); the project-skills view's
 * save event bypasses via { force: true }. Mount still fetches (fresh
 * scopes have loadedAt=0). Real hook, real module-level refresh registry,
 * real Date.now (mocked to a controllable clock). */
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
const { refreshProjectCallableSkills, useProjectCallableSkills } = await import('../projectCallableSkills')
const { publishProjectSkillSaved } = await import('@/components/project-skills/project-skills-utils')

type Scope = Parameters<typeof useProjectCallableSkills>[0] extends (infer S | null) ? S : never

// Controllable clock — the throttle compares Date.now() against loadedAt.
const realDateNow = Date.now
let now = 1_000_000
Date.now = () => now

let calls: string[] = []
let listResult: { skills: Array<{ slug: string }> } | null = { skills: [{ slug: 's1' }] }
let listError: Error | null = null

function mockElectronAPI() {
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    pskillListCallable: (input: { projectId: string }) => {
      calls.push(input.projectId)
      if (listError) return Promise.reject(listError)
      return Promise.resolve(listResult)
    },
  }
}

function Probe({ scope }: { scope: Scope }) {
  const { skills, loadFailed } = useProjectCallableSkills(scope)
  return createElement('div', { 'data-testid': 'callable-probe', 'data-failed': String(loadFailed) }, `skills=${skills.length}`)
}

function mount(scope: Scope) {
  return render(createElement(Probe, { scope }))
}

afterEach(() => {
  cleanup()
  Date.now = realDateNow
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  calls = []
  listResult = { skills: [{ slug: 's1' }] }
  listError = null
})

describe('projectCallableSkills — picker-open 刷新 30s 成功节流（M3）', () => {
  it('mount fetches; a refresh within 30s of the success is SKIPPED; past 30s it fetches again', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-m3', productSpaceId: 'sp-m3', projectId: 'proj-fresh' }
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-fresh']))

      // 5s after the success: the picker-open refresh is throttled away.
      now += 5_000
      act(() => { refreshProjectCallableSkills() })
      expect(calls).toEqual(['proj-fresh'])

      // 31s after the success: the throttle window has passed.
      now += 26_000
      act(() => { refreshProjectCallableSkills() })
      await waitFor(() => expect(calls).toEqual(['proj-fresh', 'proj-fresh']))
    } finally {
      view.unmount()
    }
  })

  it('a FAILED load never throttles — the next refresh fires immediately, and success re-arms the throttle', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-m3', productSpaceId: 'sp-m3', projectId: 'proj-fail' }
    listError = new Error('rpc down')
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-fail']))
      await waitFor(() => expect(screen.getByTestId('callable-probe').getAttribute('data-failed')).toBe('true'))

      // 1s after the FAILURE: the refresh goes through (lastError gates it).
      now += 1_000
      listError = null
      act(() => { refreshProjectCallableSkills() })
      await waitFor(() => expect(calls).toEqual(['proj-fail', 'proj-fail']))
      await waitFor(() => expect(screen.getByTestId('callable-probe').textContent).toBe('skills=1'))

      // Recovered success re-arms the throttle.
      now += 2_000
      act(() => { refreshProjectCallableSkills() })
      await new Promise((r) => setTimeout(r, 20))
      expect(calls).toEqual(['proj-fail', 'proj-fail'])
    } finally {
      view.unmount()
    }
  })

  it('the skills view save event bypasses the throttle ({ force: true })', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-m3', productSpaceId: 'sp-m3', projectId: 'proj-save' }
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-save']))

      now += 5_000
      act(() => { publishProjectSkillSaved('proj-save', { id: 'sk-1' } as never) })
      await waitFor(() => expect(calls).toEqual(['proj-save', 'proj-save']))
    } finally {
      view.unmount()
    }
  })

  it('a save event for ANOTHER project still respects the scope guard (no fetch here)', async () => {
    mockElectronAPI()
    const scope: Scope = { workspaceId: 'ws-m3', productSpaceId: 'sp-m3', projectId: 'proj-mine' }
    const view = mount(scope)
    try {
      await waitFor(() => expect(calls).toEqual(['proj-mine']))
      now += 5_000
      act(() => { publishProjectSkillSaved('proj-other', { id: 'sk-1' } as never) })
      await new Promise((r) => setTimeout(r, 20))
      expect(calls).toEqual(['proj-mine'])
    } finally {
      view.unmount()
    }
  })
})
