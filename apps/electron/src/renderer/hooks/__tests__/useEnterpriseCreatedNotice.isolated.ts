import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement, type ReactNode } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

// Runs in its OWN bun process (isolated suite).
if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()
await i18n.changeLanguage('zh-Hans')

// ── Seams ────────────────────────────────────────────────────────────────────
const closeTab = mock((_tabId: string) => {})
mock.module('@/context/TabShellContext', () => ({
  useTabShell: () => ({ closeTab }),
}))

interface ToastCall {
  message: string
  id?: string | number
  duration?: number
  action?: { label: string; onClick: () => void }
}
const toastCalls: ToastCall[] = []
const dismissed: Array<string | number | undefined> = []
mock.module('sonner', () => ({
  toast: {
    success: (message: string, options?: ToastCall) => { toastCalls.push({ message, ...options }) },
    dismiss: (id?: string | number) => { dismissed.push(id) },
    error: () => {},
    info: () => {},
  },
}))

// ── Harness ──────────────────────────────────────────────────────────────────
let showEnterpriseCreatedToast!: (enterprise: { id: string; name: string }, switchToSpace: (id: string) => void) => void
function Harness(): ReactNode {
  const { showEnterpriseCreatedToast: show } = useEnterpriseCreatedNoticeHook()
  showEnterpriseCreatedToast = show
  return createElement('div', { 'data-testid': 'probe' })
}

const { render, cleanup } = await import('@testing-library/react')
const { useEnterpriseCreatedNotice } =
  await import('../useEnterpriseCreatedNotice') as typeof import('../useEnterpriseCreatedNotice')
let useEnterpriseCreatedNoticeHook!: () => ReturnType<typeof useEnterpriseCreatedNotice>
useEnterpriseCreatedNoticeHook = useEnterpriseCreatedNotice

function renderHarness() {
  return render(createElement(I18nextProvider, { i18n }, createElement(Harness)))
}

const switchToSpace = mock((_enterpriseId: string) => {})

beforeEach(() => {
  toastCalls.length = 0
  dismissed.length = 0
  switchToSpace.mockClear()
  closeTab.mockClear()
})

afterEach(cleanup)

describe('useEnterpriseCreatedNotice (POO-326 U7 rule 07)', () => {
  it('shows the creation toast with the fixed per-enterprise id and 8s duration', () => {
    renderHarness()
    showEnterpriseCreatedToast({ id: 'org-new', name: '丁企业' }, switchToSpace)
    expect(toastCalls).toHaveLength(1)
    expect(toastCalls[0]!.message).toContain('丁企业')
    expect(toastCalls[0]!.id).toBe('enterprise-created-org-new')
    expect(toastCalls[0]!.duration).toBe(8000)
    expect(toastCalls[0]!.action).toBeDefined()
  })

  it('the same enterprise always maps to the same toast id (no duplicate stacking)', () => {
    renderHarness()
    showEnterpriseCreatedToast({ id: 'org-new', name: '丁企业' }, switchToSpace)
    showEnterpriseCreatedToast({ id: 'org-new', name: '丁企业' }, switchToSpace)
    showEnterpriseCreatedToast({ id: 'org-other', name: '丙企业' }, switchToSpace)
    expect(toastCalls[0]!.id).toBe(toastCalls[1]!.id)
    expect(toastCalls[2]!.id).toBe('enterprise-created-org-other')
  })

  it('「切换过去」dismisses, closes the create-enterprise tab, THEN switches', () => {
    renderHarness()
    showEnterpriseCreatedToast({ id: 'org-new', name: '丁企业' }, switchToSpace)
    const action = toastCalls[0]!.action!
    expect(action.label).toBe('切换过去')
    action.onClick()
    expect(dismissed).toEqual(['enterprise-created-org-new'])
    expect(closeTab).toHaveBeenCalledTimes(1)
    expect(closeTab).toHaveBeenCalledWith('admin-console-create-enterprise')
    expect(switchToSpace).toHaveBeenCalledTimes(1)
    expect(switchToSpace).toHaveBeenCalledWith('org-new')
    // Contract order: the tab is gone before the switch starts.
    expect(closeTab.mock.invocationCallOrder[0]).toBeLessThan(switchToSpace.mock.invocationCallOrder[0])
  })

  it('ignoring the toast neither closes the tab nor switches', () => {
    renderHarness()
    showEnterpriseCreatedToast({ id: 'org-new', name: '丁企业' }, switchToSpace)
    expect(closeTab).not.toHaveBeenCalled()
    expect(switchToSpace).not.toHaveBeenCalled()
    expect(dismissed).toEqual([])
  })
})
