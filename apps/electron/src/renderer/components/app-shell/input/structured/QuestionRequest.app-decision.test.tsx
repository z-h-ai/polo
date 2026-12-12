// POO-331 S4 — the QuestionRequest form's app-decision behavior (D13 #7/#8):
// no free-text 「其他」 (P14), only the payload's allowed options, the
// follow-up text step (rename ≤256 / overwrite note ≤500) with in-form
// validation, one-shot submit shape (selectedOptionIds + text), the same
// cancel path for 「暂不回答」, and the restore-reset contract (session
// switch back → fresh object with the SAME requestId must clear local input
// and reset the follow-up step). The model-side request_user_input behavior
// is pinned by QuestionRequest.test.tsx and must not change.
import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n/setupI18n'
import { createElement } from 'react'

// DOM + i18n first, then component imports — same discipline as
// QuestionRequest.test.tsx (no mock.module; explicit macOS UA so the shared
// bun process's platform-dependent modules stay stable).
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

const { cleanup, render, screen, waitFor, act } = await import('@testing-library/react')
const userEvent = (await import('@testing-library/user-event')).default
const { I18nextProvider } = await import('react-i18next')
const { QuestionRequest } = await import('./QuestionRequest')

type QuestionRequestProps = import('./QuestionRequest').QuestionRequestProps
type QuestionRequestType = import('../../../../../shared/types').QuestionRequest

const TypedQuestionRequest = QuestionRequest as unknown as (props: QuestionRequestProps) => ReactBuiltInElement
type ReactBuiltInElement = ReturnType<typeof createElement>

/** The skill_conflict appDecision payload twin of tool-facade.ts (D13 #7). */
function conflictAppDecision(overrides: Partial<NonNullable<QuestionRequestType['appDecision']>> = {}) {
  return {
    appDecisionVersion: 1 as const,
    kind: 'skill_conflict' as const,
    transferId: 'dt-1',
    projectName: '示例项目',
    manifest: { kind: 'skill_package' as const, name: '部署助手', fileCount: 6, totalBytes: 20480 },
    allowedOptionIds: ['overwrite', 'rename', 'cancel'],
    canDirectEdit: false,
    existingSkillName: '部署助手',
    existingSkillVersion: 2,
    followUp: {
      rename: { required: true, maxChars: 256 },
      note: { required: true, maxChars: 500 },
    },
    ...overrides,
  }
}

/** zh-Hans copy twin of the main process's locale table (chat.appDecision.option.*). */
const OPTION_COPY: Record<string, { label: string; description: string }> = {
  install: { label: '安装', description: '装到当前项目' },
  cancel: { label: '先不装', description: '不安装，项目无变化' },
  overwrite: { label: '覆盖更新', description: '给现有技能发布新版本' },
  rename: { label: '换个名字安装', description: '以新名称安装为新技能' },
}

function makeRequest(overrides: {
  requestId?: string
  appDecision?: NonNullable<QuestionRequestType['appDecision']> | undefined
  extraOption?: boolean
} = {}): QuestionRequestType {
  const decision = overrides.appDecision === undefined ? conflictAppDecision() : overrides.appDecision
  // Mirror buildAppDecisionQuestions (SessionManager): the options derive from
  // the ALLOWED option ids, copy from the locale table — never the reverse.
  return {
    requestId: overrides.requestId ?? 'q-app-1',
    sessionId: 's-1',
    createdAt: Date.now(),
    questions: [
      {
        id: 'app',
        header: '安装技能',
        question: decision.kind === 'skill_conflict'
          ? '项目里已有同名技能「部署助手」，这次怎么处理？'
          : '要把技能包「周报助手」安装到项目「示例项目」吗？（共 3 个文件）',
        options: [
          ...decision.allowedOptionIds.map(id => ({ id, ...OPTION_COPY[id]! })),
          // Defensive extra option NOT declared in allowedOptionIds — the
          // form must never render it.
          ...(overrides.extraOption ? [{ id: 'sneaky', label: '越权选项', description: '不在允许集合里' }] : []),
        ],
      },
    ],
    ...(decision ? { appDecision: decision } : {}),
  }
}

interface Harness {
  onSubmitCalls: Array<unknown>
  onCancelCalls: Array<string>
  submit: (response: unknown) => Promise<void> | void
  cancel: (requestId: string) => Promise<void> | void
}

function renderQuestion(props: Partial<QuestionRequestProps> & { request?: QuestionRequestType } = {}) {
  const harness: Harness = {
    onSubmitCalls: [],
    onCancelCalls: [],
    submit: (response: unknown) => {
      harness.onSubmitCalls.push(response)
    },
    cancel: (requestId: string) => {
      harness.onCancelCalls.push(requestId)
    },
  }
  const merged: QuestionRequestProps = {
    request: makeRequest(),
    onSubmit: (response) => harness.submit(response),
    onCancel: (requestId) => harness.cancel(requestId),
    ...props,
  }
  const view = render(
    createElement(I18nextProvider, { i18n }, createElement(TypedQuestionRequest, merged)),
  )
  return { view, harness, props: merged }
}

function option(testId: string) {
  return screen.getByTestId(testId) as HTMLButtonElement
}

const OVERWRITE = 'question-option-app-overwrite'
const RENAME = 'question-option-app-rename'
const CANCEL_OPT = 'question-option-app-cancel'
const CONFIRM = 'question-confirm'
const NEXT = 'question-next'
const BACK = 'question-back'
const CANCEL_BTN = 'question-cancel'
const FOLLOWUP_INPUT = 'question-followup-input-app'

beforeEach(() => {
  i18n.changeLanguage?.('zh-Hans')
})

afterEach(() => {
  cleanup()
  i18n.changeLanguage?.('zh-Hans')
})

describe('QuestionRequest app decision — P14 no 「其他」 + allowed options only', () => {
  it('renders the header/question copy from questions[0] and NEVER the Other option or input', () => {
    renderQuestion()
    expect(screen.getByTestId('question-request')).toBeDefined()
    expect(screen.getByText('项目里已有同名技能「部署助手」，这次怎么处理？')).toBeDefined()
    expect(option(OVERWRITE)).toBeDefined()
    expect(option(RENAME)).toBeDefined()
    expect(option(CANCEL_OPT)).toBeDefined()
    expect(screen.queryByTestId('question-option-app-__other__')).toBeNull()
    expect(screen.queryByTestId('question-other-input-app')).toBeNull()
  })

  it('filters options against allowedOptionIds (a non-declared option never renders)', () => {
    renderQuestion({ request: makeRequest({ extraOption: true }) })
    expect(screen.queryByTestId('question-option-app-sneaky')).toBeNull()
    expect(option(RENAME)).toBeDefined()
  })

  it('stays a single-select question (no multi-select tag, no step counter for one question)', () => {
    renderQuestion()
    expect(screen.queryByTestId('question-step-counter')).toBeNull()
  })
})

describe('QuestionRequest app decision — direct choices (install/cancel kind)', () => {
  function installConfirmRequest(): QuestionRequestType {
    return makeRequest({
      appDecision: {
        appDecisionVersion: 1,
        kind: 'skill_install_confirm',
        transferId: 'dt-2',
        projectName: '示例项目',
        manifest: { kind: 'skill_package', name: '周报助手', fileCount: 3, totalBytes: 10240 },
        allowedOptionIds: ['install', 'cancel'],
      },
    })
  }

  it('install submits the option alone — no text key rides (D13 #8 one-shot shape)', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion({ request: installConfirmRequest() })
    await act(async () => {
      await user.click(option('question-option-app-install'))
    })
    await waitFor(() => expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toEqual({
      requestId: 'q-app-1',
      answers: [{ questionId: 'app', selectedOptionIds: ['install'] }],
    })
  })

  it('cancel choice submits selectedOptionIds [cancel] with no text', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion({ request: installConfirmRequest() })
    await act(async () => {
      await user.click(option('question-option-app-cancel'))
    })
    await waitFor(() => expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toEqual({
      requestId: 'q-app-1',
      answers: [{ questionId: 'app', selectedOptionIds: ['cancel'] }],
    })
  })

  it('「暂不回答」 rides the SAME cancel path (onCancel with requestId, no answer)', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion()
    await act(async () => {
      await user.click(screen.getByTestId(CANCEL_BTN))
    })
    await waitFor(() => expect(harness.onCancelCalls).toEqual(['q-app-1']))
    expect(harness.onSubmitCalls).toHaveLength(0)
  })
})

describe('QuestionRequest app decision — rename follow-up (two steps, ≤256 required)', () => {
  it('selecting rename swaps the primary button to 「下一步」; the text step shows the box + 「上一步」', async () => {
    const user = userEvent.setup({ document: window.document })
    renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    expect(screen.getByTestId(NEXT)).toBeDefined()
    expect(screen.queryByTestId(FOLLOWUP_INPUT)).toBeNull()
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    expect((screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement).maxLength).toBe(256)
    expect(screen.getByTestId(BACK)).toBeDefined()
  })

  it('empty required text: confirm disabled + in-form hint; nothing submits', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(true)
    expect(screen.getByTestId('question-status').textContent).toContain('新名字必填')
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    expect(harness.onSubmitCalls).toHaveLength(0)
  })

  it('a valid new name submits choice + text in ONE answer', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    const input = screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement
    await act(async () => {
      await user.type(input, '部署助手 v2')
    })
    await waitFor(() => expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toEqual({
      requestId: 'q-app-1',
      answers: [{ questionId: 'app', selectedOptionIds: ['rename'], text: '部署助手 v2' }],
    })
  })

  it('an over-long name (paste past maxLength) shows the hint and blocks submit', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    const input = screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement
    await act(async () => {
      fireEventChange(input, 'x'.repeat(257))
    })
    expect(screen.getByTestId('question-status').textContent).toContain('不超过 256 个字符')
    expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(true)
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    expect(harness.onSubmitCalls).toHaveLength(0)
  })

  it('「上一步」 returns to the options step with the selection (and the typed text) preserved', async () => {
    const user = userEvent.setup({ document: window.document })
    renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    await act(async () => {
      await user.type(screen.getByTestId(FOLLOWUP_INPUT), '部署助手 v2')
    })
    await act(async () => {
      await user.click(screen.getByTestId(BACK))
    })
    expect(screen.queryByTestId(FOLLOWUP_INPUT)).toBeNull()
    expect(option(RENAME).getAttribute('aria-checked')).toBe('true')
    // Re-entering the step restores the kept text.
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    expect((screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement).value).toBe('部署助手 v2')
  })

  it('switching to a different option inside the text step drops back to the options step', async () => {
    const user = userEvent.setup({ document: window.document })
    renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    expect(screen.getByTestId(FOLLOWUP_INPUT)).toBeDefined()
    await act(async () => {
      await user.click(option(CANCEL_OPT))
    })
    expect(screen.queryByTestId(FOLLOWUP_INPUT)).toBeNull()
    expect(option(CANCEL_OPT).getAttribute('aria-checked')).toBe('true')
    // cancel needs no follow-up → the primary button is the confirm again.
    expect(screen.queryByTestId(NEXT)).toBeNull()
  })
})

describe('QuestionRequest app decision — overwrite note (≤500, required without direct edit)', () => {
  it('overwrite with canDirectEdit=false goes through the note step; empty shows the note hint', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion()
    await act(async () => {
      await user.click(option(OVERWRITE))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    expect((screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement).maxLength).toBe(500)
    expect(screen.getByTestId('question-status').textContent).toContain('修改说明必填')
    await act(async () => {
      await user.type(screen.getByTestId(FOLLOWUP_INPUT), '更新安装步骤')
    })
    await waitFor(() => expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toEqual({
      requestId: 'q-app-1',
      answers: [{ questionId: 'app', selectedOptionIds: ['overwrite'], text: '更新安装步骤' }],
    })
  })

  it('overwrite with canDirectEdit=true (no note spec) submits directly without a text step', async () => {
    const user = userEvent.setup({ document: window.document })
    const { harness } = renderQuestion({
      request: makeRequest({ appDecision: conflictAppDecision({ canDirectEdit: true, followUp: { rename: { required: true, maxChars: 256 } } }) }),
    })
    await act(async () => {
      await user.click(option(OVERWRITE))
    })
    // No follow-up declared for this member's overwrite → straight confirm.
    expect(screen.queryByTestId(NEXT)).toBeNull()
    await waitFor(() => expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(false))
    await act(async () => {
      await user.click(screen.getByTestId(CONFIRM))
    })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toEqual({
      requestId: 'q-app-1',
      answers: [{ questionId: 'app', selectedOptionIds: ['overwrite'] }],
    })
  })
})

describe('QuestionRequest app decision — restore reset (session switch back, D13 #9)', () => {
  it('a restored question (NEW object, SAME requestId) clears local input and resets the follow-up step', async () => {
    const user = userEvent.setup({ document: window.document })
    const { view, props } = renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    await act(async () => {
      await user.type(screen.getByTestId(FOLLOWUP_INPUT), '部署助手 v2')
    })
    expect((screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement).value).toBe('部署助手 v2')

    // The persisted pendingQuestion comes back from the snapshot as a fresh
    // object with the same requestId — the form must reset, not restore text.
    const restored = makeRequest({ requestId: 'q-app-1' })
    await act(async () => {
      view.rerender(createElement(I18nextProvider, { i18n }, createElement(TypedQuestionRequest, { ...props, request: restored })))
    })
    expect(screen.queryByTestId(FOLLOWUP_INPUT)).toBeNull()
    expect(option(RENAME).getAttribute('aria-checked')).toBe('false')
    expect((screen.getByTestId(CONFIRM) as HTMLButtonElement).disabled).toBe(true)
  })

  it('a live re-render with the SAME object keeps local state (typing never resets)', async () => {
    const user = userEvent.setup({ document: window.document })
    const { view, props, harness } = renderQuestion()
    await act(async () => {
      await user.click(option(RENAME))
    })
    await act(async () => {
      await user.click(screen.getByTestId(NEXT))
    })
    await act(async () => {
      await user.type(screen.getByTestId(FOLLOWUP_INPUT), '部署助手 v2')
    })
    expect((screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement).value).toBe('部署助手 v2')
    expect(option(RENAME).getAttribute('aria-checked')).toBe('true')
    await act(async () => {
      view.rerender(createElement(I18nextProvider, { i18n }, createElement(TypedQuestionRequest, { ...props })))
    })
    expect(option(RENAME).getAttribute('aria-checked')).toBe('true')
    expect((screen.getByTestId(FOLLOWUP_INPUT) as HTMLInputElement).value).toBe('部署助手 v2')
    expect(harness.onSubmitCalls).toHaveLength(0)
  })
})

function fireEventChange(element: HTMLElement, value: string) {
  const event = new Event('change', { bubbles: true })
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set
  setter?.call(element, value)
  element.dispatchEvent(event)
}

// ==========================================================================
// POO-332 T4 — the two UPLOAD decision kinds ride the SAME form: the
// main process builds the question/labels per kind (chat.appDecision.option
// .upload.* / .fileConflict.*); the form stays kind-agnostic — no 「其他」,
// only the allowed options, single select, one-shot submit.
// ==========================================================================
describe('QuestionRequest app decision — POO-332 upload kinds', () => {
  function uploadRequest(kind: 'upload_confirm' | 'file_conflict'): QuestionRequestType {
    const options = kind === 'upload_confirm'
      ? [
        { id: 'upload', label: '上传', description: '把这些文件传到项目文件库' },
        { id: 'cancel', label: '先不上传', description: '不上传，项目文件库无变化' },
      ]
      : [
        { id: 'replace', label: '替换为新版本', description: '给现有同名文件上传新版本' },
        { id: 'create', label: '新建一个', description: '保留现有文件，另传一份' },
        { id: 'cancel', label: '先不上传', description: '同名文件不上传，其余不受影响' },
      ]
    const appDecision = {
      appDecisionVersion: 1 as const,
      kind,
      transferId: 'dt-up-1',
      projectName: '示例项目',
      manifest: { kind: 'file_batch' as const, name: '报告.md', fileCount: 2, totalBytes: 30 },
      allowedOptionIds: options.map(o => o.id),
      ...(kind === 'file_conflict' ? { conflicts: [{ name: '报告.md', assetId: 'as-1', revision: 4 }] } : {}),
    }
    return {
      requestId: 'q-up-1',
      sessionId: 's-1',
      createdAt: Date.now(),
      questions: [{
        id: 'app',
        header: kind === 'upload_confirm' ? '上传文件' : '同名文件',
        question: kind === 'upload_confirm'
          ? '要把 2 个文件上传到项目文件库「示例项目」吗？'
          : '项目文件库里已有「报告.md」，这次上传怎么处理？',
        options,
      }],
      appDecision,
    }
  }

  it('upload_confirm: the header/question render, options are the closed upload/cancel set, submit rides ids only', async () => {
    const { harness } = renderQuestion({ request: uploadRequest('upload_confirm') })
    expect(screen.getByTestId('question-request').textContent).toContain('上传文件')
    expect(screen.getByTestId('question-request').textContent).toContain('要把 2 个文件上传到项目文件库「示例项目」吗？')
    const uploadBtn = option('question-option-app-upload')
    expect(option('question-option-app-cancel').textContent).toContain('先不上传')
    // P14: no free-text Other on an app decision.
    expect(screen.queryByTestId('question-option-app-__other__')).toBeNull()
    await act(async () => { uploadBtn.click() })
    await act(async () => { (screen.getByTestId(CONFIRM) as HTMLButtonElement).click() })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toMatchObject({
      requestId: 'q-up-1',
      answers: [{ questionId: 'app', selectedOptionIds: ['upload'] }],
    })
  })

  it('file_conflict: the three-choice shape renders and a choice submits as ids', async () => {
    const { harness } = renderQuestion({ request: uploadRequest('file_conflict') })
    expect(screen.getByTestId('question-request').textContent).toContain('同名文件')
    expect(option('question-option-app-replace').textContent).toContain('替换为新版本')
    expect(option('question-option-app-create').textContent).toContain('新建一个')
    // P15 (丙卡出入 #3): 「新建一个」 does NOT claim 自动改名.
    expect(option('question-option-app-create').textContent).not.toContain('自动改名')
    await act(async () => { option('question-option-app-replace').click() })
    await act(async () => { (screen.getByTestId(CONFIRM) as HTMLButtonElement).click() })
    await waitFor(() => expect(harness.onSubmitCalls).toHaveLength(1))
    expect(harness.onSubmitCalls[0]).toMatchObject({
      answers: [{ questionId: 'app', selectedOptionIds: ['replace'] }],
    })
  })
})
