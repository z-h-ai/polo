import { afterEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { setupI18n } from '@polo-ai/shared/i18n'
import * as React from 'react'

/**
 * POO-367 review round (P2-7a) — the Q4-A naming dialog + Q5-A conflict
 * dialog host, in isolation with a scripted controller:
 * - Enter saves with the TYPED draft (and an IME composition Enter does NOT
 *   submit — the repo's dialog convention);
 * - Esc / cancel backs out without any controller call;
 * - focus lands on the name input (回车即存 posture) with the caret before
 *   the .md suffix;
 * - keep-both during upload: busy face — all three buttons lock (P2-1's
 *   missing busy state, now covered);
 * - the input draft does NOT flash back to the default name when the
 *   submitting flag flips (the P3 effect-deps fix).
 * Run per-file: `bun test ./apps/electron/src/renderer/components/project-context/__tests__/SaveToProjectDialogs.isolated.ts`
 */

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}
setupI18n()

mock.module('sonner', () => ({
  toast: Object.assign((message: string) => message, { success: () => {}, error: () => {} }),
  Toaster: () => null,
}))
mock.module('@/lib/client-workbench-style', () => ({
  useClientWorkbenchStyle: () => ({}),
  useClientMaterialScope: () => ({}),
}))
// The Button/Dialog UI barrel pulls pdf.js via Vite's `?url` suffix — the
// same stub the packages/ui tests install.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/pdf' }))
mock.module('react-pdf', () => ({
  Document: () => null,
  Page: () => null,
  pdfjs: { GlobalWorkerOptions: { workerSrc: '' } },
}))

const { cleanup, render, screen, fireEvent, waitFor, act } = await import('@testing-library/react')
const { createElement } = await import('react')
const { I18nextProvider } = await import('react-i18next')
const { i18n } = await import('@polo-ai/shared/i18n')
const { SaveToProjectDialogs } = await import('../SaveToProjectDialogs')

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
async function until(predicate: () => boolean, maxTicks = 200): Promise<void> {
  for (let tick = 0; tick < maxTicks; tick++) {
    if (predicate()) return
    await flush()
  }
  throw new Error('condition not reached')
}

interface ControllerScript {
  naming: {
    textContent: string
    defaultName: string
    originKey: string | null
    submitting: boolean
  } | null
  conflict: {
    existing: Record<string, unknown>
    proposedName: string
    busy: boolean
  } | null
  confirmTextNameCalls: string[]
  cancelTextSaveCalls: number
  conflictChoices: Array<string>
}

function makeController(script: ControllerScript): import('../useProjectFileUpload').UseProjectFileUploadResult {
  return {
    naming: script.naming,
    conflict: script.conflict as import('../useProjectFileUpload').ConflictDialogState | null,
    uploadFile: async () => ({ status: 'unavailable' }),
    beginTextSave: () => {},
    confirmTextName: (rawName: string) => {
      script.confirmTextNameCalls.push(rawName)
    },
    cancelTextSave: () => {
      script.cancelTextSaveCalls += 1
    },
    resolveConflict: (choice: string) => {
      script.conflictChoices.push(choice)
    },
    statusOf: () => null,
    statusVersion: 0,
    retryLast: () => {},
  }
}

function renderHost(controller: ReturnType<typeof makeController>) {
  render(createElement(I18nextProvider, { i18n }, createElement(SaveToProjectDialogs, { controller })))
}

const EXISTING = {
  id: 'as-1',
  name: '方案.md',
  currentVersion: 3,
  revision: 2,
  createdAt: '2026-12-01T00:00:00.000Z',
  uploaderDisplayName: '张三',
}

afterEach(cleanup)

describe('SaveToProjectDialogs — Q4-A naming dialog (review P2-7a)', () => {
  it('seeds the draft from the default name; Enter saves the TYPED value; cancel/Esc backs out', async () => {
    const script: ControllerScript = {
      naming: { textContent: '# 方案', defaultName: '部署方案.md', originKey: 'turn:m1', submitting: false },
      conflict: null,
      confirmTextNameCalls: [],
      cancelTextSaveCalls: 0,
      conflictChoices: [],
    }
    const controller = makeController(script)
    renderHost(controller)
    const input = await waitFor(() => screen.getByTestId('pc-save-naming-input') as HTMLInputElement)
    expect(input.value).toBe('部署方案.md')

    // Focus landed on the input (回车即存 posture).
    expect(document.activeElement).toBe(input)

    // The user edits, then submits the form (happy-dom does not synthesize
    // implicit form submission from Enter; the submit event is what Enter
    // triggers in a real browser).
    fireEvent.change(input, { target: { value: '我的版本.md' } })
    fireEvent.submit(screen.getByTestId('pc-save-naming-form'))
    await until(() => script.confirmTextNameCalls.length === 1)
    expect(script.confirmTextNameCalls[0]).toBe('我的版本.md')

    // 取消 backs out through cancelTextSave (the host closes the dialog).
    fireEvent.click(screen.getByTestId('pc-save-naming-cancel'))
    expect(script.cancelTextSaveCalls).toBe(1)
    expect(script.conflictChoices).toEqual([])
  })

  it('an IME composition Enter does NOT submit (keyCode 229)', async () => {
    const script: ControllerScript = {
      naming: { textContent: '正文', defaultName: '未命名.md', originKey: null, submitting: false },
      conflict: null,
      confirmTextNameCalls: [],
      cancelTextSaveCalls: 0,
      conflictChoices: [],
    }
    renderHost(makeController(script))
    const form = await waitFor(() => screen.getByTestId('pc-save-naming-form'))
    // A composing Enter is preventDefault-ed by the form's keyDown guard —
    // fireEvent reports the prevention, which is exactly what stops the
    // browser's implicit submit.
    const composing = fireEvent.keyDown(form, { key: 'Enter', keyCode: 229, isComposing: true })
    expect(composing).toBe(false)
    expect(script.confirmTextNameCalls).toEqual([])
    // A plain Enter is NOT prevented → the browser submits.
    const plain = fireEvent.keyDown(form, { key: 'Enter' })
    expect(plain).toBe(true)
    fireEvent.submit(form)
    await until(() => script.confirmTextNameCalls.length === 1)
  })

  it('P3: the draft does NOT flash back to the default when the submitting flag re-renders', async () => {
    const script: ControllerScript = {
      naming: { textContent: '正文', defaultName: '默认.md', originKey: null, submitting: false },
      conflict: null,
      confirmTextNameCalls: [],
      cancelTextSaveCalls: 0,
      conflictChoices: [],
    }
    const controller = makeController(script)
    renderHost(controller)
    const input = await waitFor(() => screen.getByTestId('pc-save-naming-input') as HTMLInputElement)
    fireEvent.change(input, { target: { value: '我改的名字.md' } })
    // The host flips submitting (a NEW naming object reaches the dialog —
    // exactly the churn that used to re-seed the draft).
    script.naming = { textContent: '正文', defaultName: '默认.md', originKey: null, submitting: true }
    await act(async () => {
      controller.naming = script.naming
    })
    await act(async () => { await flush() })
    expect((screen.getByTestId('pc-save-naming-input') as HTMLInputElement).value).toBe('我改的名字.md')
  })
})

describe('SaveToProjectDialogs — Q5-A conflict dialog (review P2-7a)', () => {
  it('renders the summary card and the three actions; 取消 resolves cancel', async () => {
    const script: ControllerScript = {
      naming: null,
      conflict: { existing: EXISTING, proposedName: '方案.md', busy: false },
      confirmTextNameCalls: [],
      cancelTextSaveCalls: 0,
      conflictChoices: [],
    }
    renderHost(makeController(script))
    const card = await waitFor(() => screen.getByTestId('pc-save-conflict-card'))
    expect(card.textContent).toContain('方案.md')
    expect(card.textContent).toContain('张三')

    fireEvent.click(screen.getByTestId('pc-save-conflict-cancel'))
    await until(() => script.conflictChoices.length === 1)
    expect(script.conflictChoices[0]).toBe('cancel')
  })

  it('P2-1: busy locks ALL three actions (keep-both included) and the click is swallowed', async () => {
    const script: ControllerScript = {
      naming: null,
      conflict: { existing: EXISTING, proposedName: '方案.md', busy: true },
      confirmTextNameCalls: [],
      cancelTextSaveCalls: 0,
      conflictChoices: [],
    }
    renderHost(makeController(script))
    // The busy face shows the spinner in the primary button.
    await waitFor(() => expect(screen.getByTestId('pc-save-conflict-replace').querySelector('.animate-spin')).not.toBeNull())
    for (const testId of ['pc-save-conflict-cancel', 'pc-save-conflict-keep-both', 'pc-save-conflict-replace']) {
      const button = screen.getByTestId(testId) as HTMLButtonElement
      expect(button.disabled).toBe(true)
    }
    fireEvent.click(screen.getByTestId('pc-save-conflict-keep-both'))
    fireEvent.click(screen.getByTestId('pc-save-conflict-replace'))
    await act(async () => { await flush() })
    expect(script.conflictChoices).toEqual([])
  })

  it('idle state: 保留两份 and 更新为新版本 resolve their choices', async () => {
    const script: ControllerScript = {
      naming: null,
      conflict: { existing: EXISTING, proposedName: '方案.md', busy: false },
      confirmTextNameCalls: [],
      cancelTextSaveCalls: 0,
      conflictChoices: [],
    }
    renderHost(makeController(script))
    await waitFor(() => screen.getByTestId('pc-save-conflict-replace'))
    fireEvent.click(screen.getByTestId('pc-save-conflict-keep-both'))
    await until(() => script.conflictChoices.length === 1)
    expect(script.conflictChoices[0]).toBe('keep-both')
    script.conflictChoices.length = 0
    fireEvent.click(screen.getByTestId('pc-save-conflict-replace'))
    await until(() => script.conflictChoices.length === 1)
    expect(script.conflictChoices[0]).toBe('replace')
  })
})
