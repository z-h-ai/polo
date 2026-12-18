/**
 * POO-420 review item 3 — rapid language switching must not let a stale
 * request win. i18next 26 resolves a superseded `changeLanguage` without
 * switching but still invokes its callback, and a slow pack load settles
 * whenever the chunk finally arrives — so without a per-instance monotonic
 * request sequence, a stale result would switch the UI back, re-persist an
 * old preference, re-send the IPC, or toast over a newer choice. Both
 * reviewer reproductions are pinned here on a REAL i18next instance (fresh
 * `createInstance()` through the lazy setup, real registry chunks):
 *
 * (a) A hangs → user picks B 60 ms later → B succeeds and persists; A times
 *     out later → its stale failure does NOTHING (no switch-back, no
 *     persist, no IPC, no toast). Final state: UI = B, preference = B.
 * (b) A's chunk arrives 80 ms after B was chosen, B succeeds immediately →
 *     B persists; A's stale success does NOTHING. Final state: UI = B,
 *     preference = B (before the fix it became preference = A).
 *
 * Both tests go red when the `request !== latestRequest.current` guards are
 * removed from the hook (mutation-checked).
 *
 * Harness family: components/__tests__/BootFallbackNotice.isolated.ts
 * (happy-dom globals + bun mock.module; the hook is exercised through
 * @testing-library/react's renderHook). Run per-file:
 * `bun test ./apps/electron/src/renderer/pages/settings/__tests__/useUiLanguageSwitch.isolated.ts`
 */
/* eslint-disable polo-ai/no-localstorage -- the i18next language cache key IS the unit under test here */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { createInstance, type i18n as I18nInstance } from 'i18next'
import { fileURLToPath } from 'node:url'

if (typeof window === 'undefined') GlobalRegistrator.register()

/** Every toast the hook tries to raise, in order. */
const toastCalls: Array<{ kind: string; message: string }> = []

mock.module('sonner', () => ({
  toast: {
    error: (message: string) => {
      toastCalls.push({ kind: 'error', message })
    },
    warning: () => {},
    success: () => {},
    info: () => {},
  },
}))

const { useUiLanguageSwitch } = await import('../useUiLanguageSwitch')
// The REAL lazy setup + registry, through the same source files the
// '@polo-ai/shared/i18n' subpath re-exports (same module instances, so the
// loadLanguagePack the hook calls is the one these tests arm against).
const setupModule = await import(fileURLToPath(new URL('../../../../../../../packages/shared/src/i18n/setupI18nLazy.ts', import.meta.url)))
const { LOCALE_REGISTRY } = await import('@polo-ai/shared/i18n')
const { renderHook, cleanup, act } = await import('@testing-library/react')

const KEY = 'cli.terminalFilesMissing'
const ZH = 'Polo 终端文件缺失，请重新安装 Polo。'
const DE = 'Polo-Terminaldateien fehlen. Installiere Polo erneut.'

/** IPC calls the hook sent to the main process, in order. */
const ipcCalls: string[] = []

/** Arm one language's registry loader with a controllable fake. */
function armLanguage(
  code: keyof typeof LOCALE_REGISTRY,
  behavior: 'reject' | 'hang' | 'delay',
  delayMs = 0,
): () => void {
  const original = LOCALE_REGISTRY[code].load.bind(LOCALE_REGISTRY[code])
  LOCALE_REGISTRY[code].load =
    behavior === 'reject'
      ? () => Promise.reject(new Error(`locale chunk gone (${code})`))
      : behavior === 'hang'
        ? () => new Promise<Record<string, string>>(() => {})
        : () =>
            new Promise<Record<string, string>>((resolve) => {
              setTimeout(() => resolve(original()), delayMs)
            })
  return () => {
    LOCALE_REGISTRY[code].load = original
  }
}

/** A fresh lazily-set-up instance (zh-Hans boot, as in the real main window). */
async function freshInstance(loadTimeoutMs = 500): Promise<I18nInstance> {
  const instance = await setupModule.setupI18nLazyOn(createInstance(), [], 'zh-Hans', { loadTimeoutMs })
  expect(instance.t(KEY)).toBe(ZH)
  return instance as I18nInstance
}

beforeEach(() => {
  toastCalls.length = 0
  ipcCalls.length = 0
  window.localStorage.clear()
  ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
    changeLanguage: (lng: string) => {
      ipcCalls.push(lng)
    },
  }
})

afterEach(() => {
  cleanup()
  delete (window as unknown as { electronAPI?: unknown }).electronAPI
  window.localStorage.clear()
})

describe('useUiLanguageSwitch — rapid switching races (POO-420 review item 3)', () => {
  it('sequence (a): a hung pick times out silently after a newer pick succeeded', async () => {
    const instance = await freshInstance(150) // bounded wait for A's hang
    const restoreHu = armLanguage('hu', 'hang')
    const restoreDe = armLanguage('de', 'delay', 0)
    const { result } = renderHook(() => useUiLanguageSwitch(instance as I18nInstance))
    try {
      // A: the user picks Hungarian; its chunk hangs.
      act(() => {
        result.current('hu')
      })
      // 60 ms later: B — German — succeeds.
      await new Promise((resolve) => setTimeout(resolve, 60))
      act(() => {
        result.current('de')
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      // B is fully applied: switched, persisted, sent over IPC.
      expect(instance.resolvedLanguage).toBe('de')
      expect(instance.t(KEY)).toBe(DE)
      expect(window.localStorage.getItem('i18nextLng')).toBe('de')
      expect(ipcCalls).toEqual(['de'])
      expect(toastCalls).toHaveLength(0)

      // A times out now — the stale failure must do NOTHING: no switch-back,
      // no persist, no IPC, no failure toast over the newer choice.
      await new Promise((resolve) => setTimeout(resolve, 150))
      expect(instance.resolvedLanguage).toBe('de')
      expect(instance.t(KEY)).toBe(DE)
      expect(window.localStorage.getItem('i18nextLng')).toBe('de')
      expect(ipcCalls).toEqual(['de'])
      expect(toastCalls).toHaveLength(0)
    } finally {
      restoreHu()
      restoreDe()
    }
  })

  it('sequence (b): a slow chunk that lands after a newer pick never persists', async () => {
    const instance = await freshInstance()
    const restoreDe = armLanguage('de', 'delay', 80) // A: slow chunk
    const restoreEn = armLanguage('en', 'delay', 0) // B: immediate
    const { result } = renderHook(() => useUiLanguageSwitch(instance as I18nInstance))
    try {
      // A: the user picks German; its chunk arrives only after 80 ms.
      act(() => {
        result.current('de')
      })
      // Immediately: B — English — succeeds.
      act(() => {
        result.current('en')
      })
      await new Promise((resolve) => setTimeout(resolve, 20))
      expect(instance.resolvedLanguage).toBe('en')
      expect(window.localStorage.getItem('i18nextLng')).toBe('en')
      expect(ipcCalls).toEqual(['en'])

      // A's chunk lands — the stale success must be ignored: the UI stays B
      // and B stays the persisted preference (before the guard, A's late
      // callback re-switched and re-persisted A, surviving a restart).
      await new Promise((resolve) => setTimeout(resolve, 120))
      expect(instance.resolvedLanguage).toBe('en')
      expect(window.localStorage.getItem('i18nextLng')).toBe('en')
      expect(ipcCalls).toEqual(['en'])
      expect(toastCalls).toHaveLength(0)
    } finally {
      restoreDe()
      restoreEn()
    }
  })

  it('the LATEST request still reports its failure honestly (toast, no switch, no persist)', async () => {
    const instance = await freshInstance()
    const restoreJa = armLanguage('ja', 'reject')
    // The failed backend read logs its one diagnostic — silence it here; the
    // hook's product-facing behavior is what this case asserts.
    const realWarn = console.warn
    console.warn = () => {}
    const { result } = renderHook(() => useUiLanguageSwitch(instance as I18nInstance))
    try {
      act(() => {
        result.current('ja')
      })
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(toastCalls).toHaveLength(1)
      expect(toastCalls[0]!.kind).toBe('error')
      expect(toastCalls[0]!.message).toContain('The language was not changed')
      // No switch, no preference write, no IPC.
      expect(instance.resolvedLanguage).toBe('zh-Hans')
      expect(window.localStorage.getItem('i18nextLng')).toBeNull()
      expect(ipcCalls).toEqual([])
    } finally {
      console.warn = realWarn
      restoreJa()
    }
  })
})
