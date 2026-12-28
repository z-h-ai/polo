/**
 * POO-567 (Q7-C/Q8-A): the plan-mode confirmation capsule and the declined
 * remnant classifier.
 *
 * The pill is the non-modal float above the composer: fixed拍板 copy, the
 * DARK primary 「先出计划再执行」 and the outlined 「直接执行」; both clicks
 * ride the onResolve callback with the resolvePlanModeRequest action.
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createElement } from 'react'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'

if (typeof window === 'undefined') GlobalRegistrator.register()
setupI18n()

const { cleanup, fireEvent, render } = await import('@testing-library/react')
const { PlanModeRequestPill, isPlanModeExecuteRemnantMessage } = await import('../PlanModeRequestPill')

const REQUEST = { requestId: 'req-1', reason: 'multi-step change', createdAt: Date.now() }

function tree(onResolve: (action: 'enter' | 'execute') => void) {
  return createElement(I18nextProvider, { i18n }, createElement(PlanModeRequestPill, { request: REQUEST, onResolve }))
}

beforeEach(() => { cleanup() })
afterEach(() => { cleanup() })

describe('PlanModeRequestPill (POO-567 Q7-C)', () => {
  it('renders the拍板 copy and the two buttons', () => {
    render(tree(() => {}))
    expect(document.querySelector('[data-testid="plan-mode-request-pill"]')).not.toBeNull()
    expect(document.querySelector('[data-testid="plan-mode-request-pill-copy"]')!.textContent).toBe(i18n.t('plan.request.pillTitle'))
    expect(document.querySelector('[data-testid="plan-mode-request-pill-enter"]')!.textContent).toBe(i18n.t('plan.request.pillEnter'))
    expect(document.querySelector('[data-testid="plan-mode-request-pill-execute"]')!.textContent).toBe(i18n.t('plan.request.pillExecute'))
  })

  it('enter/execute clicks carry the resolvePlanModeRequest actions', () => {
    const calls: Array<'enter' | 'execute'> = []
    render(tree(action => calls.push(action)))
    fireEvent.click(document.querySelector('[data-testid="plan-mode-request-pill-enter"]')!)
    fireEvent.click(document.querySelector('[data-testid="plan-mode-request-pill-execute"]')!)
    expect(calls).toEqual(['enter', 'execute'])
  })
})

describe('isPlanModeExecuteRemnantMessage (POO-567 Q8-A)', () => {
  it('matches the server execute record by role + id prefix', () => {
    expect(isPlanModeExecuteRemnantMessage({ id: 'plan-mode-execute-171-abc', role: 'info' })).toBe(true)
    expect(isPlanModeExecuteRemnantMessage({ id: 'msg-123', role: 'info' })).toBe(false)
    expect(isPlanModeExecuteRemnantMessage({ id: 'plan-mode-execute-171-abc', role: 'user' })).toBe(false)
  })
})
