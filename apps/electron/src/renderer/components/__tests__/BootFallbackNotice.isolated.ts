/**
 * POO-420 review item — the boot English-fallback notice must actually reach
 * the DOM: a `toast.warning()` fired in the same synchronous segment as
 * `root.render()` is silently dropped by sonner (its `publish` only notifies
 * CURRENT subscribers; the `<Toaster />` subscribes in its own mount effect,
 * which runs after that segment). The fix renders the notice as the sibling
 * right after `<Toaster />` and fires the toast from that sibling's mount
 * effect — React flushes sibling mount effects in tree order, so the toast
 * lands after the subscription. These tests pin exactly that on the REAL
 * sonner Toaster:
 * - a same-tick (mount-segment) toast control does NOT appear — the bug the
 *   component exists for;
 * - the sibling-effect toast DOES appear, with the bilingual copy, exactly once;
 * - it stays a single copy across a remount (the one-shot guard);
 * - nothing fires when the session did not fall back.
 *
 * Harness family: components/app-shell/input/__tests__/InputErrorBoundary.capture-order.isolated.ts
 * (happy-dom globals + bun mock.module). Run per-file:
 * `bun test ./apps/electron/src/renderer/components/__tests__/BootFallbackNotice.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import React, { createElement as h } from 'react'
import { toast } from 'sonner'

if (typeof window === 'undefined') GlobalRegistrator.register()

// happy-dom lacks the ResizeObserver sonner's measuring relies on; stub the
// missing global (same precedent as FileTabContent.isolated.ts).
if (typeof (globalThis as Record<string, unknown>).ResizeObserver === 'undefined') {
  ;(globalThis as Record<string, unknown>).ResizeObserver = class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  }
}

// The repo's `<Toaster />` wrapper (`@/components/ui/sonner`) reads the theme
// context; the notice under test is theme-independent — supply a static one
// and keep the REAL Toaster + REAL sonner store in the loop.
mock.module('@/context/ThemeContext', () => ({
  useTheme: () => ({ resolvedMode: 'light' }),
  useOptionalTheme: () => undefined,
}))

const { BootFallbackNotice, FELL_BACK_TO_ENGLISH_NOTICE, __resetBootFallbackNoticeForTests } = await import(
  '../BootFallbackNotice'
)
const { Toaster } = await import('@/components/ui/sonner')
const { render, cleanup, waitFor } = await import('@testing-library/react')

/** The control that reproduces the OLD bug: a toast fired while the mount
 * segment renders — synchronously, before the Toaster's effect subscribed.
 * sonner's publish only reaches current subscribers, so this must NEVER show. */
function SameTickToastControl(): null {
  toast.warning('same-tick control toast must never render')
  return null
}

/** `li` elements in the DOM whose text carries the bilingual notice. */
function noticeElements(container: HTMLElement): Element[] {
  return Array.from(container.querySelectorAll('li')).filter((li) => li.textContent?.includes(FELL_BACK_TO_ENGLISH_NOTICE))
}

beforeEach(() => {
  // Drop any toasts the previous case left in sonner's module-level store —
  // a freshly mounted Toaster would otherwise re-render them from
  // `getToasts()` (everything not dismissed).
  toast.dismiss()
  __resetBootFallbackNoticeForTests()
  document.body.textContent = ''
})

afterEach(() => {
  cleanup()
})

describe('BootFallbackNotice (POO-420 review item)', () => {
  it('shows the bilingual fallback toast after the Toaster has mounted, exactly once', async () => {
    const { baseElement } = render(
      h('div', null, h(SameTickToastControl), h(Toaster), h(BootFallbackNotice, { fellBackToEnglish: true })),
    )

    // The sibling-effect toast reaches the DOM without any timers or waits
    // beyond the effect flush — the effect order does the work.
    await waitFor(() => {
      expect(noticeElements(baseElement)).toHaveLength(1)
    })
    expect(baseElement.textContent).toContain(FELL_BACK_TO_ENGLISH_NOTICE)
    // The same-tick control stayed dropped while the sibling toast rendered.
    expect(baseElement.textContent).not.toContain('same-tick control toast')
  })

  it('fires once: re-running the effect (StrictMode toggle shape) never stacks a second toast', async () => {
    const view = render(h('div', null, h(Toaster), h(BootFallbackNotice, { fellBackToEnglish: true })))
    await waitFor(() => {
      expect(noticeElements(view.baseElement)).toHaveLength(1)
    })

    // Re-run the notice's effect (false → true re-arms its dependency) while
    // the SAME Toaster stays mounted — the one-shot guard keeps exactly one.
    view.rerender(h('div', null, h(Toaster), h(BootFallbackNotice, { fellBackToEnglish: false })))
    view.rerender(h('div', null, h(Toaster), h(BootFallbackNotice, { fellBackToEnglish: true })))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(noticeElements(view.baseElement)).toHaveLength(1)
  })

  it('does not fire anything when the session did not fall back to English', async () => {
    const { baseElement } = render(h('div', null, h(Toaster), h(BootFallbackNotice, { fellBackToEnglish: false })))
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(noticeElements(baseElement)).toHaveLength(0)
  })
})
