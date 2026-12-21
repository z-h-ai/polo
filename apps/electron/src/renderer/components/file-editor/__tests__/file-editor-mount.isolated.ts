/**
 * POO-450 U8 — file-editor-mount.isolated: the three mount SHAPES (local
 * file tab / project file viewer / no-session overlay) surface a usable
 * editor controller through the context, the idle DOM carries ZERO
 * `data-file-editor-*` nodes (UEE-33), and the cards behave:
 *
 * - a captured selection opens the mini input; Esc closes it and clears;
 * - a send rides the mount's bridge (the shell's onSendMessage carries the
 *   assembled params as the trailing 8th argument in production);
 * - the no-session overlay shape resolves a session through
 *   onCreateSession(workspaceId) before the first send;
 * - the handoff (offer/consume) moves the selection reference + typed text
 *   to the composer (点击主输入框带入引用，内容不丢).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/file-editor-mount.isolated.ts`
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
import { setFileEditorBridgeForTests } from '../useAutoSave'
import { __resetFileSelectionHandoffForTests, consumeFileSelectionHandoff, offerFileSelectionHandoff, updateFileSelectionHandoffText } from '../pending-handoff'

const React = await import('react')
const { createElement } = React
const { render, cleanup, act, fireEvent } = await import('@testing-library/react')

const PATH = '/tmp/session/notes.md'
const REV1 = '1'.repeat(64)

interface ApiCalls {
  describe: unknown[]
  readText: unknown[]
}

function installElectronApi(calls: ApiCalls) {
  const electronApi = {
    fileEdit: async (request: { op: string }): Promise<unknown> => {
      if (request.op === 'describe') {
        calls.describe.push(request)
        return {
          op: 'describe',
          result: { realPath: PATH, kind: 'text', sizeBytes: 100, mtimeMs: 0, textEditable: true, writeScope: 'own', rev: REV1 },
        }
      }
      if (request.op === 'readText') {
        calls.readText.push(request)
        return { op: 'readText', result: { status: 'ok', realPath: PATH, content: '# hello\n', rev: REV1, sizeBytes: 8, mtimeMs: 0, eol: 'lf', bom: false } }
      }
      throw new Error(`unexpected op ${request.op}`)
    },
    onSessionEvent: (_cb: unknown) => () => {},
  }
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: electronApi })
}

const { FileEditorMount } = await import('../FileEditorMount')
const { useOptionalFileEditorContext } = await import('../FileEditorContext')

let captured: ReturnType<typeof useOptionalFileEditorContext> = null

/** A probe child: records the context on every render (selection changes
 * re-render the subtree through the provider value). */
function ContextProbe() {
  captured = useOptionalFileEditorContext()
  return createElement('div', { 'data-testid': 'viewer-probe' })
}

// The optional shell context — overridden per test (undefined = no provider,
// the popout/overlay degraded shape).
let shellOverride: Record<string, unknown> | null | undefined
mock.module('@/context/AppShellContext', () => ({
  useOptionalAppShellContext: () => (shellOverride === undefined ? null : shellOverride),
}))

interface MountProps {
  options: import('../useFileEditor').FileEditorMountOptions
  sessionId?: string
  workspaceId?: string | null
}

function MountWithProbe(props: MountProps) {
  return createElement(FileEditorMount, {
    options: props.options,
    sessionId: props.sessionId,
    workspaceId: props.workspaceId ?? null,
    children: createElement(ContextProbe),
  })
}

function wholeFileSelection(format: 'text' | 'markdown' = 'text') {
  return {
    realPath: PATH,
    fileName: 'notes.md',
    format,
    anchor: { kind: 'whole-file' } as const,
    text: 'hello world',
    truncated: false,
    locate: {},
  }
}

const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)) })

/** Render inside act (the async act scope must close before the next render —
 * otherwise the following mounts in the SAME file never attach). */
async function renderMount(props: MountProps) {
  let view: Awaited<ReturnType<typeof render>> | null = null
  await act(async () => {
    view = render(createElement(MountWithProbe, props))
  })
  console.log('[renderMount] probe attached =', view!.container.querySelector('[data-testid="viewer-probe"]') !== null)
  return view!
}

beforeEach(() => {
  registry.__resetForTests()
  captured = null
  __resetFileSelectionHandoffForTests()
  shellOverride = undefined
})

afterEach(() => {
  cleanup()
  registry.__resetForTests()
  setFileEditorBridgeForTests(null)
  __resetFileSelectionHandoffForTests()
  shellOverride = undefined
  captured = null
})

describe('FileEditorMount (POO-450 U8)', () => {
  it('local-file shape: the context surfaces the controller; idle DOM has ZERO markers (UEE-33)', async () => {
    const calls: ApiCalls = { describe: [], readText: [] }
    installElectronApi(calls)
    const { container, getByTestId } = await renderMount({ options: { realPath: PATH, fileName: "notes.md", format: "markdown" } })
    await settle()
    expect(getByTestId('viewer-probe')).toBeTruthy()
    expect(captured).not.toBeNull()
    expect(captured!.realPath).toBe(PATH)
    expect(captured!.options.format).toBe('markdown')
    expect(captured!.status).toBe('ready')
    expect(container.querySelectorAll('[data-file-editor-layer],[data-file-editor-mini-input],[data-file-editor-pending-card]').length).toBe(0)
  })

  it('project-file shape: identity + policy ride the options (the project tab / overlay shared mount)', async () => {
    const calls: ApiCalls = { describe: [], readText: [] }
    installElectronApi(calls)
    await renderMount({
      options: {
        realPath: '/tmp/probe.docx',
        fileName: 'probe.docx',
        format: 'docx',
        project: { productSpaceId: 'sp', projectId: 'pj', assetId: 'as' },
        projectPolicy: { myRole: 'manager', assetStatus: 'active', trashedAt: null },
      },
    })
    await settle()
    expect(captured!.options.project).toEqual({ productSpaceId: 'sp', projectId: 'pj', assetId: 'as' })
    expect(captured!.policy.pointAndSay).toBe(true)
    expect(captured!.policy.selectionAllowed).toBe(true)
  })

  it('a captured selection opens the mini input; Esc closes it and clears the selection', async () => {
    const calls: ApiCalls = { describe: [], readText: [] }
    installElectronApi(calls)
    const { container } = await renderMount({ options: { realPath: PATH, fileName: 'notes.md', format: 'text' } })
    await settle()
    await act(async () => {
      captured!.setSelection(wholeFileSelection())
    })
    expect(container.querySelector('[data-testid="file-editor-mini-input"]')).not.toBeNull()
    const textarea = container.querySelector('[data-file-editor-mini-input] textarea') as HTMLTextAreaElement
    fireEvent.keyDown(textarea, { key: 'Escape' })
    await settle()
    expect(captured!.currentSelection).toBeNull()
    expect(container.querySelector('[data-file-editor-mini-input]')).toBeNull()
  })

  it('a send rides the bridge with the assembled params (the trailing 8th argument in production)', async () => {
    const calls: ApiCalls = { describe: [], readText: [] }
    installElectronApi(calls)
    const sends: Array<{ sessionId: string; message: string; fileEditSend: Record<string, unknown> | undefined }> = []
    shellOverride = {
      onSendMessage: (sessionId: string, message: string, ...rest: unknown[]) => {
        // rest[5] = the trailing 8th parameter (attachments/skillSlugs/badges/
        // elementReferences/projectAssetRefs precede it).
        sends.push({ sessionId, message, fileEditSend: rest[5] as Record<string, unknown> | undefined })
      },
    }
    const { container } = await renderMount({ options: { realPath: PATH, fileName: 'notes.md', format: 'text' }, sessionId: 'session-1' })
    await settle()
    await act(async () => {
      // The hint mirrors the adapters (they always provide one — the card
      // needs somewhere to anchor).
      captured!.setSelection(wholeFileSelection(), { rect: { left: 20, right: 200, top: 40, bottom: 60 } })
    })
    const textarea = container.querySelector('[data-file-editor-mini-input] textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '把标题改成中文' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await settle()

    expect(sends.length).toBe(1)
    expect(sends[0]!.sessionId).toBe('session-1')
    expect(sends[0]!.message).toBe('把标题改成中文')
    const params = sends[0]!.fileEditSend as {
      fileEdit?: { target: { path: string } }
      fileSelectionReferences?: Array<{ filePath: string; text: string }>
    }
    expect(params.fileEdit?.target.path).toBe(PATH)
    expect(params.fileSelectionReferences?.[0]?.text).toBe('hello world')
    // 发送后原地变「正在改…」 — the pending card replaces the mini input.
    expect(container.querySelector('[data-file-editor-mini-input]')).toBeNull()
    expect(container.querySelector('[data-file-editor-pending-card]')).not.toBeNull()
    // The captured selection SURVIVES the send (the anchor hint keeps the
    // pending card positioned; the result event settles it in U9).
    expect(captured!.currentSelection).not.toBeNull()
  })

  it('no-session overlay shape: the first send creates a visible session via onCreateSession(workspaceId)', async () => {
    const calls: ApiCalls = { describe: [], readText: [] }
    installElectronApi(calls)
    const sends: Array<{ sessionId: string; message: string }> = []
    const createdWorkspaces: string[] = []
    shellOverride = {
      onSendMessage: (sessionId: string, message: string) => {
        sends.push({ sessionId, message })
      },
      onCreateSession: async (workspaceId: string) => {
        createdWorkspaces.push(workspaceId)
        return { id: 'session-new' }
      },
    }
    const { container } = await renderMount({ options: { realPath: PATH, fileName: 'notes.md', format: 'text' }, workspaceId: 'ws-1' })
    await settle()
    expect(captured!.options.sessionId).toBeUndefined()

    await act(async () => {
      captured!.setSelection(wholeFileSelection())
    })
    const textarea = container.querySelector('[data-file-editor-mini-input] textarea') as HTMLTextAreaElement
    fireEvent.change(textarea, { target: { value: '帮我把这份笔记整理一下' } })
    fireEvent.keyDown(textarea, { key: 'Enter' })
    await settle()

    expect(createdWorkspaces).toEqual(['ws-1'])
    expect(sends.length).toBe(1)
    expect(sends[0]!.sessionId).toBe('session-new')
    expect(sends[0]!.message).toBe('帮我把这份笔记整理一下')
  })
})

describe('the mini input handoff (POO-450 U8 决定: 点击主输入框带入引用)', () => {
  it('offer → consume moves the reference + typed text in one call', () => {
    offerFileSelectionHandoff({
      sessionId: 'session-1',
      reference: { id: 'fsr-1', fileName: 'notes.md', filePath: PATH, format: 'text', anchor: { kind: 'whole-file' }, text: 'hello', locate: {} },
      target: { path: PATH, fileName: 'notes.md' },
      userText: '改一下这里',
    })
    const handoff = consumeFileSelectionHandoff()
    expect(handoff).not.toBeNull()
    expect(handoff!.reference.filePath).toBe(PATH)
    expect(handoff!.userText).toBe('改一下这里')
    expect(handoff!.target).toEqual({ path: PATH, fileName: 'notes.md' })
    // Consumed exactly once.
    expect(consumeFileSelectionHandoff()).toBeNull()
  })

  it('the typed text rides the offer (小输入框里已写的文字一并带过去，内容不丢)', () => {
    offerFileSelectionHandoff({
      sessionId: null,
      reference: { id: 'fsr-2', fileName: 'a.md', filePath: PATH, format: 'markdown', anchor: { kind: 'whole-file' }, text: '', locate: {} },
      target: { path: PATH, fileName: 'a.md' },
      userText: '',
    })
    updateFileSelectionHandoffText('再写两个字')
    const handoff = consumeFileSelectionHandoff()
    expect(handoff!.userText).toBe('再写两个字')
  })
})
