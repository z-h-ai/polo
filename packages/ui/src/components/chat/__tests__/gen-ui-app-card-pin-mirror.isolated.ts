/**
 * POO-339 — the inline card's saved-state mirror must treat the launcher
 * (TabShell `installedApps`, reported by GenUiAppPinBridge) as the single
 * source of truth. Clean-room repro of the field finding: after the user
 * removes the device-local row from Home (「我的应用」→ 移除), the bridge
 * broadcasts the updated pin state naming the app NOT pinned — but the card's
 * own save outcome (`pinState === 'pinned'`) shadowed the report, so the
 * button stayed 「取消保存到本机」 forever: the label lied and the user could
 * not re-save from the card (clicking it only ran the harmless idempotent
 * unpin). The fix makes the bridge report override the local outcome once it
 * has reported at all.
 *
 * Same harness as gen-ui-app-card-canvas-state.isolated.ts: happy-dom +
 * testing-library over the real module; `electronAPI` is a plain object so
 * `hasElectronBridge` flips on without serving a real bridge.
 * Run per-file: `bun test --isolate ./packages/ui/src/components/chat/__tests__/gen-ui-app-card-pin-mirror.isolated.ts`
 */

import { afterEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
if (typeof window === 'undefined') GlobalRegistrator.register()

;(window as { electronAPI?: unknown }).electronAPI = {}

const { i18n, setupI18n } = await import('@polo-ai/shared/i18n')
setupI18n()

const React = await import('react')
const { render, cleanup, act, screen } = await import('@testing-library/react')
const { GenUiAppCard, dispatchGenUiAppPinResult, dispatchGenUiAppPinState } = await import('../GenUiAppCard')
const { I18nextProvider } = await import('react-i18next')

const SESSION = 'sess-pin-mirror'
const APP_ID = 'app-mxlsyxh3-62b91dac'

afterEach(() => {
  cleanup()
})

function mountCard(): void {
  render(React.createElement(
    I18nextProvider as unknown as (props: { i18n: unknown; children?: React.ReactNode }) => React.ReactElement,
    { i18n },
    React.createElement(GenUiAppCard, {
      appId: APP_ID,
      title: '字数统计工具',
      html: '<p>x</p>',
      indexPath: '/bundles/app-mxlsyxh3-62b91dac/index.html',
      sessionId: SESSION,
    }),
  ))
}

/** The pin button of this card (label switches with the saved-state mirror). */
function pinButton(): HTMLButtonElement | null {
  const labels = [String(i18n.t('genui.app.pin')), String(i18n.t('genui.app.unpin'))]
  const buttons = Array.from(document.querySelectorAll('button'))
  return buttons.find((b) => labels.includes((b.textContent || '').replace(/\s+/g, ' ').trim())) ?? null
}

function pinButtonLabel(): string | null {
  return pinButton()?.textContent?.replace(/\s+/g, ' ').trim() ?? null
}

/** Click the card's 保存到本机 and answer the pin request the way the bridge would: ok=true. */
async function completeSaveSuccessfully(): Promise<void> {
  const request: { requestId?: string } = await act(async () => new Promise((resolve) => {
    const listener = (event: Event) => {
      const detail = (event as CustomEvent<{ requestId?: string }>).detail
      window.removeEventListener('craft:pin-genui-app', listener)
      resolve({ requestId: detail?.requestId })
    }
    window.addEventListener('craft:pin-genui-app', listener)
    const button = pinButton()
    expect(button).toBeTruthy()
    button!.click()
  }))
  expect(request.requestId).toBeTruthy()
  await act(async () => {
    dispatchGenUiAppPinResult({ requestId: request.requestId!, ok: true })
  })
}

describe('the saved-state mirror follows the launcher (POO-339)', () => {
  it('after a successful save the button reads 取消保存到本机', async () => {
    mountCard()
    expect(pinButtonLabel()).toBe(String(i18n.t('genui.app.pin')))
    await completeSaveSuccessfully()
    expect(pinButtonLabel()).toBe(String(i18n.t('genui.app.unpin')))
  })

  it('Home removes the row → the bridge reports NOT pinned → the button flips back to 保存到本机 (the field bug)', async () => {
    mountCard()
    await completeSaveSuccessfully()
    expect(pinButtonLabel()).toBe(String(i18n.t('genui.app.unpin')))

    // The launcher changed under the card (Home 移除): the bridge broadcasts
    // the authoritative pin state WITHOUT this app.
    await act(async () => {
      dispatchGenUiAppPinState({ pinnedAppIds: [] })
    })
    expect(pinButtonLabel()).toBe(String(i18n.t('genui.app.pin')))
  })

  it('the bridge confirming the pin keeps 取消保存到本机 (both sources agree)', async () => {
    mountCard()
    await completeSaveSuccessfully()
    // 广播契约是裸 appId（pinnedAppIdsOf 已剥掉 gen-ui-app- 前缀）。
    await act(async () => {
      dispatchGenUiAppPinState({ pinnedAppIds: [APP_ID] })
    })
    expect(pinButtonLabel()).toBe(String(i18n.t('genui.app.unpin')))
  })

  it('clicking the flipped-back button dispatches a PIN again (re-save works)', async () => {
    mountCard()
    await completeSaveSuccessfully()
    await act(async () => {
      dispatchGenUiAppPinState({ pinnedAppIds: [] })
    })
    expect(pinButtonLabel()).toBe(String(i18n.t('genui.app.pin')))

    const requests: Array<{ appId?: string; title?: string }> = []
    const listener = (event: Event) => {
      requests.push((event as CustomEvent<{ appId?: string; title?: string }>).detail)
    }
    window.addEventListener('craft:pin-genui-app', listener)
    try {
      const button = pinButton()!
      await act(async () => {
        button.click()
      })
      expect(requests.some((r) => r.appId === APP_ID)).toBe(true)
    } finally {
      window.removeEventListener('craft:pin-genui-app', listener)
    }
  })
})
