/**
 * POO-449 U8 — the code overlay's copy button (testid code-preview-copy):
 * present in read AND write mode, embedded AND fullscreen; a successful
 * copy writes the FULL content and flips the visible 「已复制」 feedback
 * (aria-live); a rejected write surfaces the unified clipboard toast.
 *
 * POO-585 (U8, plan §1-⑩): inside a tabbed host (ViewerChrome registry) the
 * embedded header is suppressed and the copy PUBLISHES into the merged 「⋯」
 * menu ({id:'copy-all'}) with the same clipboard semantics; outside a host
 * (null) the header button path is unchanged.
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

const { render, screen, fireEvent, cleanup, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { setupI18n, i18n } = await import('@polo-ai/shared/i18n')
const { I18nextProvider } = await import('react-i18next')
const { CodePreviewOverlay } = await import('../CodePreviewOverlay')
const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('../viewer-chrome')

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

describe('CodePreviewOverlay copy in a tabbed host (POO-585 U8)', () => {
  it('the embedded header is suppressed; the copy publishes as the copy-all menu action', async () => {
    const calls = stubClipboard(async () => {})
    const registry = createViewerChromeRegistry()
    const view = render(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry },
          createElement(ViewerChromeOutlet, { registry }),
          createElement(CodePreviewOverlay, {
            isOpen: true,
            embedded: true,
            onClose: () => {},
            content: CONTENT,
            filePath: '/tmp/project/sample.ts',
          }),
        ),
      ),
    )

    // The header button is gone with the header…
    expect(screen.queryByTestId('code-preview-copy')).toBeNull()
    // …and the copy-all action is published for the host's merged menu.
    const actions = registry.getMenuActions()
    expect(actions).toHaveLength(1)
    expect(actions[0]!.id).toBe('copy-all')
    expect(actions[0]!.i18nKey).toBe('common.copyAll')
    expect(actions[0]!.icon).toBe('copy')
    // The row itself carries no controls (read-only embedded code viewer).
    expect(registry.getCaps()).toEqual({
      marker: false,
      toggleCount: 0,
      toggleLabeled: false,
      pageNav: false,
      zoom: false,
      editChips: false,
      editToggle: false,
    })

    // The published action copies the FULL content through the same unified
    // clipboard helper (same feedback semantics as the header button).
    await waitFor(() => {
      actions[0]!.run()
      expect(calls).toEqual([CONTENT])
    })

    view.unmount()
    // Unmount clears the published action — no stale menu entry. 复查 #185
    // fix: the clear is DEFERRED one microtask (a synchronous emit inside the
    // unmount's passive phase re-renders the registry subscribers in the same
    // nested-update window and ping-pongs to the nested-update limit), so the
    // assertion flushes the microtask queue first.
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.getMenuActions()).toEqual([])
  })

  it('content change republishes the same id: the menu stays and run copies the NEW content (复查 P1-A)', async () => {
    const calls = stubClipboard(async () => {})
    const registry = createViewerChromeRegistry()
    const view = render(
      createElement(I18nextProvider, { i18n },
        createElement(ViewerChromeProvider, { registry },
          createElement(ViewerChromeOutlet, { registry }),
          createElement(CodePreviewOverlay, {
            isOpen: true,
            embedded: true,
            onClose: () => {},
            content: CONTENT,
            filePath: '/tmp/project/sample.ts',
          }),
        ),
      ),
    )
    const firstAction = registry.getMenuActions()[0]!
    expect(firstAction.id).toBe('copy-all')

    // The action memo keys on [content] — a refresh produces a fresh element
    // with the SAME id. 复查 P1-A: the superseded cleanup's deferred clear
    // must NOT wipe the re-publish (the menu entry used to vanish until
    // remount) — flush the microtask before asserting.
    const NEW_CONTENT = `${CONTENT}\nline five`
    act(() => {
      view.rerender(
        createElement(I18nextProvider, { i18n },
          createElement(ViewerChromeProvider, { registry },
            createElement(ViewerChromeOutlet, { registry }),
            createElement(CodePreviewOverlay, {
              isOpen: true,
              embedded: true,
              onClose: () => {},
              content: NEW_CONTENT,
              filePath: '/tmp/project/sample.ts',
            }),
          ),
        ),
      )
    })
    await Promise.resolve()
    await Promise.resolve()

    const actions = registry.getMenuActions()
    expect(actions).toHaveLength(1)
    expect(actions[0]!.id).toBe('copy-all')
    // The surviving element is the FRESH publication (new run closure), not
    // the stale one the cleanup tried to clear.
    expect(actions[0]).not.toBe(firstAction)

    // run() closes over the new content — the copy carries the refreshed file.
    await waitFor(() => {
      actions[0]!.run()
      expect(calls).toEqual([NEW_CONTENT])
    })

    view.unmount()
    await Promise.resolve()
    await Promise.resolve()
    expect(registry.getMenuActions()).toEqual([])
  })
})
