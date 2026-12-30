/**
 * POO-450 (U10) — markdown-file-editor.isolated: the WYSIWYG face against a
 * manual clock and a stubbed write bridge, on the REAL Tiptap editor:
 *
 * - open + leave alone never writes (基线 = ser(parse(src))，未编辑不写回);
 * - an edit saves once after the 1s stop-typing debounce and flashes
 *   「已保存」; continuous input merges into ONE write;
 * - ⌘Z stays inside the editor (editor-local undo; the U9 file capture
 *   steps aside for contentEditable); Esc blurs focus (不关宿主);
 * - the one-click source toggle round-trips both ways;
 * - pasting a non-storable construct (HTML table) downgrades to source and
 *   inserts verbatim — the file never receives WYSIWYG-clobbered bytes;
 * - io-error → 「未保存」 → recovery auto-retries (UEE-25);
 * - >512KB mounts source-only with a notice and no toggle;
 * - a captured selection lands in the U8 context ({kind:'text'} anchor);
 * - a guard-failing file downgrades and the downgrade is remembered;
 * - POO-585 (U9): inside a tabbed host the status row portals into the
 *   second row (chips + mode toggle in the outlet, none inline).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/markdown-file-editor.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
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
  Trans: ({ children }: { children?: unknown }) => children ?? null,
}))

// Registered BEFORE any tiptap-reaching module loads: @tiptap/react freezes
// `isSSR` at module-eval time, so happy-dom must own `window` first.
import * as registry from '../fileEditorRegistry'
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import { setFileEditorBridgeForTests, __resetAutoSaveForTests } from '../useAutoSave'
import { setEditLeaseClockForTests } from '../useEditLease'
import { ManualClock, deferred } from './manual-clock'
import type { FileWriteTextInput, FileWriteTextResult } from '@polo-ai/shared/protocol'

const { __resetMarkdownDowngradesForTests, __disposeMarkdownGuardForTests } = await import('../markdown-editability')

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, fireEvent, waitFor } = await import('@testing-library/react')

const PATH = '/tmp/session/notes.md'
const REV1 = '1'.repeat(64)
const REV2 = '2'.repeat(64)
/** The file on disk — a form the guard canonicalizes (trailing newline). */
const FILE_SOURCE = '# Notes\n\nSome **bold** text.\n'
const CANONICAL = '# Notes\n\nSome **bold** text.'

/** The other user's live lease (POL-403 wire shape) the mount read answers. */
const HELD_LEASE_DTO = {
  holderUserId: 'user-a',
  holderDisplayName: '验收企业账号',
  holderDeviceName: 'MacBook Pro',
  acquiredAt: '2026-12-22T04:20:00.000Z',
  expiresAt: '2099-01-01T00:00:00.000Z',
}

interface WriteCall {
  input: FileWriteTextInput
  resolve: (result: FileWriteTextResult) => void
  reject: (error: unknown) => void
}

interface ReadAnswer {
  content: string
  rev: string
  sizeBytes?: number
}

const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function settleWritten(call: WriteCall, rev = REV2): Promise<void> {
  call.resolve({ status: 'written', rev, sizeBytes: 10, historyId: null })
  await settleMicrotasks()
}

interface MountHarness {
  clock: ManualClock
  calls: WriteCall[]
  view: Awaited<ReturnType<typeof render>>
  context: { current: Record<string, unknown> | null }
  handle: { current: { getMarkdown(): string; setMarkdown(text: string): void; undo(): boolean; canUndo(): boolean; focus(): void; blur(): void; selectRange(from: number, to?: number): void } | null }
  face(): HTMLElement | null
  prose(): HTMLElement | null
  textarea(): HTMLTextAreaElement | null
}

async function mountMarkdownFileEditor(options: {
  fileContent?: string
  sizeBytes?: number
  /** D8: mount with a project lease scope whose asset read answers held-by-other. */
  leaseHeldByOther?: boolean
} = {}): Promise<MountHarness> {
  const clock = new ManualClock()
  setFileEditorClockForTests(clock)
  const calls: WriteCall[] = []
  setFileEditorBridgeForTests({
    fileWriteText(input: FileWriteTextInput): Promise<FileWriteTextResult> {
      const { promise, resolve, reject } = deferred<FileWriteTextResult>()
      calls.push({ input, resolve, reject })
      return promise
    },
  })
  const fileContent = options.fileContent ?? FILE_SOURCE
  const sizeBytes = options.sizeBytes ?? Buffer.byteLength(fileContent)
  let answer = { content: fileContent, rev: REV1, sizeBytes }

  const electronApi = {
    fileEdit: async (request: { op: string }): Promise<unknown> => {
      if (request.op === 'describe') {
        return {
          op: 'describe',
          result: {
            realPath: PATH,
            kind: 'text',
            sizeBytes: answer.sizeBytes ?? Buffer.byteLength(answer.content),
            mtimeMs: 0,
            textEditable: true,
            writeScope: 'own',
            rev: answer.rev,
          },
        }
      }
      if (request.op === 'readText') {
        return {
          op: 'readText',
          result: {
            status: 'ok',
            realPath: PATH,
            content: answer.content,
            rev: answer.rev,
            sizeBytes: Buffer.byteLength(answer.content),
            mtimeMs: 0,
            eol: 'lf',
            bom: false,
          },
        }
      }
      throw new Error(`unexpected op ${request.op}`)
    },
    onSessionEvent: (_cb: unknown) => () => {},
    // D8: the project lease scope's non-mutating read answers the OTHER
    // user's live lease; pcEditLease must exist for the lease bridge.
    ...(options.leaseHeldByOther
      ? {
          pcGetAsset: async (): Promise<unknown> => ({ asset: { editLease: HELD_LEASE_DTO } }),
          pcEditLease: async (): Promise<unknown> => ({ status: 'held-by-other', lease: HELD_LEASE_DTO }),
        }
      : {}),
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })

  const { FileEditorHost } = await import('../FileEditorHost')
  const { MarkdownFileEditor } = await import('../MarkdownFileEditor')
  const { useOptionalFileEditorContext } = await import('../FileEditorContext')

  const context: { current: Record<string, unknown> | null } = { current: null }
  const handle: MountHarness['handle'] = { current: null }
  const Probe = createElement(() => {
    context.current = useOptionalFileEditorContext() as unknown as Record<string, unknown> | null
    return null
  })
  const Face = createElement(MarkdownFileEditor, {
    onEditorHandle: (instance: unknown) => {
      handle.current = instance as MountHarness['handle']['current']
    },
  })

  const view = render(
    createElement(
      FileEditorHost,
      {
        options: {
          realPath: PATH,
          fileName: 'notes.md',
          format: 'markdown' as const,
          ...(options.leaseHeldByOther
            ? { project: { productSpaceId: 'ps1', projectId: 'p1', assetId: 'a1' }, workspaceId: 'ws1' }
            : {}),
        },
      },
      Probe,
      Face,
    ),
  )
  // The host's describe→readText chain + the face's guard→seed (sync).
  await act(async () => { await settleMicrotasks() })
  await act(async () => { await settleMicrotasks() })

  return {
    clock,
    calls,
    view,
    context,
    handle,
    face: () => view.container.querySelector('[data-testid="markdown-file-editor"]'),
    prose: () => view.container.querySelector('.tiptap-prose'),
    textarea: () => view.container.querySelector('[data-testid="markdown-source-editor"]'),
  }
}

beforeEach(() => {
  __resetAutoSaveForTests()
  __resetMarkdownDowngradesForTests()
})

afterEach(() => {
  cleanup()
  __resetAutoSaveForTests()
  __resetMarkdownDowngradesForTests()
  __disposeMarkdownGuardForTests()
  setFileEditorClockForTests(null)
  setFileEditorBridgeForTests(null)
  setEditLeaseClockForTests(null)
})

describe('POO-450 U10 markdown face: open, save, merge', () => {
  it('opens WYSIWYG, canonicalizes the baseline, and never writes an untouched file', async () => {
    const h = await mountMarkdownFileEditor()
    expect(h.face()).not.toBeNull()
    expect(h.textarea()).toBeNull()

    // 基线 = 载入时的 ser(parse(src)) — the trailing newline was the
    // canonicalization; nothing else moved.
    expect((h.context.current?.getContent as (() => string | null) | undefined)?.()).toBe(CANONICAL)
    expect(registry.getWrittenBaseline(PATH)?.content).toBe(CANONICAL)

    h.clock.advance(10_000)
    await settleMicrotasks()
    expect(h.calls.length).toBe(0)
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
  })

  it('writes once after the 1s stop-typing debounce and flashes 「已保存」 for 3s', async () => {
    const h = await mountMarkdownFileEditor()
    const edited = '# Notes\n\nSome **bold** text. And more.\n'

    await act(async () => {
      h.handle.current?.setMarkdown(edited)
    })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('dirty')
    expect(h.calls.length).toBe(0)

    await act(async () => { h.clock.advance(999); await settleMicrotasks() })
    expect(h.calls.length).toBe(0)
    await act(async () => { h.clock.advance(1); await settleMicrotasks() })
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.input.content).toBe(edited.slice(0, -1)) // serialized markdown has no trailing newline
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('saving')

    await act(async () => { await settleWritten(h.calls[0]!) })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(true)
    const chip = h.view.container.querySelector('[data-testid="file-editor-save-status"]')
    expect(chip?.getAttribute('data-save-state')).toBe('saved')

    await act(async () => { h.clock.advance(3000); await settleMicrotasks() })
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(false)
    expect(h.view.container.querySelector('[data-testid="file-editor-save-status"]')).toBeNull()
  })

  it('merges continuous input into ONE write', async () => {
    const h = await mountMarkdownFileEditor()

    await act(async () => { h.handle.current?.setMarkdown('# Notes\n\nedit one\n') })
    h.clock.advance(600)
    await act(async () => { h.handle.current?.setMarkdown('# Notes\n\nedit one and two\n') })
    h.clock.advance(600)
    expect(h.calls.length).toBe(0)
    h.clock.advance(400)
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.input.content).toBe('# Notes\n\nedit one and two')
    await act(async () => { await settleWritten(h.calls[0]!) })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
  })
})

describe('POO-450 U10 markdown face: undo, Esc, modes', () => {
  it('⌘Z stays INSIDE the editor — one transaction reverts, no file write', async () => {
    const h = await mountMarkdownFileEditor()
    const prose = h.prose()!
    await act(async () => {
      h.handle.current?.setMarkdown('# Notes\n\nSome **bold** text. Appended.\n')
    })
    expect(h.handle.current?.canUndo()).toBe(true)
    expect(h.calls.length).toBe(0)

    const event = new KeyboardEvent('keydown', { key: 'z', metaKey: true, bubbles: true, cancelable: true })
    await act(async () => {
      prose.dispatchEvent(event)
      await settleMicrotasks()
    })
    // The editor's own undo rolled the document back to the seed content.
    expect(h.handle.current?.getMarkdown()).toBe(CANONICAL)
    expect(h.calls.length).toBe(0)
    h.clock.advance(5000)
    expect(h.calls.length).toBe(0)
  })

  it('Esc blurs the editor focus and does NOT close the host', async () => {
    const h = await mountMarkdownFileEditor()
    const face = h.face()!
    await act(async () => { h.handle.current?.focus() })
    expect(document.activeElement).not.toBe(document.body)

    await act(async () => {
      fireEvent.keyDown(h.prose()!, { key: 'Escape' })
    })
    const active = document.activeElement
    expect(active === document.body || !face.contains(active)).toBe(true)
    // The host is still mounted — the face and the probe both live.
    expect(h.context.current).not.toBeNull()
    expect(h.face()).not.toBeNull()
  })

  it('one-click source toggle round-trips both ways (内容双向一致)', async () => {
    const h = await mountMarkdownFileEditor()

    // WYSIWYG → source: the textarea shows the editor truth.
    await act(async () => {
      fireEvent.click(h.view.container.querySelector('[data-testid="markdown-mode-source"]')!)
    })
    const area = h.textarea()
    expect(area?.value).toBe(CANONICAL)

    // Source edit → autosave content is the literal source text.
    await act(async () => {
      fireEvent.change(area!, { target: { value: '# Notes\n\nEdited in source.\n' } })
    })
    h.clock.advance(1000)
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.input.content).toBe('# Notes\n\nEdited in source.\n')
    await act(async () => { await settleWritten(h.calls[0]!) })

    // Source → WYSIWYG: the editor parses the (stable) source back — same words.
    await act(async () => {
      fireEvent.click(h.view.container.querySelector('[data-testid="markdown-mode-wysiwyg"]')!)
    })
    expect(h.textarea()).toBeNull()
    expect(h.handle.current?.getMarkdown()).toContain('Edited in source.')
    expect(h.prose()?.textContent).toContain('Edited in source.')
  })

  it('POO-585 SBH-13: clicking WYSIWYG while ALREADY in WYSIWYG never wipes the face (no stale-sourceDraft reseed, no empty save)', async () => {
    // SBH-13 首跑实录: loaded → immediately clicking the (already pressed)
    // WYSIWYG toggle re-seeded from the stale initial '' sourceDraft — the
    // guard passes for empty, so the face remounted as an EMPTY document.
    const h = await mountMarkdownFileEditor()
    // The load seed mounted WYSIWYG; the source face never ran.
    expect(h.textarea()).toBeNull()
    expect(h.prose()?.textContent).toContain('bold')

    await act(async () => {
      fireEvent.click(h.view.container.querySelector('[data-testid="markdown-mode-wysiwyg"]')!)
    })
    // The face keeps the loaded document — no empty remount (old code: '').
    expect(h.textarea()).toBeNull()
    expect(h.handle.current?.getMarkdown()).toBe(CANONICAL)
    expect(h.prose()?.textContent).toContain('bold')

    // The autosave pipeline never saw the wipe: the registry holds no empty
    // pending content and the stop-typing debounce expires without a write…
    expect(registry.getPendingContent(PATH)).toBeNull()
    await act(async () => { h.clock.advance(10_000); await settleMicrotasks() })
    expect(h.calls.length).toBe(0)
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    // …and a real edit after the redundant click still persists the FULL
    // document (the old bug built the next save on the emptied face).
    await act(async () => { h.handle.current?.setMarkdown('# Notes\n\nSome **bold** text. And more.\n') })
    await act(async () => { h.clock.advance(1000); await settleMicrotasks() })
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]!.input.content).toBe('# Notes\n\nSome **bold** text. And more.')
    await act(async () => { await settleWritten(h.calls[0]!) })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
  })

  it('R3 #4: a SOURCE-mode save flashes 「已保存」 — the baseline watch no longer judges the settled baseline external', async () => {
    const h = await mountMarkdownFileEditor()
    await act(async () => {
      fireEvent.click(h.view.container.querySelector('[data-testid="markdown-mode-source"]')!)
    })
    const edited = '# Notes\n\nEdited in source.\n'
    await act(async () => {
      fireEvent.change(h.textarea()!, { target: { value: edited } })
    })
    h.clock.advance(1000)
    expect(h.calls.length).toBe(1)
    await act(async () => { await settleWritten(h.calls[0]!) })

    // The regression: onSourceChange did not advance lastGoodRef, so the
    // settled baseline ALWAYS differed from it — the watch treated every
    // source save as an external change, resynced (clearing the flash) and
    // re-seeded the textarea. Now the save shows 「已保存」.
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(true)
    const chip = h.view.container.querySelector('[data-testid="file-editor-save-status"]')
    expect(chip?.getAttribute('data-save-state')).toBe('saved')
    // The textarea keeps the user's text — no re-seed jitter.
    expect(h.textarea()?.value).toBe(edited)
  })

  it('pasting an HTML table downgrades to source and inserts verbatim (文件不被改坏)', async () => {
    const h = await mountMarkdownFileEditor()
    const rawTable = '<table><tr><td>cell A</td><td>cell B</td></tr></table>'

    await act(async () => {
      fireEvent.paste(h.prose()!, {
        clipboardData: {
          files: [],
          getData: () => rawTable,
        },
      })
      await settleMicrotasks()
    })

    // The face switched to source with the RAW text inserted as-is.
    const area = h.textarea()
    expect(area).not.toBeNull()
    expect(area?.value).toContain(rawTable)
    // No escaping/round-trip damage: the WYSIWYG canonical form never passed
    // through setContent.
    expect(area?.value).not.toContain('&lt;')

    // Autosave persists the verbatim source — the file keeps the paste.
    h.clock.advance(1000)
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.input.content).toContain(rawTable)
    await act(async () => { await settleWritten(h.calls[0]!) })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
  })

  it('P2: pasting a non-storable construct inserts at the CARET, not the file end', async () => {
    const h = await mountMarkdownFileEditor()
    const rawTable = '<table><tr><td>cell A</td><td>cell B</td></tr></table>'
    // Caret at the START of paragraph 2 (「Some **bold** text.」) — a real
    // ProseMirror selection, mapped through the serialized source.
    await act(async () => { h.handle.current?.selectRange(9, 9) })
    await act(async () => {
      fireEvent.paste(h.prose()!, {
        clipboardData: { files: [], getData: () => rawTable },
      })
      await settleMicrotasks()
    })
    const area = h.textarea()
    expect(area).not.toBeNull()
    // The paste landed AT the caret (inside paragraph 2 — the mapped source
    // offset), NOT appended after the last paragraph (the old behavior).
    const value = area?.value ?? ''
    expect(value.startsWith('# Notes\n\nS')).toBe(true)
    expect(value.endsWith('ome **bold** text.')).toBe(true)
    expect(value.endsWith(rawTable)).toBe(false)
    expect(value).toContain(rawTable)
    expect(value.length).toBe(CANONICAL.length + rawTable.length)
    // The file keeps the verbatim insertion.
    h.clock.advance(1000)
    expect(h.calls[0]?.input.content).toBe(value)
    await act(async () => { await settleWritten(h.calls[0]!) })
  })

  it('a guard-failing FILE opens in source mode with the notice, and the downgrade is remembered', async () => {
    const tableFile = '| a | b |\n| --- | --- |\n| 1 | 2 |\n'
    const h = await mountMarkdownFileEditor({ fileContent: tableFile })
    expect(h.textarea()).not.toBeNull()
    expect(h.textarea()?.value).toBe(tableFile)
    expect(h.view.container.querySelector('[data-testid="markdown-guard-notice"]')?.textContent).toBe(
      'fileEditor.md.guardDowngraded',
    )
    expect(h.view.container.querySelector('[data-testid="format-strip"]')).toBeNull()
    await h.view.unmount()

    // Second mount — 该文件记住降级: straight into source, no re-guard flash.
    const h2 = await mountMarkdownFileEditor({ fileContent: tableFile })
    expect(h2.textarea()).not.toBeNull()
    expect(h2.view.container.querySelector('[data-testid="markdown-guard-notice"]')).toBeNull()
    h2.clock.advance(5000)
    expect(h2.calls.length).toBe(0)
  })
})

describe('POO-450 U10 markdown face: failure recovery, formats, selection, size', () => {
  it('io-error → 「未保存」, recovery auto-retries and lands 「已保存」 (UEE-25)', async () => {
    const h = await mountMarkdownFileEditor()
    await act(async () => { h.handle.current?.setMarkdown('# Notes\n\nretry me\n') })
    h.clock.advance(1000)
    expect(h.calls.length).toBe(1)

    await act(async () => { h.calls[0]!.reject(new Error('EACCES')) })
    await settleMicrotasks()
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('failed')
    expect(registry.getSnapshot(PATH)?.failure?.kind).toBe('io-error')
    expect(h.view.container.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state')).toBe('unsaved')
    // Content kept in the editor.
    expect(h.handle.current?.getMarkdown()).toContain('retry me')

    // Backoff 1s → the retry write carries the same content.
    h.clock.advance(1000)
    expect(h.calls.length).toBe(2)
    expect(h.calls[1]?.input.content).toBe('# Notes\n\nretry me')
    await act(async () => { await settleWritten(h.calls[1]!) })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(h.view.container.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state')).toBe('saved')
  })

  it('POO-585 U9: inside a tabbed host the status row portals into the second row', async () => {
    const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('@polo-ai/ui')
    const registry = createViewerChromeRegistry()
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    const calls: WriteCall[] = []
    setFileEditorBridgeForTests({
      fileWriteText(input: FileWriteTextInput): Promise<FileWriteTextResult> {
        const { promise, resolve } = deferred<FileWriteTextResult>()
        calls.push({ input, resolve, reject: () => {} })
        return promise
      },
    })
    const electronApi = {
      fileEdit: async (request: { op: string }): Promise<unknown> => {
        if (request.op === 'describe') {
          return {
            op: 'describe',
            result: { realPath: PATH, kind: 'text', sizeBytes: Buffer.byteLength(FILE_SOURCE), mtimeMs: 0, textEditable: true, writeScope: 'own', rev: REV1 },
          }
        }
        if (request.op === 'readText') {
          return {
            op: 'readText',
            result: { status: 'ok', realPath: PATH, content: FILE_SOURCE, rev: REV1, sizeBytes: Buffer.byteLength(FILE_SOURCE), mtimeMs: 0, eol: 'lf', bom: false },
          }
        }
        throw new Error(`unexpected op ${request.op}`)
      },
      onSessionEvent: (_cb: unknown) => () => {},
    }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })

    const { FileEditorHost } = await import('../FileEditorHost')
    const { MarkdownFileEditor } = await import('../MarkdownFileEditor')
    const view = render(
      createElement(
        ViewerChromeProvider,
        {
          registry,
          children: [
            createElement(ViewerChromeOutlet, { registry }),
            createElement(
              FileEditorHost,
              { options: { realPath: PATH, fileName: 'notes.md', format: 'markdown' as const } },
              createElement(MarkdownFileEditor),
            ),
          ],
        },
      ),
    )
    for (let i = 0; i < 6; i++) await act(async () => { await settleMicrotasks() })

    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')!
    expect(outlet).not.toBeNull()
    // The chips and the mode toggle LIVE in the outlet…
    expect(outlet.querySelector('[data-testid="markdown-mode-wysiwyg"]')).not.toBeNull()
    expect(outlet.querySelector('[data-testid="markdown-mode-source"]')).not.toBeNull()
    // …and nothing of the status row renders inside the FACE (the outlet is
    // a sibling of the face within the same render container).
    const faceEl = view.container.querySelector('[data-testid="markdown-file-editor"]')!
    expect(faceEl.querySelector('[data-testid="markdown-mode-wysiwyg"]')).toBeNull()
    expect(faceEl.querySelector('[data-testid="markdown-mode-source"]')).toBeNull()
    expect(faceEl.querySelector('[data-testid="format-strip"]')).toBeNull()
    // The ProseMirror face still mounted.
    expect(view.container.querySelector('.tiptap-prose')).not.toBeNull()
    // The ladder's icon form (stage 4) strips the toggle's text labels.
    await act(async () => { registry.setLayout({ showSource: false, showToggles: false, showPageTotal: false, zoomForm: 'mini', markerForm: 'compact', editToggleForm: 'icon', showSaveStatus: false, syncChipCompact: true }) })
    expect(outlet.querySelector('[data-testid="markdown-mode-wysiwyg"]')?.textContent).not.toContain('fileEditor.md.modeWysiwyg')
    expect(outlet.querySelector('[data-testid="markdown-mode-source"]')?.textContent).not.toContain('fileEditor.md.modeSource')

    view.unmount()
  })

  it('captures a selection into the U8 context as {kind:text, line, col}', async () => {
    const h = await mountMarkdownFileEditor()
    await act(async () => { h.handle.current?.selectRange(18, 22) }) // "text"
    const selection = h.context.current?.currentSelection as {
      anchor: { kind: string; line: number; col: number }
      text: string
      format: string
      realPath: string
      locate: { line?: number }
    } | null
    expect(selection).not.toBeNull()
    expect(selection?.anchor.kind).toBe('text')
    expect(selection?.anchor.line).toBe(2)
    expect(selection?.anchor.col).toBe(11)
    expect(selection?.text).toBe('text')
    expect(selection?.format).toBe('markdown')
    expect(selection?.realPath).toBe(PATH)
    expect(selection?.locate.line).toBe(2)

    // Collapse → the selection clears.
    await act(async () => { h.handle.current?.selectRange(18, 18) })
    expect(h.context.current?.currentSelection).toBeNull()
  })

  it('>512KB mounts source-only with a notice and no toggle (能力矩阵)', async () => {
    const big = `# Big\n\n${'x'.repeat(513 * 1024)}\n`
    const h = await mountMarkdownFileEditor({ fileContent: big })
    expect(h.textarea()).not.toBeNull()
    expect(h.view.container.querySelector('[data-testid="markdown-guard-notice"]')?.textContent).toBe(
      'fileEditor.md.sourceOnlySize',
    )
    expect(h.view.container.querySelector('[data-testid="markdown-mode-source"]')).toBeNull()
    expect(h.view.container.querySelector('[data-testid="markdown-mode-wysiwyg"]')).toBeNull()
    expect(h.view.container.querySelector('[data-testid="format-strip"]')).toBeNull()

    // Source edits still autosave on the same pipeline.
    await act(async () => {
      fireEvent.change(h.textarea()!, { target: { value: `${big}extra` } })
    })
    h.clock.advance(1000)
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.input.content.endsWith('extra')).toBe(true)
  })

  it('a stable source file keeps autosaving after the toggle dance', async () => {
    const h = await mountMarkdownFileEditor()
    await act(async () => {
      fireEvent.click(h.view.container.querySelector('[data-testid="markdown-mode-source"]')!)
    })
    await act(async () => {
      fireEvent.click(h.view.container.querySelector('[data-testid="markdown-mode-wysiwyg"]')!)
    })
    h.clock.advance(5000)
    // Toggling alone (no edit) never writes.
    expect(h.calls.length).toBe(0)
  })

  it('an external disk change (contentRevision) re-seeds the WYSIWYG face', async () => {
    const h = await mountMarkdownFileEditor()
    expect(h.prose()?.textContent).toContain('bold')

    // An assistant edit landed on disk (U6/U9 path): new content + rev bump.
    ;(window as unknown as { electronAPI: { fileEdit: (request: { op: string }) => Promise<unknown> } }).electronAPI.fileEdit = async (request) => {
      if (request.op === 'readText') {
        return {
          op: 'readText',
          result: { status: 'ok', realPath: PATH, content: '# Notes\n\nAssistant rewrote this.\n', rev: REV2, sizeBytes: 30, mtimeMs: 0, eol: 'lf', bom: false },
        }
      }
      throw new Error(`unexpected op ${request.op}`)
    }
    await act(async () => {
      registry.bumpContentRevision(PATH)
      await settleMicrotasks()
    })
    await act(async () => { await settleMicrotasks() })
    expect(h.prose()?.textContent).toContain('Assistant rewrote this.')
    // The re-seeded face canonicalizes the new baseline too (ser∘parse) — an
    // untouched re-synced file still never writes back.
    expect(registry.getWrittenBaseline(PATH)?.content).toBe('# Notes\n\nAssistant rewrote this.')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
    h.clock.advance(5000)
    expect(h.calls.length).toBe(0)
  })
})

describe('POO-450 review P1-8: the face re-seeds from the remount resync', () => {
  it('a face mounted on a stale registry baseline re-seeds from the resynced disk content', async () => {
    // The registry holds the PRE-close state (页签卸载不丢状态); the disk
    // moved while the tab was closed (an applied assistant edit).
    registry.register(PATH)
    registry.markLoaded(PATH, { content: '# stale\n', rev: REV1, eol: 'lf', bom: false, describe: null })
    const answer = { content: '# fresh from assistant\n', rev: 'f'.repeat(64) }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      fileEdit: async (request: { op: string }): Promise<unknown> => {
        if (request.op === 'describe') {
          return { op: 'describe', result: { realPath: PATH, kind: 'text', sizeBytes: Buffer.byteLength(answer.content), mtimeMs: 0, textEditable: true, writeScope: 'own', rev: answer.rev } }
        }
        if (request.op === 'readText') {
          return { op: 'readText', result: { status: 'ok', realPath: PATH, content: answer.content, rev: answer.rev, sizeBytes: Buffer.byteLength(answer.content), mtimeMs: 0, eol: 'lf', bom: false } }
        }
        throw new Error(`unexpected op ${request.op}`)
      },
      onSessionEvent: (_cb: unknown) => () => {},
    } })

    const { FileEditorHost } = await import('../FileEditorHost')
    const { MarkdownFileEditor } = await import('../MarkdownFileEditor')
    const view = render(
      createElement(
        FileEditorHost,
        { options: { realPath: PATH, fileName: 'notes.md', format: 'markdown' as const } },
        createElement(MarkdownFileEditor, null),
      ),
    )
    await act(async () => { await settleMicrotasks() })
    await act(async () => { await settleMicrotasks() })

    // The useFileEditor remount resync compared the revs, re-read the disk
    // and refreshed the baseline — the face re-seeds from it (the WYSIWYG
    // prose shows the NEW heading, not the stale one). The re-seed rebases
    // the baseline onto the guard's canonical form (trailing newline drops).
    expect(registry.getWrittenBaseline(PATH)?.content).toBe(answer.content.replace(/\n$/, ''))
    expect(registry.getWrittenBaseline(PATH)?.rev).toBe(answer.rev)
    await act(async () => { await settleMicrotasks() })
    console.error('DEBUG face:', view.container.querySelector('[data-testid="markdown-file-editor"]')?.getAttribute('data-face'), 'prose:', view.container.querySelector('.tiptap-prose')?.textContent, 'snapshot unwritten:', registry.getSnapshot(PATH)?.hasUnwrittenChanges, 'rev:', registry.getSnapshot(PATH)?.lastWrittenRev?.slice(0, 4))
    await waitFor(() => {
      expect(view.container.querySelector('.tiptap-prose')?.textContent).toContain('fresh from assistant')
    })
    // An untouched re-seeded face never writes back.
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
    view.unmount()
  })
})

describe('POO-450 D8 (staging): the lease-held markdown face stays the capture surface', () => {
  it('mounts the read-only WYSIWYG face under held-by-other and still captures selections (指着说)', async () => {
    setEditLeaseClockForTests(new ManualClock())
    const h = await mountMarkdownFileEditor({ leaseHeldByOther: true })

    // The capability verdict — direct edit closed by the lease, capture and
    // point-and-say untouched (the lease only ever gated direct edit).
    expect(h.context.current?.policy).toMatchObject({
      directEdit: false,
      directEditMode: 'none',
      selectionAllowed: true,
      pointAndSay: true,
    })
    // The lease the mount read answered: held-by-other with the holder name
    // (the 「XX 正在编辑」 banner rides this state).
    const lease = h.context.current?.lease as { state: { phase: string; holderName: string | null } }
    expect(lease.state.phase).toBe('held-by-other')
    expect(lease.state.holderName).toBe('验收企业账号')

    // The EDITOR face mounted (not the bare <Markdown> viewer) — read-only
    // Tiptap: prose rendered, not editable, no source textarea.
    expect(h.face()).not.toBeNull()
    expect(h.prose()).not.toBeNull()
    expect(h.prose()?.getAttribute('contenteditable')).toBe('false')
    expect(h.textarea()).toBeNull()

    // 指着说: a selection on the read-only prose lands in the U8 context —
    // the mini input renders from it and sends with it.
    await act(async () => { h.handle.current?.selectRange(18, 22) })
    const selection = h.context.current?.currentSelection as { text: string; format: string } | null
    expect(selection).not.toBeNull()
    expect(selection?.text).toBe('text')
    expect(selection?.format).toBe('markdown')

    // Collapsing clears it.
    await act(async () => { h.handle.current?.selectRange(18, 18) })
    expect(h.context.current?.currentSelection).toBeNull()
  })

  it('the read-only SOURCE face (guard-downgraded + held-by-other) stays readOnly (NOT disabled) and still captures source selections (D8 review)', async () => {
    setEditLeaseClockForTests(new ManualClock())
    // A guard-failing table (→ the source phase at mount) + a held lease
    // (→ directEdit closed): the one realizable read-only SOURCE state —
    // the textarea renders, the policy closes only direct edit (capture
    // stays allowed; a >512KB+lease mount instead lands the read-only
    // WYSIWYG face, directEditMode 'none').
    const tableFile = '| a | b |\n| --- | --- |\n| 1 | 2 |\n'
    const h = await mountMarkdownFileEditor({ fileContent: tableFile, leaseHeldByOther: true })

    expect(h.textarea()).not.toBeNull()
    expect(h.view.container.querySelector('[data-testid="markdown-guard-notice"]')?.textContent).toBe(
      'fileEditor.md.guardDowngraded',
    )

    // D8 review: `readOnly`, NOT `disabled` — a disabled control never
    // dispatches select events, so the read-only capture state had NO
    // selection capture (指着说 dead in the source phase).
    const area = h.textarea()!
    expect(area.readOnly).toBe(true)
    expect(area.disabled).toBe(false)

    // A selection in the read-only source textarea lands in the U8 context
    // ('| a | b |…' — "b" of the header row at offsets 6..7: line 1, col 7).
    await act(async () => {
      area.setSelectionRange(6, 7)
      fireEvent.select(area)
    })
    const selection = h.context.current?.currentSelection as {
      anchor: { kind: string; line: number; col: number }
      text: string
      format: string
    } | null
    expect(selection).not.toBeNull()
    expect(selection?.text).toBe('b')
    expect(selection?.anchor.kind).toBe('text')
    expect(selection?.anchor.line).toBe(1)
    expect(selection?.anchor.col).toBe(7)
    expect(selection?.format).toBe('markdown')

    // Collapse → clear.
    await act(async () => {
      area.setSelectionRange(6, 6)
      fireEvent.select(area)
    })
    expect(h.context.current?.currentSelection).toBeNull()
  })
})
