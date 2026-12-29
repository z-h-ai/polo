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
import { setFileEditorClockForTests } from '../fileEditorRegistry'
import { ManualClock } from './manual-clock'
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
    takeWorkspacesRecoveryNotice: async () => null,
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
  setFileEditorClockForTests(null)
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

describe('FileEditorMount review P1-10/P1-11/P3: the local card layer', () => {
  /** The full local-file electronAPI: load + CAS write + writeGrant. */
  function installLocalFileApi(options: { diskRev?: string } = {}) {
    const state = { grantRecorded: false, diskRev: options.diskRev ?? REV1 }
    const grantCalls: Array<Record<string, unknown>> = []
    const writeCalls: Array<Record<string, unknown>> = []
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {
      fileEdit: async (request: { op: string; action?: string; level?: string; path?: string; sessionId?: string }): Promise<unknown> => {
        if (request.op === 'describe') {
          return { op: 'describe', result: { realPath: PATH, kind: 'text', sizeBytes: 100, mtimeMs: 0, textEditable: true, writeScope: 'external', rev: state.diskRev } }
        }
        if (request.op === 'readText') {
          return { op: 'readText', result: { status: 'ok', realPath: PATH, content: '# disk version\n', rev: state.diskRev, sizeBytes: 16, mtimeMs: 0, eol: 'lf', bom: false } }
        }
        if (request.op === 'writeGrant') {
          grantCalls.push({ ...request })
          if (request.action === 'check') {
            return { op: 'writeGrant', result: { required: true, granted: state.grantRecorded, writeScope: 'external' } }
          }
          state.grantRecorded = true
          return { op: 'writeGrant', result: { status: 'granted' } }
        }
        throw new Error(`unexpected op ${request.op}`)
      },
      fileWriteText: async (input: Record<string, unknown>): Promise<unknown> => {
        writeCalls.push({ ...input })
        if (!state.grantRecorded) return { status: 'grant-required' }
        state.diskRev = '2'.repeat(64)
        return { status: 'written', rev: state.diskRev, sizeBytes: 8, historyId: null }
      },
      onSessionEvent: (_cb: unknown) => () => {},
    } })
    return { grantCalls, writeCalls, state }
  }

  it('UEE-31: a ~/Downloads-shaped write grant-required → the card mounts → 这次对话都允许 → the save retries and the card is gone', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    const { grantCalls, writeCalls } = installLocalFileApi()
    const { container } = await renderMount({
      options: { realPath: PATH, fileName: 'notes.md', format: 'markdown' },
      sessionId: 'sess-1',
    })
    await settle()
    // A direct edit fails its write with grant-required (external location).
    await act(async () => { captured?.setContent('external edit\n') })
    clock.advance(1000)
    await settle()
    expect(registry.getSnapshot(PATH)?.failure?.kind).toBe('grant-required')
    // The card layer mounts the authorization card (never a body portal).
    const card = container.querySelector('[data-testid="file-edit-permission-card"]')
    expect(card).not.toBeNull()
    expect(container.querySelector('[data-testid="file-edit-permission-path"]')?.textContent).toContain(PATH)
    // 「这次对话都允许」 carries the session (P1-11) — the check/grant calls do too.
    await act(async () => {
      fireEvent.click(container.querySelector('[data-testid="file-edit-permission-session"]')!)
    })
    await settle()
    expect(grantCalls.some((call) => call.action === 'grant' && call.level === 'session' && call.sessionId === 'sess-1')).toBe(true)
    // The retried save succeeds with the session attached (P1-11) and the card is gone.
    expect(registry.getSnapshot(PATH)?.savePhase).toBe('clean')
    expect(writeCalls.some((call) => call.sessionId === 'sess-1')).toBe(true)
    expect(container.querySelector('[data-testid="file-edit-permission-card"]')).toBeNull()
  })

  it('a local write conflict (mechanism 4) mounts the assistant-version three-option; 用助手的版本 adopts the disk bytes', async () => {
    const clock = new ManualClock()
    setFileEditorClockForTests(clock)
    installLocalFileApi({ diskRev: 'f'.repeat(64) })
    const { container } = await renderMount({ options: { realPath: PATH, fileName: 'notes.md', format: 'markdown' } })
    await settle()
    // The write pipeline answered conflict (the disk moved under our bytes).
    await act(async () => {
      registry.register(PATH)
      registry.markLoaded(PATH, { content: 'mine\n', rev: REV1, eol: 'lf', bom: false, describe: null })
      registry.reportConflict(PATH, 'f'.repeat(64))
    })
    const card = container.querySelector('[data-testid="file-editor-local-conflict-card"]')
    expect(card).not.toBeNull()
    expect(card!.querySelector('[data-file-editor-three-option-card="variant:assistant-version"]')).not.toBeNull()
    // 用助手的版本 — the disk bytes become the clean baseline (mine dropped).
    await act(async () => {
      fireEvent.click(card!.querySelector('[data-file-editor-three-option-secondary=""]')!)
    })
    await settle()
    expect(registry.getSnapshot(PATH)?.conflict).toBeNull()
    expect(registry.getWrittenBaseline(PATH)?.content).toBe('# disk version\n')
    expect(registry.getWrittenBaseline(PATH)?.rev).toBe('f'.repeat(64))
    expect(container.querySelector('[data-testid="file-editor-local-conflict-card"]')).toBeNull()
  })

  it('P3: a FAILED send clears the pending card and keeps the typed text (保留输入)', async () => {
    const calls: ApiCalls = { describe: [], readText: [] }
    installElectronApi(calls)
    shellOverride = {
      onSendMessage: async () => { throw new Error('transport refused') },
    }
    const { container } = await renderMount({ options: { realPath: PATH, fileName: 'notes.md', format: 'markdown' }, sessionId: 'sess-3' })
    await settle()
    await act(async () => { captured?.setSelection(wholeFileSelection('text')) })
    await settle()
    const input = () => container.querySelector('[data-testid="file-editor-mini-input"] textarea') as HTMLTextAreaElement | null
    expect(input()).not.toBeNull()
    await act(async () => { fireEvent.change(input()!, { target: { value: '帮我改这里' } }) })
    await act(async () => { fireEvent.click(container.querySelector('[data-testid="file-editor-mini-input-send"]')!) })
    await settle()
    // The send failed: the 「正在改…」 card is cleared (no wrong
    // 「助手没有改文件」) and the mini input remounts WITH the draft.
    expect(registry.getSnapshot(PATH)?.pendingInstruction).toBeNull()
    expect(registry.getSnapshot(PATH)?.noResultNotice).toBeNull()
    expect(input()).not.toBeNull()
    expect(input()!.value).toBe('帮我改这里')
  })
})
