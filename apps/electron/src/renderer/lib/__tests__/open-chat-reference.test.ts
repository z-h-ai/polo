/**
 * POO-304 U1 (D2) — the unified conversation-reference opener contract.
 *
 * Bridge-stubbed (same pattern as chat-link-routing.test.ts): the opener
 * receives a D1 classification result and must route it to the RIGHT bridge
 * with the RIGHT payload. Pinned here:
 * - Windows drive-letter paths open as FILES through `browserArea.openFile`,
 *   never through `openUrl` / `openExternal` (FP-03);
 * - file targets without a selected conversation fall to the caller's
 *   sandbox viewer;
 * - http(s) targets with a conversation open an area tab; without one they
 *   open externally; a bridge failure shows the LOCALIZED toast only;
 * - registered non-web schemes go to the external channel;
 * - project-file / fact-entry references call `openFile` with
 *   `{sessionId, ref, title}` — and when Main rejects a ref-only request
 *   (the U1 interim until U2), the failure surfaces the localized hint,
 *   never `error.message`;
 * - `none` targets do nothing at all (FP-05).
 * Run per-file: `bun test ./apps/electron/src/renderer/lib/__tests__/open-chat-reference.test.ts`
 */

import { afterEach, describe, expect, it, mock } from 'bun:test'
import type { BrowserAreaOpenFileRequest } from '@polo-ai/shared/protocol'
import type { MarkdownLinkTarget } from '@polo-ai/shared/utils/markdown-link-target'

const toastError = mock((_msg: string, _opts?: unknown) => {})
mock.module('sonner', () => ({
  toast: { success: mock(() => {}), error: toastError, warning: mock(() => {}), info: mock(() => {}) },
}))

const { createChatReferenceOpener } = await import('../open-chat-reference')

const consoleError = mock((_msg: string, _err?: unknown) => {})
console.error = consoleError as unknown as typeof console.error

const t = (key: string) => `<${key}>`

interface BridgeCalls {
  openFile: Array<Record<string, unknown>>
  openUrl: Array<Record<string, unknown>>
  openExternal: string[]
}

function makeBridges(overrides?: {
  openFileResult?: { status?: string }
  openFileRejects?: boolean
  openUrlRejects?: boolean
}) {
  const calls: BridgeCalls = { openFile: [], openUrl: [], openExternal: [] }
  const area = {
    openFile: async (input: BrowserAreaOpenFileRequest) => {
      calls.openFile.push(input as unknown as Record<string, unknown>)
      if (overrides?.openFileRejects) throw new Error('browserArea.openFile requires path as a string.')
      return overrides?.openFileResult ?? { status: 'opened', tabId: 't1' }
    },
    openUrl: async (input: { sessionId: string; url: string }) => {
      calls.openUrl.push(input as unknown as Record<string, unknown>)
      if (overrides?.openUrlRejects) throw new Error('browserArea.openUrl refused the url.')
      return { ok: true }
    },
  }
  const openExternal = async (url: string) => {
    calls.openExternal.push(url)
    return undefined
  }
  return { calls, bridges: { area, openExternal } }
}

function makeOpener(overrides?: Parameters<typeof makeBridges>[0] & {
  sessionId?: string | null
  onPreview?: (path: string) => void
  openLegacy?: (url: string) => Promise<unknown>
  projectScope?: { productSpaceId: string | null; projectId: string | null }
}) {
  const { calls, bridges } = makeBridges(overrides)
  const previews: string[] = []
  const onPreview = overrides?.onPreview ?? ((path: string) => previews.push(path))
  const legacy: string[] = []
  const openLegacy = overrides?.openLegacy ?? (async (url: string) => { legacy.push(url) })
  const opener = createChatReferenceOpener({
    getSessionId: () => overrides?.sessionId === undefined ? 'sess-1' : overrides.sessionId,
    t,
    onPreview,
    openLegacy,
    // P0 review fix: the host reads the session's project scope fresh per
    // invocation; absent in this fixture = the host never passes it (the
    // ref then rides without the scope fields).
    ...(overrides?.projectScope ? { getProjectScope: () => overrides.projectScope! } : {}),
    bridges,
  })
  return { opener, calls, previews, legacy }
}

afterEach(() => {
  toastError.mockClear()
  consoleError.mockClear()
})

describe('file targets', () => {
  it('FP-03: a Windows drive-letter path opens as a FILE through openFile — never openUrl/openExternal', async () => {
    const { opener, calls } = makeOpener()

    const outcome = await opener({ kind: 'file', path: 'C:\\Users\\我\\文档\\需求 v2.docx', relativeToSession: false })

    expect(outcome).toEqual({ status: 'opened-file', path: 'C:\\Users\\我\\文档\\需求 v2.docx' })
    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      path: 'C:\\Users\\我\\文档\\需求 v2.docx',
      relativeToSession: false,
    }])
    expect(calls.openUrl).toEqual([])
    expect(calls.openExternal).toEqual([])
  })

  it('POO-304 复查 P2-4: a session-relative target carries relativeToSession so Main resolves it', async () => {
    const { opener, calls } = makeOpener()

    await opener({ kind: 'file', path: 'docs/brief.docx', relativeToSession: true })

    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      path: 'docs/brief.docx',
      relativeToSession: true,
    }])
    expect(calls.openUrl).toEqual([])
  })

  it('POO-366: the classifier\'s raw href spelling rides as rawPath (Main\'s missing-name retry)', async () => {
    const { opener, calls } = makeOpener()

    await opener({ kind: 'file', path: 'data/a b.md', relativeToSession: true, raw: 'data/a%20b.md' })

    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      path: 'data/a b.md',
      relativeToSession: true,
      rawPath: 'data/a%20b.md',
    }])
  })

  it('a forward-slash drive path also goes through openFile', async () => {
    const { opener, calls } = makeOpener()

    await opener({ kind: 'file', path: 'C:/Users/Tester/Deck.pptx', relativeToSession: false })

    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      path: 'C:/Users/Tester/Deck.pptx',
      relativeToSession: false,
    }])
    expect(calls.openUrl).toEqual([])
  })

  it('no selected conversation → the caller sandbox viewer, no bridge call', async () => {
    const { opener, calls, previews } = makeOpener({ sessionId: null })

    const outcome = await opener({ kind: 'file', path: '/tmp/report.md', relativeToSession: false })

    expect(outcome).toEqual({ status: 'preview', path: '/tmp/report.md' })
    expect(previews).toEqual(['/tmp/report.md'])
    expect(calls.openFile).toEqual([])
  })

  it('a Main-side fallback does NOT double-open the sandbox viewer', async () => {
    const { opener, calls, previews } = makeOpener({ openFileResult: { status: 'fallback' } })

    const outcome = await opener({ kind: 'file', path: '/outside/scope.md', relativeToSession: false })

    expect(outcome).toEqual({ status: 'preview', path: '/outside/scope.md' })
    expect(previews).toEqual([])
    expect(calls.openFile).toHaveLength(1)
  })

  it('a bridge failure falls to the sandbox viewer', async () => {
    const { opener, previews } = makeOpener({ openFileRejects: true })

    const outcome = await opener({ kind: 'file', path: '/tmp/a.md', relativeToSession: false })

    expect(outcome).toEqual({ status: 'preview', path: '/tmp/a.md' })
    expect(previews).toEqual(['/tmp/a.md'])
  })
})

describe('url targets', () => {
  it('desktop + selected conversation → an area tab through openUrl', async () => {
    const { opener, calls } = makeOpener()

    const outcome = await opener({ kind: 'url', url: 'https://example.com/guide' })

    expect(outcome).toEqual({ status: 'opened-url', url: 'https://example.com/guide' })
    expect(calls.openUrl).toEqual([{ sessionId: 'sess-1', url: 'https://example.com/guide' }])
    expect(calls.openExternal).toEqual([])
  })

  it('no selected conversation → external open', async () => {
    const { opener, calls } = makeOpener({ sessionId: null })

    const outcome = await opener({ kind: 'url', url: 'https://example.com/guide' })

    expect(outcome).toEqual({ status: 'opened-url', url: 'https://example.com/guide' })
    expect(calls.openExternal).toEqual(['https://example.com/guide'])
    expect(calls.openUrl).toEqual([])
  })

  it('an area bridge failure shows the LOCALIZED toast only (no error.message)', async () => {
    const { opener, calls } = makeOpener({ openUrlRejects: true })

    const outcome = await opener({ kind: 'url', url: 'https://example.com/guide' })

    expect(outcome).toEqual({ status: 'hinted' })
    expect(calls.openExternal).toEqual([])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]?.[0]).toBe('<browserArea.openUrl.failed>')
    expect(toastError.mock.calls[0]?.[1]).toEqual({ description: '<link.blocked.generic>' })
  })
})

describe('external targets', () => {
  it('the allowed external schemes (mailto:, tel:, poloai:) go to the external channel', async () => {
    // POO-304 复查修订 (2026-12-09): the classifier now only produces
    // `external` for mailto:/tel:/poloai: — the opener channel itself is
    // unchanged. (obsidian: and other unregistered schemes classify as
    // `none` upstream and never reach this branch.)
    for (const url of ['mailto:user@example.com', 'tel:+8613800000000', 'poloai://settings']) {
      const { opener, calls } = makeOpener()
      const outcome = await opener({ kind: 'external', url })
      expect(outcome).toEqual({ status: 'opened-url', url })
      expect(calls.openExternal).toEqual([url])
      expect(calls.openUrl).toEqual([])
      expect(calls.openFile).toEqual([])
    }
  })
})

describe('reference targets (project-file / fact-entry)', () => {
  it('a project-file reference opens through openFile with ref + title', async () => {
    const { opener, calls } = makeOpener()

    const outcome = await opener(
      { kind: 'project-file', assetId: 'ast_9', version: '3' },
      '需求说明.md',
    )

    expect(outcome).toEqual({ status: 'opened-file', path: '需求说明.md' })
    // POO-304 U2 (review P2 robustness): the link's `?v=` string is coerced
    // to the POSITIVE INTEGER the openFile wire guard takes (or null).
    // P0 review fix: the coerced value is the REFERENCED version — it rides
    // `refVersion` too (the tab's Q3-A notice base; it used to be null on
    // this path, which kept the version banner from ever appearing).
    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      ref: { type: 'project-file', id: 'ast_9', version: 3, refVersion: 3 },
      title: '需求说明.md',
    }])
    expect(calls.openUrl).toEqual([])
    expect(calls.openExternal).toEqual([])
  })

  it('U2 复查批二: the `?v=` coercion — non-numeric / 0 / negative / fractional spellings fall to null; a clean digit (incl. leading zero) coerces', async () => {
    // The openFile wire guard takes a POSITIVE INTEGER or null; the markdown
    // link stores the version as a string, and the opener must never forward
    // a shape the guard would reject at runtime.
    const cases: Array<[string, number | null]> = [
      ['abc', null],
      ['', null],
      ['0', null],
      ['-2', null],
      ['2.5', null],
      ['03', 3],
      ['12', 12],
    ]
    for (const [raw, expected] of cases) {
      const { opener, calls } = makeOpener()
      await opener({ kind: 'project-file', assetId: 'ast_v', version: raw })
      expect(calls.openFile).toEqual([{
        sessionId: 'sess-1',
        ref: { type: 'project-file', id: 'ast_v', version: expected, refVersion: expected },
        title: undefined,
      }])
    }
  })

  it('a fact-entry reference opens through openFile with its ref', async () => {
    const { opener, calls } = makeOpener()

    const outcome = await opener({ kind: 'fact-entry', entryId: 'e_2', version: null })

    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      ref: { type: 'fact-entry', id: 'e_2', version: null, refVersion: null },
      title: undefined,
    }])
    expect(outcome.status).toBe('opened-file')
  })

  it('P0 review fix: the host\'s project scope rides the ref (FP-06 — the tab can scope its fetch)', async () => {
    const { opener, calls } = makeOpener({
      projectScope: { productSpaceId: 'ps-1', projectId: 'pj-1' },
    })

    await opener({ kind: 'project-file', assetId: 'ast_scope', version: '2' }, '说明.md')
    await opener({ kind: 'fact-entry', entryId: 'e_scope', version: null })

    expect(calls.openFile).toEqual([
      {
        sessionId: 'sess-1',
        ref: { type: 'project-file', id: 'ast_scope', version: 2, refVersion: 2, productSpaceId: 'ps-1', projectId: 'pj-1' },
        title: '说明.md',
      },
      {
        sessionId: 'sess-1',
        ref: { type: 'fact-entry', id: 'e_scope', version: null, refVersion: null, productSpaceId: 'ps-1', projectId: 'pj-1' },
        title: undefined,
      },
    ])
  })

  it('P0 review fix: null scope ids (no project binding / unknowing host) → the ref rides WITHOUT the scope fields', async () => {
    const { opener, calls } = makeOpener({
      projectScope: { productSpaceId: null, projectId: null },
    })

    await opener({ kind: 'project-file', assetId: 'ast_noscope', version: null })

    expect(calls.openFile).toEqual([{
      sessionId: 'sess-1',
      ref: { type: 'project-file', id: 'ast_noscope', version: null, refVersion: null },
      title: undefined,
    }])
  })

  it('U1 interim: Main rejects a ref-only request → the localized hint, never error.message', async () => {
    const { opener, previews } = makeOpener({ openFileRejects: true })

    const outcome = await opener({ kind: 'project-file', assetId: 'ast_9', version: null }, '需求说明.md')

    expect(outcome).toEqual({ status: 'hinted' })
    expect(previews).toEqual([])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]?.[0]).toBe('<link.blocked.generic>')
    expect(JSON.stringify(toastError.mock.calls)).not.toContain('requires path as a string')
  })

  it('no selected conversation → the hint, no bridge call', async () => {
    const { opener, calls } = makeOpener({ sessionId: null })

    const outcome = await opener({ kind: 'fact-entry', entryId: 'e_2', version: null })

    expect(outcome).toEqual({ status: 'hinted' })
    expect(calls.openFile).toEqual([])
    expect(toastError).toHaveBeenCalledTimes(1)
    expect(toastError.mock.calls[0]?.[0]).toBe('<link.blocked.generic>')
  })
})

describe('none targets', () => {
  it('nothing opens, nothing is shown (FP-05)', async () => {
    const { opener, calls } = makeOpener()

    const outcome = await opener({ kind: 'none' })

    expect(outcome).toEqual({ status: 'noop' })
    expect(calls.openFile).toEqual([])
    expect(calls.openUrl).toEqual([])
    expect(calls.openExternal).toEqual([])
    expect(toastError).not.toHaveBeenCalled()
  })
})
