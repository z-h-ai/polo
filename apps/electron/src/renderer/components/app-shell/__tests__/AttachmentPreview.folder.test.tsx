/** POO-330 (D2) focus test: the folder chip in the composer's staging strip —
 *  folder icon + name + gray「N 个文件 · X MB」 (design q4-a), the counting
 *  state「正在统计…」 while the bounded stats walk runs (q4-a-counting), and
 *  the capped「1 万+ 个文件」 wording when the walk hit the 10k limit. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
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
setupI18n()
await i18n.changeLanguage('zh-Hans')

// The @polo-ai/ui barrel pulls the pdf worker chunk and Sentry — same mocks
// as every other renderer isolated harness.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))

const { cleanup, render, screen } = await import('@testing-library/react')
const { AttachmentPreview } = await import('../AttachmentPreview')

beforeEach(() => { cleanup() })
afterEach(() => { cleanup() })

function renderPreview(props: Record<string, unknown>) {
  return render(
    createElement(
      I18nextProvider as unknown as (props: Record<string, unknown>) => React.ReactElement,
      { i18n },
      createElement(AttachmentPreview as unknown as (props: Record<string, unknown>) => React.ReactElement, props),
    ),
  )
}

const FOLDER_ATTACHMENT = {
  type: 'folder',
  path: '/Users/me/设计素材包',
  name: '设计素材包',
  mimeType: 'inode/directory',
  size: 36_700_160,
  folderStats: { fileCount: 12, totalBytes: 36_700_160, truncated: false, statsIncluded: true },
}

describe('AttachmentPreview folder chip (POO-330 D2 / q4-a)', () => {
  it('renders folder icon + name + the gray「N 个文件 · X MB」 stats line (formatBytes sizing)', () => {
    renderPreview({ attachments: [FOLDER_ATTACHMENT], onRemove: () => {} })

    const stats = screen.getByTestId('folder-stats-line')
    expect(stats.textContent).toBe('12 个文件 · 35.0 MB')
    // The folder SVG icon is inside the chip (not a generic file icon).
    const chip = stats.parentElement!.parentElement!
    expect(chip.querySelector('svg')).toBeTruthy()
    // No image thumbnail branch for a folder.
    expect(chip.querySelector('img')).toBeNull()
  })

  it('shows the capped「1 万+ 个文件」 wording when the walk hit the 10k limit', () => {
    renderPreview({
      attachments: [{
        ...FOLDER_ATTACHMENT,
        name: 'Huge',
        folderStats: { fileCount: 10_000, totalBytes: 5_000_000_000, truncated: true, statsIncluded: true },
      }],
      onRemove: () => {},
    })
    expect(screen.getByTestId('folder-stats-line').textContent).toBe('1 万+ 个文件 · 4.7 GB')
  })

  it('renders the「正在统计…」 counting chip while the stats walk is in flight, keyed and transient', () => {
    renderPreview({ attachments: [], onRemove: () => {}, counting: [{ key: 'counting-folder-1', name: '设计素材包' }] })

    const chip = screen.getByTestId('counting-folder')
    expect(chip.textContent).toContain('设计素材包')
    expect(chip.textContent).toContain('正在统计…')
  })

  it('renders nothing when there are no attachments, no stores and no counting folders', () => {
    const { container } = renderPreview({ attachments: [], onRemove: () => {}, counting: [] })
    expect(container.firstElementChild).toBeNull()
  })
})
