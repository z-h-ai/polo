/** POO-330 (A4) focus test: the storing chip — percent + thin progress bar
 *  (design q5-a), existing tokens only. The chip renders ONLY while a store
 *  is in flight and disappears with an empty `storing` list (the composer
 *  clears it when the store RPC returns). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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

// The @polo-ai/ui barrel pulls the pdf worker chunk and Sentry — same mocks
// as every other renderer isolated harness.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))

// i18n is not exercised by the chip (name + percent only), but the module
// pulls shared types only — no provider needed.

const { cleanup, render, screen } = await import('@testing-library/react')
const { AttachmentPreview } = await import('../AttachmentPreview')

beforeEach(() => { cleanup() })
afterEach(() => { cleanup() })

function renderPreview(props: Record<string, unknown>) {
  return render(createElement(AttachmentPreview as unknown as (props: Record<string, unknown>) => React.ReactElement, props))
}

const STORING = {
  progressKey: 'k-1',
  name: '视频素材.mp4',
  type: 'unknown' as const,
  mimeType: 'video/mp4',
  copiedBytes: 640,
  totalBytes: 1000,
}

describe('AttachmentPreview storing chip (POO-330 A4 / q5-a)', () => {
  it('renders the filename, the percent and a thin bar filled to the progress', () => {
    renderPreview({ attachments: [], onRemove: () => {}, storing: [STORING] })

    const chip = screen.getByTestId('storing-attachment')
    expect(chip.getAttribute('data-storing-key')).toBe('k-1')
    expect(chip.textContent).toContain('视频素材.mp4')
    expect(chip.textContent).toContain('64%')

    const bar = chip.querySelector('[style*="width"]') as HTMLElement
    expect(bar).toBeTruthy()
    expect(bar.style.width).toBe('64%')
    // Thin bar on existing tokens: h-1 track, accent fill.
    expect(bar.className).toContain('h-full')
    expect(bar.className).toContain('bg-accent')
  })

  it('clamps the percent and shows 0 when the total is not known yet', () => {
    renderPreview({
      attachments: [],
      onRemove: () => {},
      storing: [{ ...STORING, copiedBytes: 5000, totalBytes: 1000 }],
    })
    expect(screen.getByTestId('storing-attachment').textContent).toContain('100%')

    cleanup()
    renderPreview({
      attachments: [],
      onRemove: () => {},
      storing: [{ ...STORING, copiedBytes: 0, totalBytes: 0 }],
    })
    expect(screen.getByTestId('storing-attachment').textContent).toContain('0%')
  })

  it('renders nothing when there are no attachments and no stores in flight', () => {
    const { container } = renderPreview({ attachments: [], onRemove: () => {}, storing: [] })
    expect(container.querySelector('[data-testid="storing-attachment"]')).toBeNull()
    expect(container.firstElementChild).toBeNull()
  })
})
