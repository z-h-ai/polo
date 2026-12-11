/** POO-330 (D2) focus test: the folder label on a SENT user message —
 *  folder icon + name + gray「N 个文件 · X MB」 (design q4-a), and clicking it
 *  must NOT open the preview (no onFileClick), unlike document attachments. */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { I18nextProvider } from 'react-i18next'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import type { StoredAttachment } from '@polo-ai/core/types'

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

// The @polo-ai/ui chat barrel pulls the pdf worker chunk and Sentry — same
// mocks as every other renderer isolated harness.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))

const { cleanup, fireEvent, render, screen } = await import('@testing-library/react')
const { UserMessageBubble } = await import('@polo-ai/ui/chat')

beforeEach(() => { cleanup() })
afterEach(() => { cleanup() })

function folderStoredAttachment(overrides: Partial<StoredAttachment> = {}): StoredAttachment {
  return {
    id: 'att-folder-1',
    type: 'folder',
    name: '设计素材包',
    mimeType: 'inode/directory',
    size: 36_700_160,
    storedPath: '/Users/me/设计素材包',
    sourcePath: '/Users/me/设计素材包',
    fileCount: 12,
    ...overrides,
  }
}

function renderBubble(props: Record<string, unknown>) {
  return render(
    createElement(
      I18nextProvider as unknown as (props: { i18n: unknown; children?: ReactElement }) => ReactElement,
      { i18n },
      createElement(UserMessageBubble as unknown as (props: Record<string, unknown>) => ReactElement, props),
    ),
  )
}

describe('UserMessageBubble folder label (POO-330 D2 / q4-a)', () => {
  it('renders the folder label with the gray「12 个文件 · 35.0 MB」 stats line', () => {
    renderBubble({ content: '帮我看看这个文件夹', attachments: [folderStoredAttachment()] })

    const stats = screen.getByTestId('message-folder-stats')
    expect(stats.textContent).toBe('12 个文件 · 35.0 MB')
    expect(screen.getByText('设计素材包')).toBeTruthy()
    // The folder icon svg is present, no image/document thumbnail is.
    const chip = stats.parentElement!.parentElement!
    expect(chip.querySelector('svg')).toBeTruthy()
    expect(chip.querySelector('img')).toBeNull()
  })

  it('shows the capped「1 万+ 个文件」 wording for a count that reached the walk cap', () => {
    renderBubble({
      content: ' huge',
      attachments: [folderStoredAttachment({ fileCount: 10_000, size: 5_000_000_000 })],
    })
    expect(screen.getByTestId('message-folder-stats').textContent).toBe('1 万+ 个文件 · 4.7 GB')
  })

  it('clicking the folder label does NOT open the preview (no onFileClick), unlike a document attachment', () => {
    const fileClicks: string[] = []
    renderBubble({
      content: 'mixed',
      attachments: [
        folderStoredAttachment(),
        {
          id: 'att-doc-1',
          type: 'pdf',
          name: 'annual-report.pdf',
          mimeType: 'application/pdf',
          size: 1024,
          storedPath: '/sessions/s1/attachments/abc_annual-report.pdf',
        } as unknown as StoredAttachment,
      ],
      onFileClick: (path: string) => { fileClicks.push(path) },
    })

    fireEvent.click(screen.getByText('设计素材包'))
    expect(fileClicks).toHaveLength(0) // folder label: informational, no preview

    fireEvent.click(screen.getByText('annual-report.pdf'))
    expect(fileClicks).toEqual(['/sessions/s1/attachments/abc_annual-report.pdf']) // documents keep the preview
  })

  it('a folder without a persisted count degrades to the size-only stats line', () => {
    renderBubble({
      content: 'legacy',
      attachments: [folderStoredAttachment({ fileCount: undefined })],
    })
    expect(screen.getByTestId('message-folder-stats').textContent).toBe('35.0 MB')
  })
})
