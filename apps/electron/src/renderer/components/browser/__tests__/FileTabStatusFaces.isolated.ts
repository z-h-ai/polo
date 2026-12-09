/**
 * POO-304 U2 (review P2-UI / P3) — the file tab STATUS faces:
 *
 * - the 「找不到文件」 face matches the `final-q4-a-*` 定案图: NO icon above
 *   the title; the candidate heading and rows are centered; the subfolder
 *   hint sits right after the file name (no `ml-auto` push to the far end);
 *   「打开会话文件夹」 and the candidate click keep their bridges (the
 *   candidate click = open + close THIS tab);
 * - the SourceOnlyFace respects the rule-15 100 MB gate: over it, the
 *   「文件过大」 face shows and `readFile` is never called;
 * - the RecoveredNotice dismissal is remembered per path at module level —
 *   unmounting and remounting the same tab does not resurrect the notice.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/browser/__tests__/FileTabStatusFaces.isolated.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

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

const stubT = (key: string) => key
mock.module('react-i18next', () => ({
  useTranslation: () => ({ t: stubT }),
  Trans: ({ children }: any) => children ?? null,
}))
mock.module('@polo-ai/ui', () => ({
  CodeBlock: ({ code }: any) => (createElement as any)('pre', null, code ?? null),
}))

const apiCalls: Record<string, unknown[][]> = { readFile: [], showInFolder: [], openFile: [], closeTab: [] }
Object.defineProperty(window, 'electronAPI', {
  configurable: true,
  value: {
    readFile: async (...args: unknown[]) => { apiCalls.readFile.push(args); return '<html>src</html>' },
    showInFolder: async (...args: unknown[]) => { apiCalls.showInFolder.push(args) },
    browserArea: {
      openFile: async (...args: unknown[]) => { apiCalls.openFile.push(args); return undefined },
      closeTab: async (...args: unknown[]) => { apiCalls.closeTab.push(args); return undefined },
    },
  },
})

const { render, cleanup, fireEvent, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { MissingFileFace, RecoveredNotice, SourceOnlyFace } = await import('../FileTabStatusFaces')

function tabFixture(partial: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'tab-1',
    kind: 'file-html',
    role: 'user',
    title: '文件.md',
    url: '/tmp/sess/文件.md',
    ...partial,
  }
}

afterEach(() => {
  cleanup()
  for (const record of Object.values(apiCalls)) record.length = 0
})

describe('POO-304 U2: the 「找不到文件」 face matches the final-q4-a 定案图', () => {
  const MISSING = tabFixture({
    url: '/Users/lin/Apollo/旧版说明.md',
    file: {
      state: 'missing',
      requestedPath: '/Users/lin/Apollo/旧版说明.md',
      candidates: [
        { path: '/tmp/sess/归档-2025/旧版说明.md', dir: '归档-2025' },
        { path: '/tmp/sess/旧版说明.md', dir: '' },
      ],
      sessionDir: '/tmp/sess',
    },
  })

  it('NO icon above the title, and the candidates block is centered (no text-left)', () => {
    const view = render(createElement(MissingFileFace as unknown as (props: Record<string, unknown>) => React.ReactElement, { tab: MISSING as never, sessionId: 'sess-1' }))
    const face = view.getByTestId('browser-area-file-missing')
    // The face's FIRST child is the title block — no icon above it (the
    // SearchX is gone; the button/row icons further down are untouched).
    const firstChild = face.firstElementChild as HTMLElement | null
    expect(firstChild?.querySelector('svg')).toBeNull()
    expect(firstChild?.textContent).toContain('browserArea.file.notFoundTitle')
    const candidates = view.getByTestId('browser-area-file-missing-candidates')
    expect(candidates.className).not.toContain('text-left')
    // Each candidate row: the subfolder hint does NOT carry ml-auto — it
    // follows the file name (定案: the pair is centered as one group).
    for (const row of Array.from(candidates.querySelectorAll('button'))) {
      expect(row.className).not.toContain('ml-auto')
      expect(row.className).toContain('justify-center')
    }
  })

  it('a candidate click opens it and closes THIS tab (the FP-16 bridge, unchanged)', async () => {
    const view = render(createElement(MissingFileFace as unknown as (props: Record<string, unknown>) => React.ReactElement, { tab: MISSING as never, sessionId: 'sess-1' }))
    const rows = view.getAllByTestId('browser-area-file-missing-candidate')
    await act(async () => { fireEvent.click(rows[0]!) })
    expect(apiCalls.openFile).toHaveLength(1)
    expect(apiCalls.openFile[0]![0]).toEqual({ sessionId: 'sess-1', path: '/tmp/sess/归档-2025/旧版说明.md' })
    expect(apiCalls.closeTab).toHaveLength(1)
    expect(apiCalls.closeTab[0]![0]).toEqual({ sessionId: 'sess-1', tabId: 'tab-1' })
  })
})

describe('POO-304 U2: SourceOnlyFace respects the 100 MB gate (rule 15)', () => {
  it('over the gate: the 文件过大 face shows and readFile is never called', async () => {
    const tab = tabFixture({ url: '/tmp/sess/big.html', sizeBytes: 100 * 1024 * 1024 + 1 })
    const view = render(createElement(SourceOnlyFace as unknown as (props: Record<string, unknown>) => React.ReactElement, { tab: tab as never }))
    expect(view.getByTestId('browser-area-file-source-too-large').textContent).toBe('browserArea.file.tooLarge')
    await act(async () => {})
    expect(apiCalls.readFile).toHaveLength(0)
  })

  it('at or under the gate: the source loads as before', async () => {
    const tab = tabFixture({ url: '/tmp/sess/small.html', sizeBytes: 1024 })
    const view = render(createElement(SourceOnlyFace as unknown as (props: Record<string, unknown>) => React.ReactElement, { tab: tab as never }))
    await act(async () => {})
    expect(view.queryByTestId('browser-area-file-source-too-large')).toBeNull()
    expect(apiCalls.readFile).toHaveLength(1)
    expect(view.getByTestId('browser-area-file-source-only').textContent).toContain('<html>src</html>')
  })

  it('without a sizeBytes reading the source still loads (gate is opt-in on Main statting)', async () => {
    const tab = tabFixture({ url: '/tmp/sess/unknown-size.html' })
    const view = render(createElement(SourceOnlyFace as unknown as (props: Record<string, unknown>) => React.ReactElement, { tab: tab as never }))
    await act(async () => {})
    expect(apiCalls.readFile).toHaveLength(1)
    expect(view.queryByTestId('browser-area-file-source-too-large')).toBeNull()
  })
})

describe('POO-304 U2: the RecoveredNotice dismissal survives a remount (module-level, per path)', () => {
  const RECOVERED = tabFixture({ url: '/tmp/sess/找回.md' })

  it('dismiss → unmount → remount the SAME tab: the notice stays gone; another path is unaffected', async () => {
    const first = render(createElement(RecoveredNotice as unknown as (props: Record<string, unknown>) => React.ReactElement, { path: '/tmp/sess/找回.md' }))
    expect(first.getByTestId('browser-area-file-recovered-notice')).toBeTruthy()
    await act(async () => { fireEvent.click(first.getByTestId('browser-area-file-recovered-dismiss')) })
    expect(first.queryByTestId('browser-area-file-recovered-notice')).toBeNull()
    first.unmount()

    // Switch away and back: the same requested path does NOT re-notify.
    const second = render(createElement(RecoveredNotice as unknown as (props: Record<string, unknown>) => React.ReactElement, { path: '/tmp/sess/找回.md' }))
    expect(second.queryByTestId('browser-area-file-recovered-notice')).toBeNull()
    second.unmount()

    // A DIFFERENT recovered path still notifies.
    const third = render(createElement(RecoveredNotice as unknown as (props: Record<string, unknown>) => React.ReactElement, { path: '/tmp/sess/另一个.md' }))
    expect(third.getByTestId('browser-area-file-recovered-notice')).toBeTruthy()
  })

  it('RECOVERED fixture sanity: the notice is about the recovered tab url', () => {
    expect(RECOVERED.url).toBe('/tmp/sess/找回.md')
  })
})
