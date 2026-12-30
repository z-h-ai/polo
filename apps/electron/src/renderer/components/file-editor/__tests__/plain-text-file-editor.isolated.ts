/**
 * POO-450 (U10) — plain-text-file-editor.isolated: the plain text face on the
 * SAME autosave pipeline (txt/json/csv/code): open → edit → 1s debounce →
 * one write → 「已保存」; Tab indents without losing focus; Esc blurs; a
 * selection lands in the U8 context in 1-based SOURCE coordinates; io-error
 * shows 「未保存」 and recovers; NO format strip ever renders (裁决 1: plain
 * text stores no formatting); an external disk change (contentRevision)
 * re-syncs the face.
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/plain-text-file-editor.isolated.ts`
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

import * as registry from '../fileEditorRegistry'
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import { setFileEditorBridgeForTests, __resetAutoSaveForTests } from '../useAutoSave'
import { ManualClock, deferred } from './manual-clock'
import type { FileWriteTextInput, FileWriteTextResult } from '@polo-ai/shared/protocol'

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, fireEvent } = await import('@testing-library/react')

const PATH = '/tmp/session/data.json'
const REV1 = '1'.repeat(64)
const REV2 = '2'.repeat(64)
const FILE_SOURCE = '{"name": "demo"}\n'

interface WriteCall {
  input: FileWriteTextInput
  resolve: (result: FileWriteTextResult) => void
  reject: (error: unknown) => void
}

const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

async function settleWritten(call: WriteCall, rev = REV2): Promise<void> {
  call.resolve({ status: 'written', rev, sizeBytes: 10, historyId: null })
  await settleMicrotasks()
}

async function mountPlainTextFileEditor(): Promise<{
  clock: ManualClock
  calls: WriteCall[]
  view: Awaited<ReturnType<typeof render>>
  context: { current: Record<string, unknown> | null }
  area(): HTMLTextAreaElement | null
}> {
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
  const electronApi = {
    fileEdit: async (request: { op: string }): Promise<unknown> => {
      if (request.op === 'describe') {
        return {
          op: 'describe',
          result: { realPath: PATH, kind: 'text', sizeBytes: FILE_SOURCE.length, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: REV1 },
        }
      }
      if (request.op === 'readText') {
        return {
          op: 'readText',
          result: { status: 'ok', realPath: PATH, content: FILE_SOURCE, rev: REV1, sizeBytes: FILE_SOURCE.length, mtimeMs: 0, eol: 'lf', bom: false },
        }
      }
      throw new Error(`unexpected op ${request.op}`)
    },
    onSessionEvent: (_cb: unknown) => () => {},
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })

  const { FileEditorHost } = await import('../FileEditorHost')
  const { PlainTextFileEditor } = await import('../PlainTextFileEditor')
  const { useOptionalFileEditorContext } = await import('../FileEditorContext')

  const context: { current: Record<string, unknown> | null } = { current: null }
  const Probe = createElement(() => {
    context.current = useOptionalFileEditorContext() as unknown as Record<string, unknown> | null
    return null
  })
  const view = render(
    createElement(
      FileEditorHost,
      { options: { realPath: PATH, fileName: 'data.json', format: 'text' as const } },
      Probe,
      createElement(PlainTextFileEditor, { onClose: () => {}, filePath: PATH }),
    ),
  )
  await act(async () => { await settleMicrotasks() })
  await act(async () => { await settleMicrotasks() })
  return {
    clock,
    calls,
    view,
    context,
    area: () => view.container.querySelector('[data-testid="plain-text-editor-area"]'),
  }
}

beforeEach(() => {
  __resetAutoSaveForTests()
})

afterEach(() => {
  cleanup()
  __resetAutoSaveForTests()
  setFileEditorClockForTests(null)
  setFileEditorBridgeForTests(null)
})

describe('POO-450 U10 plain text face', () => {
  it('opens with the loaded content and saves an edit once after 1s', async () => {
    const h = await mountPlainTextFileEditor()
    const area = h.area()
    expect(area?.value).toBe(FILE_SOURCE)
    // 裁决 1: no format strip on the text/code family.
    expect(h.view.container.querySelector('[data-testid="format-strip"]')).toBeNull()

    await act(async () => {
      fireEvent.change(area!, { target: { value: '{"name": "edited"}\n' } })
    })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('dirty')

    await act(async () => { h.clock.advance(1000); await settleMicrotasks() })
    expect(h.calls.length).toBe(1)
    expect(h.calls[0]?.input.content).toBe('{"name": "edited"}\n')

    await act(async () => { await settleWritten(h.calls[0]!) })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(h.view.container.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state')).toBe('saved')
  })

  it('Tab indents in place and keeps the focus', async () => {
    const h = await mountPlainTextFileEditor()
    const area = h.area()!
    await act(async () => {
      area.focus()
      area.setSelectionRange(0, 0) // caret to the top (happy-dom defaults to the end)
    })
    expect(document.activeElement).toBe(area)

    await act(async () => {
      fireEvent.keyDown(area, { key: 'Tab', preventDefault: () => {} })
      await settleMicrotasks()
    })
    expect(area.value.startsWith('\t')).toBe(true)
    expect(area.value).toContain('"name": "demo"') // the original content survived
    expect(document.activeElement).toBe(area) // focus never left the textarea
  })

  it('Esc blurs the textarea (退出编辑，不关宿主)', async () => {
    const h = await mountPlainTextFileEditor()
    const area = h.area()!
    await act(async () => { area.focus() })
    expect(document.activeElement).toBe(area)

    await act(async () => {
      fireEvent.keyDown(area, { key: 'Escape' })
    })
    expect(document.activeElement).not.toBe(area)
    expect(h.area()).not.toBeNull() // the face is still mounted
  })

  it('a selection lands in the U8 context with source line/col', async () => {
    const h = await mountPlainTextFileEditor()
    const area = h.area()!
    // '{"name": "demo"}\n' — select "demo" (offsets 10..14): line 1, col 11.
    await act(async () => {
      area.setSelectionRange(10, 14)
      fireEvent.select(area)
    })
    const selection = h.context.current?.currentSelection as {
      anchor: { kind: string; line: number; col: number }
      text: string
      format: string
    } | null
    expect(selection).not.toBeNull()
    expect(selection?.anchor.kind).toBe('text')
    expect(selection?.anchor.line).toBe(1)
    expect(selection?.anchor.col).toBe(11)
    expect(selection?.text).toBe('demo')
    expect(selection?.format).toBe('text')

    // Collapse → clear.
    await act(async () => {
      area.setSelectionRange(10, 10)
      fireEvent.select(area)
    })
    expect(h.context.current?.currentSelection).toBeNull()
  })

  it('io-error → 「未保存」 → recovery auto-retries', async () => {
    const h = await mountPlainTextFileEditor()
    await act(async () => {
      fireEvent.change(h.area()!, { target: { value: '{"x": 1}\n' } })
    })
    await act(async () => { h.clock.advance(1000); await settleMicrotasks() })
    expect(h.calls.length).toBe(1)

    await act(async () => { h.calls[0]!.reject(new Error('EACCES')) })
    await settleMicrotasks()
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('failed')
    expect(h.view.container.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state')).toBe('unsaved')
    expect(h.area()?.value).toBe('{"x": 1}\n') // content kept

    await act(async () => { h.clock.advance(1000); await settleMicrotasks() })
    expect(h.calls.length).toBe(2)
    expect(h.calls[1]?.input.content).toBe('{"x": 1}\n')
    await act(async () => { await settleWritten(h.calls[1]!) })
    expect(h.view.container.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state')).toBe('saved')
  })

  it('an external disk change (contentRevision) re-syncs the textarea', async () => {
    const h = await mountPlainTextFileEditor()
    expect(h.area()?.value).toBe(FILE_SOURCE)

    // An assistant edit landed on disk (U6/U9 path): rev bumped, contentRevision up.
    registry.bumpContentRevision(PATH)
    ;(window as unknown as { electronAPI: { fileEdit: (request: { op: string }) => Promise<unknown> } }).electronAPI.fileEdit = async (request) => {
      if (request.op === 'readText') {
        return {
          op: 'readText',
          result: { status: 'ok', realPath: PATH, content: '{"name": "assistant"}\n', rev: REV2, sizeBytes: 20, mtimeMs: 0, eol: 'lf', bom: false },
        }
      }
      throw new Error(`unexpected op ${request.op}`)
    }
    await act(async () => { await settleMicrotasks() })
    await act(async () => { await settleMicrotasks() })
    expect(h.area()?.value).toBe('{"name": "assistant"}\n')
    expect(registry.getSnapshot(PATH)?.hasUnwrittenChanges).toBe(false)
  })
})

describe('POO-585 U9 plain text face: the tabbed host second row', () => {
  it('portals the chips into the outlet and publishes editChips-only caps', async () => {
    const { createViewerChromeRegistry, ViewerChromeProvider, ViewerChromeOutlet } = await import('@polo-ai/ui')
    const registryHandle = createViewerChromeRegistry()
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
    const electronApi = {
      fileEdit: async (request: { op: string }): Promise<unknown> => {
        if (request.op === 'describe') {
          return {
            op: 'describe',
            result: { realPath: PATH, kind: 'text', sizeBytes: FILE_SOURCE.length, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: REV1 },
          }
        }
        if (request.op === 'readText') {
          return {
            op: 'readText',
            result: { status: 'ok', realPath: PATH, content: FILE_SOURCE, rev: REV1, sizeBytes: FILE_SOURCE.length, mtimeMs: 0, eol: 'lf', bom: false },
          }
        }
        throw new Error(`unexpected op ${request.op}`)
      },
      onSessionEvent: (_cb: unknown) => () => {},
    }
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })

    const { FileEditorHost } = await import('../FileEditorHost')
    const { PlainTextFileEditor } = await import('../PlainTextFileEditor')
    const view = render(
      createElement(
        ViewerChromeProvider,
        {
          registry: registryHandle,
          children: [
            createElement(ViewerChromeOutlet, { registry: registryHandle }),
            createElement(
              FileEditorHost,
              { options: { realPath: PATH, fileName: 'data.json', format: 'text' as const } },
              createElement(PlainTextFileEditor, { onClose: () => {}, filePath: PATH }),
            ),
          ],
        },
      ),
    )
    await act(async () => { await settleMicrotasks() })
    await act(async () => { await settleMicrotasks() })

    // The face publishes the plain-text caps: chips yes, no mode toggle.
    expect(registryHandle.getCaps()).toEqual({
      marker: false,
      toggleCount: 0,
      toggleLabeled: false,
      pageNav: false,
      zoom: false,
      editChips: true,
      editToggle: false,
    })

    // An edit → write settle → the saved flash chip appears INSIDE the
    // outlet (nowhere inline — the own header is suppressed in chrome mode).
    await act(async () => {
      fireEvent.change(view.container.querySelector('[data-testid="plain-text-editor-area"]')!, { target: { value: '{"name": "edited"}\n' } })
    })
    await act(async () => { clock.advance(1000); await settleMicrotasks() })
    await act(async () => { await settleWritten(calls[0]!) })
    const outlet = document.querySelector('[data-testid="browser-area-row2-controls"]')!
    expect(outlet).not.toBeNull()
    expect(outlet.querySelector('[data-testid="file-editor-save-status"]')?.getAttribute('data-save-state')).toBe('saved')
    // Nowhere inside the FACE subtree (the outlet is a sibling of it).
    const faceEl = view.container.querySelector('[data-testid="plain-text-file-editor"]')!
    expect(faceEl.querySelector('[data-testid="file-editor-save-status"]')).toBeNull()
    // The textarea itself still renders in the face body.
    expect(view.container.querySelector('[data-testid="plain-text-editor-area"]')).not.toBeNull()

    view.unmount()
  })
})
