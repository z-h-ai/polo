/**
 * POO-449 U4 — the unified clipboard helper (D-GPC-04/05): a successful
 * write resolves true and stays quiet; a rejected write (or a missing
 * clipboard bridge) resolves false and surfaces the localized failure
 * toast through sonner.
 *
 * Run per-file: `bun test ./packages/ui/src/lib/__tests__/clipboard.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const toastError = mock(() => {})
mock.module('sonner', () => ({
  toast: { error: toastError, success: mock(() => {}) },
}))

const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { copyTextWithFeedback } = await import('../clipboard')

beforeEach(() => {
  toastError.mockClear()
  setupI18n().changeLanguage('en')
})

afterEach(() => {
  // Drop the per-test clipboard stub so the next case re-stubs cleanly.
  Reflect.deleteProperty(globalThis.navigator, 'clipboard')
})

function stubClipboard(writeText: (text: string) => Promise<void> | undefined) {
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText },
  })
}

describe('copyTextWithFeedback (POO-449 U4)', () => {
  it('writes the text verbatim and resolves true without any toast', async () => {
    const written: string[] = []
    stubClipboard(async (text) => { written.push(text) })

    const ok = await copyTextWithFeedback('const answer = 42\n')

    expect(ok).toBe(true)
    expect(written).toEqual(['const answer = 42\n'])
    expect(toastError).toHaveBeenCalledTimes(0)
  })

  it('resolves false and toasts the guidance copy when writeText rejects', async () => {
    stubClipboard(async () => {
      throw new Error('denied')
    })

    const ok = await copyTextWithFeedback('content')

    expect(ok).toBe(false)
    expect(toastError).toHaveBeenCalledTimes(1)
    const [title, options] = toastError.mock.calls[0] as [string, { description?: string }]
    expect(title).toBe(i18n.t('copy.failed.title'))
    expect(options?.description).toBe(i18n.t('copy.failed.body'))
    expect(title).toBe('Copy failed')
    expect(options?.description).toContain('clipboard')
  })

  it('resolves false and toasts when no clipboard bridge exists', async () => {
    // happy-dom keeps a navigator.clipboard property; an object without a
    // writeText models the no-bridge context exactly as the helper sees it.
    Object.defineProperty(globalThis.navigator, 'clipboard', { configurable: true, value: {} })

    const ok = await copyTextWithFeedback('content')

    expect(ok).toBe(false)
    expect(toastError).toHaveBeenCalledTimes(1)
  })
})
