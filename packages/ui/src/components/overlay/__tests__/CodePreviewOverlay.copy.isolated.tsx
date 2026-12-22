/**
 * POO-449 U8 — the code overlay's copy button (testid code-preview-copy):
 * present in read AND write mode, embedded AND fullscreen; a successful
 * copy writes the FULL content and flips the visible 「已复制」 feedback
 * (aria-live); a rejected write surfaces the unified clipboard toast.
 *
 * Run per-file: `bun test ./packages/ui/src/components/overlay/__tests__/CodePreviewOverlay.copy.isolated.tsx`
 */

import { afterEach, beforeAll, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') GlobalRegistrator.register()

const toastError = mock(() => {})
mock.module('sonner', () => ({
  toast: { error: toastError, success: mock(() => {}) },
}))

const { render, screen, fireEvent, cleanup, waitFor } = await import('@testing-library/react')
const { createElement } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { CodePreviewOverlay } = await import('../CodePreviewOverlay')

const CONTENT = ['line one', 'line two', 'const x = { deep: true }', 'line four'].join('\n')

beforeAll(() => {
  setupI18n().changeLanguage('en')
})

beforeEach(() => {
  toastError.mockClear()
})

afterEach(() => {
  cleanup()
  Reflect.deleteProperty(globalThis.navigator, 'clipboard')
})

function stubClipboard(writeText: (text: string) => Promise<void>) {
  const calls: string[] = []
  Object.defineProperty(globalThis.navigator, 'clipboard', {
    configurable: true,
    value: { writeText: async (text: string) => { calls.push(text); await writeText(text) } },
  })
  return calls
}

function mountOverlay(props: Record<string, unknown> = {}) {
  return render(
    createElement(I18nextProvider, { i18n }, createElement(CodePreviewOverlay, {
      isOpen: true,
      onClose: () => {},
      content: CONTENT,
      filePath: '/tmp/project/sample.ts',
      ...props,
    })),
  )
}

describe('CodePreviewOverlay copy (POO-449 U8)', () => {
  it('shows the copy button in read and write mode, embedded and fullscreen', () => {
    const embeddedRead = mountOverlay({ embedded: true })
    expect(screen.getByTestId('code-preview-copy')).toBeTruthy()
    embeddedRead.unmount()

    const embeddedWrite = mountOverlay({ embedded: true, mode: 'write' })
    expect(screen.getByTestId('code-preview-copy')).toBeTruthy()
    embeddedWrite.unmount()

    const fullscreen = mountOverlay({}) // non-embedded → fullscreen dialog
    expect(screen.getByTestId('code-preview-copy')).toBeTruthy()
    fullscreen.unmount()
  })

  it('copies the FULL content and shows the visible 「已复制」 aria-live feedback', async () => {
    const calls = stubClipboard(async () => {})
    mountOverlay({ embedded: true })

    fireEvent.click(screen.getByTestId('code-preview-copy'))

    expect(await waitFor(() => calls)).toEqual([CONTENT])

    const live = await waitFor(() => {
      const span = screen.getByText(i18n.t('common.copied') as string)
      expect(span.getAttribute('class') ?? '').not.toContain('w-0')
      return span
    })
    expect(live.getAttribute('aria-live')).toBe('polite')
    // The button's own tooltip flips to the copied title.
    expect(screen.getByTestId('code-preview-copy').getAttribute('title')).toBe(i18n.t('common.copied'))
  })

  it('keeps feedback hidden before any copy', () => {
    stubClipboard(async () => {})
    mountOverlay({ embedded: true })

    const live = screen.getByText(i18n.t('common.copied') as string)
    expect(live.getAttribute('class') ?? '').toContain('w-0')
    expect(screen.getByTestId('code-preview-copy').getAttribute('title')).not.toBe(i18n.t('common.copied'))
  })

  it('toasts the guidance copy when the clipboard write rejects', async () => {
    stubClipboard(async () => { throw new Error('denied') })
    mountOverlay({ embedded: true })

    fireEvent.click(screen.getByTestId('code-preview-copy'))
    // Review P2-5: the failure toast rides a DYNAMIC sonner import — one
    // promise hop more than the static import, so the wait replaces the old
    // fixed two-microtask flush (the assertion below is unchanged).
    await waitFor(() => expect(toastError).toHaveBeenCalledTimes(1))

    const [title, options] = toastError.mock.calls[0] as [string, { description?: string }]
    expect(title).toBe('Copy failed')
    expect(options?.description).toContain('clipboard')
  })
})
