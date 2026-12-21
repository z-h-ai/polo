/**
 * POO-450 (U7) — the FileEditorHost orchestration hook:
 * initial load (describe → readText) waits for an in-flight write (挂载时在
 * 途写等待：读排队在锁后), unmount/remount restores registry state without
 * re-reading (页签卸载不丢状态), and the capability policy + autosave wiring
 * come out of the context.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/use-file-editor.isolated.ts`
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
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

import { createElement } from 'react'
import * as registry from '../fileEditorRegistry'
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import { useFileEditor } from '../useFileEditor'
import { setFileEditorBridgeForTests } from '../useAutoSave'
import { ManualClock, deferred } from './manual-clock'
import type { FileEditRequest, FileEditResponse, FileWriteTextInput, FileWriteTextResult } from '@polo-ai/shared/protocol'
import type { FileEditorController } from '../useFileEditor'

// Top-level import (like the established isolated tests): loading RTL inside a
// running test would register its act-environment hooks too late.
const { render, cleanup, act } = await import('@testing-library/react')

const PATH = '/tmp/session/notes.md'
const CONTENT = '# hello\nworld\n'
const REV1 = '1'.repeat(64)

interface ApiCalls {
  describe: FileEditRequest[]
  readText: FileEditRequest[]
  writeText: FileWriteTextInput[]
}

function installElectronApi(calls: ApiCalls, options: { describeResult?: Partial<Extract<FileEditResponse, { op: 'describe' }>['result']> } = {}) {
  const electronApi = {
    fileEdit: async (request: FileEditRequest): Promise<FileEditResponse> => {
      if (request.op === 'describe') {
        calls.describe.push(request)
        return {
          op: 'describe',
          result: {
            realPath: PATH,
            kind: 'text',
            sizeBytes: 100,
            mtimeMs: 0,
            textEditable: true,
            writeScope: 'own' as const,
            rev: REV1,
            ...(options.describeResult ?? {}),
          },
        }
      }
      if (request.op === 'readText') {
        calls.readText.push(request)
        return {
          op: 'readText',
          result: {
            status: 'ok' as const,
            realPath: PATH,
            content: CONTENT,
            rev: REV1,
            sizeBytes: CONTENT.length,
            mtimeMs: 0,
            eol: 'lf' as const,
            bom: false,
          },
        }
      }
      throw new Error(`unexpected op ${request.op}`)
    },
    fileWriteText: async (input: FileWriteTextInput): Promise<FileWriteTextResult> => {
      calls.writeText.push(input)
      return { status: 'written', rev: '2'.repeat(64), sizeBytes: input.content.length, historyId: null }
    },
    onSessionEvent: (_callback: (event: unknown) => void) => () => {},
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })
}

let captured: FileEditorController | null = null

function HostProbe({ realPath, format }: { realPath: string; format: 'markdown' | 'text' }) {
  captured = useFileEditor({ realPath, fileName: 'notes.md', format })
  return null
}

async function renderHost(realPath: string, format: 'markdown' | 'text' = 'markdown') {
  await act(async () => {
    render(createElement(HostProbe, { realPath, format }))
  })
  const flush = async () => {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
  }
  return { cleanup, flush }
}

/** Flush every pending microtask/macrotask before asserting. */
const settleMicrotasks = () => new Promise<void>((resolve) => setTimeout(resolve, 0))

beforeEach(() => {
  registry.__resetForTests()
  captured = null
})

afterEach(() => {
  registry.__resetForTests()
  setFileEditorBridgeForTests(null)
  setFileEditorClockForTests(null)
  captured = null
  return settleMicrotasks()
})

describe('POO-450 U7 useFileEditor: initial load', () => {
  it('loads the baseline via describe → readText and exposes the policy', async () => {
    const calls: ApiCalls = { describe: [], readText: [], writeText: [] }
    installElectronApi(calls)
    const { cleanup, flush } = await renderHost(PATH)

    await flush()
    expect(calls.describe.length).toBe(1)
    expect(calls.readText.length).toBe(1)
    expect(captured?.status).toBe('ready')
    expect(captured?.getContent()).toBe(CONTENT)
    expect(captured?.snapshot?.lastWrittenRev).toBe(REV1)
    // markdown + own scope + normal size → WYSIWYG direct edit.
    expect(captured?.policy.directEdit).toBe(true)
    expect(captured?.policy.directEditMode).toBe('wysiwyg')
    cleanup()
    await flush()
  })

  it('waits for an in-flight write before reading (读排队在锁后)', async () => {
    const calls: ApiCalls = { describe: [], readText: [], writeText: [] }
    installElectronApi(calls)

    // A write claimed by a previous mount is still in flight.
    const gate = deferred<FileWriteTextResult>()
    registry.register(PATH)
    registry.claimPendingWrite(PATH, gate.promise)

    const { cleanup, flush } = await renderHost(PATH)
    await flush()
    expect(calls.describe.length).toBe(0)

    gate.resolve({ status: 'written', rev: REV1, sizeBytes: 5, historyId: null })
    await flush()
    expect(calls.describe.length).toBe(1)
    expect(calls.readText.length).toBe(1)
    expect(captured?.status).toBe('ready')
    cleanup()
    await flush()
  })
})

describe('POO-450 U7 useFileEditor: unmount/remount state survival', () => {
  it('restores from the registry without re-reading after unmount', async () => {
    const calls: ApiCalls = { describe: [], readText: [], writeText: [] }
    installElectronApi(calls)
    const first = await renderHost(PATH)
    await first.flush()
    expect(captured?.getContent()).toBe(CONTENT)
    first.cleanup()
    await first.flush()

    // 回首页再回来 — no describe/readText again; the baseline is restored.
    const second = await renderHost(PATH)
    await second.flush()
    expect(calls.describe.length).toBe(1)
    expect(calls.readText.length).toBe(1)
    expect(captured?.status).toBe('ready')
    expect(captured?.getContent()).toBe(CONTENT)
    second.cleanup()
    await second.flush()
  })
})

describe('POO-450 U7 useFileEditor: autosave wiring', () => {
  it('setContent drives the engine: dirty → 1s → fileWriteText → clean', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    const calls: ApiCalls = { describe: [], readText: [], writeText: [] }
    installElectronApi(calls)
    const { cleanup, flush } = await renderHost(PATH)
    await flush()

    await act(async () => {
      captured?.setContent('# hello\nworld edited\n')
    })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('dirty')
    expect(calls.writeText.length).toBe(0)

    clock.advance(1000)
    await flush()
    expect(calls.writeText.length).toBe(1)
    expect(calls.writeText[0]).toMatchObject({
      path: PATH,
      content: '# hello\nworld edited\n',
      baseRev: REV1,
      eol: 'lf',
      bom: false,
      reason: 'self-save',
      origin: { kind: 'user' },
    })
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(registry.getSnapshot(PATH)?.savedFlashVisible).toBe(true)
    cleanup()
    await flush()
  })

  it('survives an unmount with unsaved content: the write still lands', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    const calls: ApiCalls = { describe: [], readText: [], writeText: [] }
    installElectronApi(calls)
    const first = await renderHost(PATH)
    await first.flush()

    await act(async () => {
      captured?.setContent('edited-while-open')
    })
    first.cleanup()
    await first.flush()
    expect(registry.getSnapshot(PATH)?.hosted).toBe(false)
    expect(registry.getPendingContent(PATH)).toBe('edited-while-open')

    // The module-hosted timer fires after the tab is gone.
    clock.advance(1000)
    await first.flush()
    expect(calls.writeText.length).toBe(1)
    expect(calls.writeText[0]?.content).toBe('edited-while-open')
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')

    // Remount restores the saved state.
    const second = await renderHost(PATH)
    await second.flush()
    expect(calls.describe.length).toBe(1)
    expect(captured?.getContent()).toBe('edited-while-open')
    second.cleanup()
    await second.flush()
  })
})

describe('POO-450 U7 useFileEditor: capability inputs from describe', () => {
  it('maps a non-UTF-8 text verdict onto the policy', async () => {
    const calls: ApiCalls = { describe: [], readText: [], writeText: [] }
    installElectronApi(calls, { describeResult: { textEditable: false, notEditableReason: 'not-utf8' } })
    const { cleanup, flush } = await renderHost(PATH, 'text')
    await flush()
    expect(captured?.policy.directEdit).toBe(false)
    expect(captured?.policy.directEditBlockedReason).toBe('not-utf8')
    expect(captured?.policy.pointAndSay).toBe(false)
    cleanup()
    await flush()
  })
})
