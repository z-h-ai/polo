/** POO-402 U2 — the composer's 「+」 flat panel and the compact drawer,
 * driven through the REAL FreeFormInput (isolated harness, same pattern as
 * FreeFormInput.submit-gate.isolated.ts).
 *
 * Proven here: the flat panel opens on 「+」 with the three groups, upload →
 * the hidden file input, 引用资料 → the `@` handed to the project-file
 * popover, a picked skill (and a second one) landing in the composer body as
 * `[skill:slug] ` mentions, the 「创建技能…」 tail callback, the empty-group
 * tail-only shape, the prompts group (pick / create / failure / loading /
 * disabled), Esc closing with focus back to the composer, the 规则 01 width
 * clamp, the compact drawer's single grouped view, and the `$` trigger rule
 * at the composer level (opens on `$fb`, not on `US$10`, closes with no
 * hits).
 *
 * Still riding this suite: the callable directory's scope-keyed in-flight
 * dedup (修正单 2 N1 — the atom test), the PLUS-08 boundary assertions (N4),
 * the REAL onCompositionInput wiring (N10), P2-4 (prompts atom), P3-15 (the
 * 「+」 pick leaves no typed-token residue), P3-17 (the `/` panel's tier
 * sort) and the `$` composer-level suite (POO-397 — rewritten by POO-402 U3
 * together with the `$` flat panel). */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { createElement } from 'react'
import type { ReactElement } from 'react'
import type { ProjectCallableSkill } from '@polo-ai/shared/protocol'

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

mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: 'data:application/javascript,' }))
mock.module('@sentry/electron/renderer', () => new Proxy({}, { get: () => () => {} }))

// --- The composer's editable stub: renders the REAL value prop, fires the
// real onInput/onKeyDown/onInputChange props, and forwards the ref so the
// composer's richInputRef reads live value/caret (a plain function component
// drops the ref — the whole `$`/mention caret path reads it).
// POO-414 review round 2: the stub mirrors the REAL RichTextInputHandle's
// composition contract — a composing frame updates what the editor RENDERS
// (DOM text + caret, visible ONLY through getRenderedInput) while the
// committed `value`/`selectionStart` refs stay on the last confirmed frame. ---
const stubState = { value: '', caret: 0, focusCount: 0, renderedValue: null as string | null, renderedCaret: null as number | null }
const latestInputProps: { current: Record<string, ((...args: unknown[]) => unknown) | undefined> | null } = { current: null }

const { forwardRef, useImperativeHandle, useRef } = await import('react')
const RichTextInputStub = forwardRef((props: Record<string, unknown>, ref) => {
  latestInputProps.current = {
    ...(props as Record<string, ((...args: unknown[]) => unknown) | undefined>),
    onCompositionInput: (value: unknown, caret: unknown) => {
      // The editor side of the composition companion: the frame becomes what
      // the editor draws; the composer's handler (hook feed) runs after.
      stubState.renderedValue = value as string
      stubState.renderedCaret = caret as number
      ;(props.onCompositionInput as ((...args: unknown[]) => unknown) | undefined)?.(value, caret)
    },
  } as never
  const hostRef = useRef<HTMLDivElement | null>(null)
  useImperativeHandle(ref, () => ({
    focus: () => { stubState.focusCount++ },
    blur: () => {},
    setSelectionRange: (start: number) => { stubState.caret = start },
    get value() { return (props.value as string) ?? '' },
    get selectionStart() { return stubState.caret },
    getRenderedInput: () => ({
      value: stubState.renderedValue ?? ((props.value as string) ?? ''),
      selectionStart: stubState.renderedCaret ?? stubState.caret,
    }),
    getBoundingClientRect: () => ({ left: 20, top: 600, right: 620, bottom: 660, width: 600, height: 60, x: 20, y: 600, toJSON: () => ({}) }) as unknown as DOMRect,
    getCaretRect: () => ({ left: 40, top: 620, right: 41, bottom: 636, width: 1, height: 16, x: 40, y: 620, toJSON: () => ({}) }) as unknown as DOMRect,
    // POO-619 COR-04: the real handle exposes the execCommand-based paths;
    // this stub has no live DOM editor, so they decline (false) and the
    // composer keeps its controlled-write fallback — the value contract the
    // assertions below read is unchanged.
    insertMentionBadge: () => false,
    applyLocalTextEdit: () => false,
    // POO-618 CM-06: the REAL handle exposes the live editable div — the
    // composer's document-level ⌘Enter catch reads it to stand down for
    // editor-path events. A null here would defeat that guard.
    get element() { return hostRef.current },
  }))
  return createElement('div', {
    ref: hostRef,
    'data-testid': 'rich-input-stub',
    tabIndex: 0,
    onKeyDown: (e: KeyboardEvent) => (props.onKeyDown as ((ke: KeyboardEvent) => void) | undefined)?.(e),
  }, (props.value as string) ?? '')
})

mock.module('@/components/ui/rich-text-input', () => ({
  RichTextInput: RichTextInputStub,
}))

mock.module('@/components/ServerDirectoryBrowser', () => ({ ServerDirectoryBrowser: () => null }))
mock.module('@/components/app-shell/AttachmentPreview', () => ({
  AttachmentPreview: (props: { attachments?: unknown[] }) =>
    createElement('div', { 'data-testid': 'attachment-preview-stub', 'data-count': String(props.attachments?.length ?? 0) }),
}))
mock.module('@/components/chat/ElementReferenceChips', () => ({ ElementReferenceChips: () => null }))
mock.module('@/components/project-context/ProjectAssetChip', () => ({ ProjectAssetDraftChips: () => null }))

// The @ project-file popover — the 引用资料 entry hands the new `@`
// trigger HERE; the stub records the handoff (its real behavior is POO-196's).
const assetStub = {
  openCalls: [] as Array<{ value: string; caret: number }>,
  closeCount: 0,
}
mock.module('@/components/project-context/AssetMentionPopover', () => ({
  AssetMentionPopover: () => null,
  useAssetMention: () => ({
    isOpen: false,
    handleInputChanged: (value: string, caret: number) => {
      assetStub.openCalls.push({ value, caret })
      return /@[^\s@]*$/.test(value.slice(0, caret))
    },
    handleKeyDown: () => false,
    choose: () => {},
    chooseActive: () => {},
    close: () => { assetStub.closeCount++ },
  }),
}))
mock.module('@/components/ui/EditPopover', () => ({ EditPopover: () => null, getEditConfig: () => null }))
mock.module('@/components/ui/label-icon', () => ({ LabelIcon: () => createElement('span') }))
mock.module('@/context/EscapeInterruptContext', () => ({
  useEscapeInterrupt: () => ({ showEscapeOverlay: false }),
  EscapeInterruptProvider: (props: { children?: React.ReactNode }) => props.children ?? null,
}))
mock.module('@/components/app-shell/input/ToolbarStatusSlot', () => ({ ToolbarStatusSlot: () => null }))

// The generic `@` mention menu keeps its REAL hook — only the float
// component is captured, so a test can read the `sections` prop (the
// generic menu's data source) straight off the wire (修正单 2 N4).
const mentionMenuModule = await import('@/components/ui/mention-menu')
const capturedInlineMentionProps: { current: Record<string, unknown> | null } = { current: null }
mock.module('@/components/ui/mention-menu', () => ({
  ...mentionMenuModule,
  InlineMentionMenu: (props: Record<string, unknown>) => {
    capturedInlineMentionProps.current = props
    return null
  },
}))

const { TooltipProvider } = await import('@polo-ai/ui')
const { cleanup, fireEvent, render, screen, waitFor, act } = await import('@testing-library/react')
const { I18nextProvider } = await import('react-i18next')
const { FreeFormInput } = await import('../FreeFormInput')

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: '🚀', source: 'project', skillId: 'id-1', spaceName: null },
  { slug: 'weekly-report', name: '整理本周周报', description: '把本周会话整理成周报', icon: null, source: 'project', skillId: 'id-2', spaceName: null },
]

interface Handlers {
  submissions: Array<{ message: string; skills?: string[] }>
  createSkillCalls: number
  inputChanges: string[]
}

function harness(extra: Record<string, unknown> = {}) : { handlers: Handlers; unmount: () => void } {
  const handlers: Handlers = {
    submissions: [],
    createSkillCalls: 0,
    inputChanges: [],
  }
  const props = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    onSubmit: (message: string, _a?: unknown, skills?: string[]) => { handlers.submissions.push({ message, skills }) },
    onInputChange: (value: string) => { handlers.inputChanges.push(value) },
    composerSkills: SKILLS,
    onCreateSkill: () => { handlers.createSkillCalls++ },
    ...extra,
  }
  stubState.value = (props.inputValue as string) ?? ''
  stubState.caret = stubState.value.length
  const view = render(
    createElement(TooltipProvider, null,
      createElement(I18nextProvider, { i18n },
        createElement(FreeFormInput, props as never),
      ),
    ),
  )
  return { handlers, unmount: view.unmount }
}

/** The composer's LIVE body text (read off the stub's rendered value — the
 * same string the real editor would carry). */
function composerValue(): string {
  return (latestInputProps.current?.value as unknown as string) ?? stubState.value
}

/** Types into the composer through the real onInput path (value + caret).
 * Normal input updates what the editor renders AND the committed frame —
 * clear the composing-frame record so getRenderedInput tracks the value. */
function typeComposerText(text: string, caret?: number) {
  stubState.value = text
  stubState.caret = caret ?? text.length
  stubState.renderedValue = null
  stubState.renderedCaret = null
  const props = latestInputProps.current
  act(() => {
    ;(props?.onInput as ((value: string, caret: number) => void) | undefined)?.(text, stubState.caret)
    ;(props?.onChange as ((value: string) => void) | undefined)?.(text)
  })
}

beforeEach(() => {
  document.body.innerHTML = ''
  stubState.value = ''
  stubState.caret = 0
  stubState.focusCount = 0
  stubState.renderedValue = null
  stubState.renderedCaret = null
  assetStub.openCalls.length = 0
  assetStub.closeCount = 0
  latestInputProps.current = null
})

afterEach(() => {
  cleanup()
})

describe('POO-402 「+」 扁平面板', () => {
  it('clicking 「+」 opens the flat panel with the three groups (no drill-down row)', () => {
    harness()
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()
    expect(screen.getByTestId('composer-plus-upload').textContent).toContain('上传文件')
    expect(screen.getByTestId('composer-plus-mention-file').textContent).toContain('引用资料')
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    // The old two-level surface is gone.
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
    expect(screen.queryByTestId('composer-plus-skills')).toBeNull()
    expect(screen.queryByTestId('composer-plus-layer')).toBeNull()
    // 底部提示行（规则 07）。
    expect(screen.getByTestId('flat-footer').textContent).toContain('资料')
  })

  it('the upload row drives the EXISTING hidden file input (limits unchanged)', () => {
    harness()
    let fileInputClicks = 0
    document.addEventListener('click', (e) => {
      const target = e.target as HTMLElement
      if (target instanceof HTMLInputElement && target.type === 'file') fileInputClicks++
    })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-upload'))
    expect(fileInputClicks).toBe(1)
    // The panel closed after acting.
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
  })

  it('引用资料 inserts `@` at the caret and hands the trigger to the project-file popover', async () => {
    harness({ inputValue: '帮我核对' })
    typeComposerText('帮我核对')
    assetStub.openCalls.length = 0
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-mention-file'))
    // The typing path also feeds the popover — the MENU action is the LAST
    // handoff and it carries the inserted `@`.
    await waitFor(() => expect(assetStub.openCalls.length).toBeGreaterThan(0))
    const last = assetStub.openCalls[assetStub.openCalls.length - 1]!
    expect(last.value).toBe('帮我核对@')
    // The popover owns the trigger from the caret where `@` landed.
    expect(last.caret).toBe(5)
  })

  it('real pointer sequence (mousedown → click) picks a skill row in the panel', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    const row = (screen.getAllByTestId('skill-picker-row'))
      .find(r => r.getAttribute('title')?.startsWith('发布检查清单'))!
    // The REAL user sequence: mousedown first, then click. The mousedown must
    // NOT count as an outside click, or the panel closes under the pointer
    // and the click is lost.
    fireEvent.mouseDown(row)
    fireEvent.click(row)
    expect(composerValue()).toBe('[skill:release-checklist] ')
  })

  it('a picked skill (and a second one) land in the composer body as mentions', async () => {
    const { handlers } = harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click((screen.getAllByTestId('skill-picker-row')).find(r => r.getAttribute('title')?.startsWith('发布检查清单'))!)
    expect(composerValue()).toBe('[skill:release-checklist] ')
    // Let the pick's caret-restore timer fire before the next pick.
    await new Promise(r => setTimeout(r, 10))

    // Second pick — one message may carry multiple mentions.
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click((screen.getAllByTestId('skill-picker-row')).find(r => r.getAttribute('title')?.startsWith('整理本周周报'))!)
    expect(composerValue()).toBe('[skill:release-checklist] [skill:weekly-report] ')

    // The submit-time parser recognizes BOTH inserted mentions — the message
    // carries both slugs in insertion order.
    typeComposerText(composerValue())
    const form = document.querySelector('form')!
    fireEvent.submit(form)
    expect(handlers.submissions.length).toBe(1)
    expect(handlers.submissions[0]?.skills).toEqual(['release-checklist', 'weekly-report'])
  })

  // POO-403 U4: the tail row is the guided create entry — the host
  // publishes the bus event, the shell navigates.
  it('「创建技能…」 calls the guided-create callback and closes the panel', () => {
    const { handlers } = harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(handlers.createSkillCalls).toBe(1)
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
  })

  it('a project with no skills keeps the 技能 group with ONLY the add tail row', () => {
    harness({ composerSkills: [] })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.queryAllByTestId('skill-picker-row')).toHaveLength(0)
    expect(screen.getByTestId('skill-picker-add')).toBeTruthy()
  })

  it('Esc closes the panel and returns focus to the composer', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
    expect(stubState.focusCount).toBeGreaterThan(0)
  })

  it('a mousedown OUTSIDE the panel closes it; inside keeps it open', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseDown(screen.getByTestId('composer-plus-upload'))
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()
    fireEvent.mouseDown(document.body)
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
  })
})

describe('POO-306 `$` skill panel at the composer level', () => {
  // POO-414 lazy-matcher semantics: this is the cold-start path — `fb` has NO
  // substring hit, so while pinyin-pro is still loading the panel stays
  // closed; the hook's preload kick + landing re-evaluation must upgrade the
  // zero-row query into the pinyin result WITHOUT another keystroke.
  it('typing `$fb` opens the panel with 发布检查清单; Enter inserts the mention', async () => {
    harness()
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    expect(screen.getByTestId('inline-skill-mention').textContent).toContain('发布检查清单')

    fireEvent.keyDown(document, { key: 'Enter' })
    await waitFor(() => expect(screen.queryByTestId('inline-skill-mention')).toBeNull())
    expect(composerValue()).toBe('[skill:release-checklist] ')
    expect(composerValue()).toBe('[skill:release-checklist] ')
  })

  it('US$10 does NOT open the panel', () => {
    harness()
    typeComposerText('成本 US$10')
    expect(screen.queryByTestId('inline-skill-mention')).toBeNull()
  })

  it('no hits → the panel stays closed (form submit reaches the send path)', () => {
    const { handlers } = harness()
    typeComposerText('$qx')
    expect(screen.queryByTestId('inline-skill-mention')).toBeNull()
    const form = document.querySelector('form')!
    fireEvent.submit(form)
    expect(handlers.submissions.length).toBe(1)
  })

  // POO-414 lazy-matcher semantics: the first pinyin-only query waits for the
  // landing upgrade (async); once the module is in, later filters are sync.
  it('typing after `$` filters through the pinyin matcher (fb)', async () => {
    harness()
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')?.textContent).toContain('发布检查清单'))
    // Continue typing a different prefix — the panel tracks the filter.
    typeComposerText('$fb', 1)
    typeComposerText('$发', 2)
    // The module landed above: filtering now runs on the sync substring tiers.
    expect(screen.getByTestId('inline-skill-mention')?.textContent).toContain('发布检查清单')
  })

  it('PLUS-08 boundary: the generic `@` data source carries NO composer skills, and the popover stub owns the `@` handoff (修正单 2 N4)', () => {
    // The ORIGINAL counter-example typed `@发布` and asserted DOM absence —
    // vacuous here: the popover stub CLAIMS the `@` trigger
    // (handleInputChanged returns true), FreeFormInput suppresses the
    // generic inline mention update, and the absence assertions passed no
    // matter what the generic menu's data source contained. Boundary
    // assertions instead:
    const personalSkills = [
      {
        slug: 'personal-deploy',
        metadata: { name: '个人部署技能', description: '' },
        content: '',
        path: '',
        source: 'workspace' as const,
      },
    ]
    harness({ skills: personalSkills })

    // (a) Data-source boundary: the generic `@` menu is fed by FreeFormInput's
    // raw `skills` prop ONLY — the composer's callable directory rides the
    // dedicated `composerSkills` prop ($ panel / + menu / badge merge) and
    // must not leak into these sections.
    typeComposerText('随便输入')
    const props = capturedInlineMentionProps.current
    expect(props).toBeTruthy()
    const sections = props!.sections as Array<{ id: string; items?: Array<{ id?: string }> }>
    const skillItems = (sections.find(s => s.id === 'skills')?.items ?? []).map(i => i.id)
    expect(skillItems).toContain('personal-deploy')
    expect(skillItems).not.toContain('release-checklist')
    expect(skillItems).not.toContain('weekly-report')

    // (b) Harness boundary, made explicit: the `@` handoff IS claimed by the
    // project-file popover stub (POO-196 owns `@` in project sessions) — the
    // pinned reason a DOM-level leakage check in THIS harness can't fire.
    typeComposerText('@发布')
    const last = assetStub.openCalls[assetStub.openCalls.length - 1]
    expect(last?.value).toBe('@发布')
    expect(last?.caret).toBe(3)
  })

  it('the composer wires onCompositionInput to the editor and it drives the `$` hook without writing the value (修正单 2 N10)', async () => {
    // The composition isolation test in skill-mention-menu.test.ts re-plumbs
    // the hook manually; THIS assertion rides FreeFormInput's REAL wiring —
    // the editor stub receives the composer's own handleCompositionInput and
    // a composing frame forwarded through it opens the `$` panel.
    const { handlers } = harness()
    expect(typeof latestInputProps.current?.onCompositionInput).toBe('function')

    act(() => {
      ;(latestInputProps.current!.onCompositionInput as (value: string, caret: number) => void)('$fb', 3)
    })
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    expect(screen.getByTestId('inline-skill-mention').textContent).toContain('发布检查清单')
    // Mid-composition the composer writes NOTHING: the controlled value and
    // the onInputChange persistence path stay untouched.
    expect(composerValue()).toBe('')
    expect(handlers.inputChanges).toEqual([])
  })

  // P2-2 — the SAME composition frame feeds the `/` panel: the pinyin buffer
  // behind `/zlbz` filters the prompt group while the IME is still composing.
  it('a composing frame behind `/zlbz` filters the prompt group through the REAL onCompositionInput (P2-2)', async () => {
    const { handlers } = harness({ promptTemplates: PROMPTS })
    expect(typeof latestInputProps.current?.onCompositionInput).toBe('function')

    act(() => {
      ;(latestInputProps.current!.onCompositionInput as (value: string, caret: number) => void)('/zlbz', 5)
    })
    await waitFor(() => expect(document.querySelector('[data-inline-menu]')).toBeTruthy())
    const menu = document.querySelector('[data-inline-menu]')!
    expect(menu.textContent).toContain('整理本周周报')
    expect(menu.textContent).not.toContain('发布检查清单')
    // Mid-composition the composer writes NOTHING (same discipline as the `$`
    // frame above).
    expect(composerValue()).toBe('')
    expect(handlers.inputChanges).toEqual([])
  })

  // NOTE: the 「加载中按 Esc，落地后不弹」 host-Esc case does NOT live here —
  // by the time any `$fb` test runs, an earlier test in THIS process has
  // already landed the shared pinyin module, so the zero-row armed window is
  // unobservable and the case cannot discriminate. It runs in its own cold
  // process: FreeFormInput.composer-esc.isolated.ts.
})

// ============================================================================
// POO-618 Q5 — ⌘/Ctrl+Enter is the SEND shortcut at every moment: every
// floating panel branch (asset popover, generic @, slash, #, $) and the 「+」
// panel branch yield the modifier combo straight to the send gate. The 「+」
// branch previously preventDefault'ed even ⌘Enter (a dead send while the
// panel floated).
// ============================================================================
describe('POO-618 ⌘Enter — panels yield to the send shortcut (SHF-05)', () => {
  it('⌘Enter with the `$` panel open sends the draft and does NOT pick a skill row', async () => {
    const { handlers } = harness()
    typeComposerText('正文 $fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())

    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter', metaKey: true })
    // The send went through — once, with the untouched draft.
    expect(handlers.submissions).toHaveLength(1)
    expect(handlers.submissions[0]?.message).toContain('正文')
    // The modifier combo was NOT a row pick: no mention got inserted.
    expect(composerValue()).not.toContain('[skill:')
  })

  it('⌘Enter with the 「+」 panel open sends (the old dead-send branch is gone)', () => {
    const { handlers } = harness()
    typeComposerText('带正文的草稿')
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()

    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter', metaKey: true })
    expect(handlers.submissions).toHaveLength(1)
  })

  it('plain Enter with a panel open still belongs to the panel (no send)', async () => {
    const { handlers } = harness()
    typeComposerText('正文 $fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())

    fireEvent.keyDown(screen.getByTestId('rich-input-stub'), { key: 'Enter' })
    expect(handlers.submissions).toHaveLength(0)
    // The panel picked the highlighted row instead.
    expect(composerValue()).toContain('[skill:release-checklist]')
  })
})

// ============================================================================
// 修正单 2 N1 — the callable directory's in-flight dedup is scope-keyed.
// Lives in THIS card-listed composer suite (the directory atom is the
// composer's data source; no separate atom test file is in the card's file
// list). ChatDisplay renders the conversation WITHOUT a React key, so ONE
// hook instance survives a project switch — an unkeyed in-flight guard
// swallows the NEW project's first load behind the OLD project's request.
// ============================================================================
const { useProjectCallableSkills } = await import('@/atoms/projectCallableSkills')
type CallableSkillsScope = Parameters<typeof useProjectCallableSkills>[0] extends (infer S | null) ? S : never

describe('N1 — project switch while project A is in flight', () => {
  it('A still pending → switch to B: B MUST issue its own request', async () => {
    const calls: string[] = []
    const resolvers = new Map<string, () => void>()
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
      pskillListCallable: (input: { projectId: string }) => new Promise<void>((resolve) => {
        calls.push(input.projectId)
        resolvers.set(input.projectId, resolve)
      }),
    }

    function Probe({ scope }: { scope: CallableSkillsScope | null }) {
      const { skills } = useProjectCallableSkills(scope)
      return createElement('div', { 'data-testid': 'callable-probe' }, `skills=${skills.length}`)
    }

    const scopeA: CallableSkillsScope = { workspaceId: 'ws-n1', productSpaceId: 'sp-n1', projectId: 'proj-A' }
    const scopeB: CallableSkillsScope = { ...scopeA, projectId: 'proj-B' }
    const view = render(createElement(Probe, { scope: scopeA }))
    try {
      // Project A's request is issued and left PENDING.
      await waitFor(() => expect(calls).toEqual(['proj-A']))

      // Switch the scope IN PLACE — the same hook instance, exactly how
      // ChatDisplay reuses the conversation across projects (no React key).
      act(() => { view.rerender(createElement(Probe, { scope: scopeB })) })

      // B must issue its OWN request even though A is still in flight —
      // an unkeyed in-flight guard never runs it and B's first directory
      // load stays empty until some unrelated refetch happens to fire.
      await waitFor(() => expect(calls).toEqual(['proj-A', 'proj-B']), { timeout: 500 })
    } finally {
      for (const resolve of resolvers.values()) resolve()
      view.unmount()
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })
})

// ============================================================================
// P2-4 — the PROMPTS directory atom: in-flight loads are shared PER SCOPE
// KEY across every mounted hook instance (mount + focus + view-open stacking
// used to fire one request per instance), and a conditional 304
// (`notModified`) keeps the last-good list. Same listed-suite placement as
// N1 above: the atom is the composer surfaces' data source.
// ============================================================================
const { useProjectPrompts } = await import('@/atoms/projectPrompts')
type PromptsScope = Parameters<typeof useProjectPrompts>[0] extends (infer S | null) ? S : never

describe('P2-4 — prompts atom: per-scope in-flight dedup + 304 last-good', () => {
  it('two consumers mounted on ONE scope share the in-flight load (exactly one ppromptList call)', async () => {
    const calls: string[] = []
    let resolveList: (() => void) | null = null
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
      ppromptList: (input: { projectId: string }) => new Promise((resolve) => {
        calls.push(input.projectId)
        resolveList = () => resolve({
          contractVersion: 1,
          projectId: input.projectId,
          revision: 'r1',
          canReview: false,
          prompts: [],
        })
      }),
    }

    const scope: PromptsScope = { workspaceId: 'ws-p24', productSpaceId: 'sp-p24', projectId: 'proj-X' }
    function Probe() {
      const { prompts } = useProjectPrompts(scope)
      return createElement('div', { 'data-testid': 'prompts-probe' }, `n=${prompts.length}`)
    }

    const view = render(createElement(Probe))
    try {
      await waitFor(() => expect(calls).toEqual(['proj-X']))
      // A SECOND consumer mounting while the load is in flight joins it —
      // the shell + composer + landing page mount concurrently in practice.
      act(() => { view.rerender(createElement('div', null, createElement(Probe), createElement(Probe))) })
      await new Promise((r) => setTimeout(r, 20))
      expect(calls).toEqual(['proj-X'])

      act(() => { resolveList?.() })
      await waitFor(() => expect(screen.getAllByTestId('prompts-probe')[0]!.textContent).toBe('n=0'))
    } finally {
      act(() => { resolveList?.() })
      view.unmount()
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })

  it('a notModified (304) answer keeps the last-good list and clears loadFailed', async () => {
    const fullList = [{
      id: 'p-1',
      projectId: 'proj-Y',
      name: '整理本周周报',
      description: '',
      body: '正文',
      checksum: 'c',
      version: 1,
      createdByAccountId: 'a',
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
      canDirectEdit: true,
      canDelete: true,
      pendingProposalCount: 0,
    }]
    const responses: Array<Record<string, unknown>> = [
      { contractVersion: 1, projectId: 'proj-Y', revision: 'r1', canReview: false, prompts: fullList },
      { notModified: true, revision: 'r2' },
    ]
    let call = 0
    ;(window as unknown as { electronAPI?: unknown }).electronAPI = {
      ppromptList: async () => responses[Math.min(call++, responses.length - 1)]!,
    }

    const scope: PromptsScope = { workspaceId: 'ws-p24', productSpaceId: 'sp-p24', projectId: 'proj-Y' }
    function Probe() {
      const { prompts, loadFailed, reload } = useProjectPrompts(scope)
      return createElement('div', { 'data-testid': 'prompts-304-probe', onClick: reload },
        `n=${prompts.length} failed=${loadFailed}`)
    }

    const view = render(createElement(Probe))
    try {
      // First load: the real list lands.
      await waitFor(() => expect(screen.getByTestId('prompts-304-probe').textContent).toBe('n=1 failed=false'))

      // Second load answers 304 notModified — the list STAYS, health stays ok.
      fireEvent.click(screen.getByTestId('prompts-304-probe'))
      await new Promise((r) => setTimeout(r, 20))
      expect(call).toBe(2)
      expect(screen.getByTestId('prompts-304-probe').textContent).toBe('n=1 failed=false')
    } finally {
      view.unmount()
      delete (window as unknown as { electronAPI?: unknown }).electronAPI
    }
  })
})

describe('POO-402 紧凑抽屉 — 单视图同一分组列表（规则 18）', () => {
  it('the compact toolbar 「+」 opens ONE flat view with every group listed', () => {
    harness({ compactMode: true, promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-upload').textContent).toContain('上传文件')
    expect(screen.getByTestId('composer-plus-mention-file').textContent).toContain('引用资料')
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.getByTestId('skill-picker-add')).toBeTruthy()
    expect(screen.getByTestId('prompt-picker-create')).toBeTruthy()
    expect(screen.getByTestId('flat-footer')).toBeTruthy()
  })

  it('there is NO drill-down: no back key and no per-view search boxes', () => {
    harness({ compactMode: true, promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.queryByTestId('composer-plus-drawer-back')).toBeNull()
    expect(screen.queryByTestId('composer-plus-drawer-skills')).toBeNull()
    expect(screen.queryByTestId('composer-plus-drawer-prompts')).toBeNull()
    expect(screen.queryByTestId('skill-picker-search')).toBeNull()
    expect(screen.queryByTestId('prompt-picker-search')).toBeNull()
  })

  it('picking a skill inside the drawer closes it and inserts the mention', async () => {
    harness({ compactMode: true })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click((screen.getAllByTestId('skill-picker-row')).find(r => r.getAttribute('title')?.startsWith('整理本周周报'))!)
    await waitFor(() => expect(composerValue()).toBe('[skill:weekly-report] '))
  })

  // 修正单 2 N2: the drawer-close refocus rides Radix's onCloseAutoFocus
  // (= FocusScope onUnmountAutoFocus, i.e. the beat when the close animation
  // ends and the content unmounts). NOT asserted here — happy-dom has no CSS
  // animation engine, Radix Presence never completes the close, the drawer
  // content stays mounted and onCloseAutoFocus never fires in this harness
  // (probed: overlay unmounts, content doesn't). The refocus timing stays a
  // device-side acceptance check, as the fix card itself notes.
})

// ============================================================================
// POO-402 — the 「+」 flat panel's prompts group (POO-305's props light it
// up): pick → `/名称 ` at the body start, empty/failed/loading faces, the
// disabled create row, and P3-15's no-residue pick.
// ============================================================================

const PROMPTS = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
  { name: '发布检查清单', description: '上线前的检查项核对' },
]

describe('POO-330 A6 — 「+」面板形状守卫（文件夹不加入口，定案题6选C）', () => {
  it('the panel renders EXACTLY the known rows in group order — no folder entry of any shape', () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()
    const rowTestIds = Array.from(
      document.querySelectorAll('[data-testid="composer-plus-panel"] [role="option"]'),
    ).map((row) => row.getAttribute('data-testid'))
    expect(rowTestIds).toEqual([
      'composer-plus-upload',
      'composer-plus-mention-file',
      'skill-picker-row',
      'skill-picker-row',
      'skill-picker-add',
      'prompt-picker-row',
      'prompt-picker-row',
      'prompt-picker-create',
    ])
    // And explicitly: no folder entry of any shape.
    expect(rowTestIds.some(id => id?.includes('folder'))).toBe(false)
  })

  it('without promptTemplates the prompts group stays hidden — still no folder entry', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    const rowTestIds = Array.from(
      document.querySelectorAll('[data-testid="composer-plus-panel"] [role="option"]'),
    ).map((row) => row.getAttribute('data-testid'))
    expect(rowTestIds).toEqual([
      'composer-plus-upload',
      'composer-plus-mention-file',
      'skill-picker-row',
      'skill-picker-row',
      'skill-picker-add',
    ])
    expect(rowTestIds.some(id => id?.includes('folder'))).toBe(false)
  })
})

describe('POO-402 「+」常用提示词组', () => {
  it('with promptTemplates the group renders its rows; the create row closes and calls the host', () => {
    let createPromptCalls = 0
    harness({ promptTemplates: PROMPTS, onCreatePrompt: () => { createPromptCalls++ } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    fireEvent.click(screen.getByTestId('prompt-picker-create'))
    expect(createPromptCalls).toBe(1)
    expect(screen.queryByTestId('composer-plus-panel')).toBeNull()
  })

  it('picking a prompt inserts `/名称 ` at the START of the body and keeps the old text', async () => {
    harness({ promptTemplates: PROMPTS, inputValue: '重点写风险' })
    typeComposerText('重点写风险')
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('title')?.startsWith('整理本周周报'))!)
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 重点写风险'))
    // The caret lands after the inserted invocation.
    await waitFor(() => expect(stubState.caret).toBe('/整理本周周报 '.length))
  })

  it('an empty project shows ONLY the create row (no empty-state copy)', () => {
    let createPromptCalls = 0
    harness({ promptTemplates: [], onCreatePrompt: () => { createPromptCalls++ } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
    expect(screen.queryByTestId('prompt-picker-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('prompt-picker-create'))
    expect(createPromptCalls).toBe(1)
  })

  // P2-1 — the directory's degradation faces mirror the skills faces: the
  // latest load failed → 暂不可用 + 重试 (never the plain empty copy); a
  // first load in flight → 加载中.
  it('a FAILED directory load shows 暂不可用 + 重试 instead of the empty copy, and retry calls back', () => {
    let retries = 0
    harness({ promptTemplates: [], composerPromptsStatus: { loadFailed: true, retry: () => { retries += 1 } } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('prompt-picker-load-failed').textContent).toContain('暂不可用')
    expect(screen.getByTestId('prompt-picker-load-failed').textContent).toContain('重试')
    expect(screen.queryByTestId('prompt-picker-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('prompt-picker-load-failed').querySelector('button')!)
    expect(retries).toBe(1)
  })

  it('a load in flight shows 加载中; a confirmed empty directory still shows only the create row', () => {
    harness({ promptTemplates: [], composerPromptsStatus: { loading: true } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('prompt-picker-loading').textContent).toContain('加载中')
    expect(screen.queryByTestId('prompt-picker-empty')).toBeNull()
    cleanup()

    harness({ promptTemplates: [], composerPromptsStatus: {} })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('prompt-picker-create')).toBeTruthy()
    expect(screen.queryByTestId('prompt-picker-loading')).toBeNull()
  })

  it('without a host onCreatePrompt the create row is aria-disabled and the panel stays open', () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    const createRow = screen.getByTestId('prompt-picker-create')
    expect(createRow.getAttribute('aria-disabled')).toBe('true')
    fireEvent.click(createRow)
    expect(screen.getByTestId('composer-plus-panel')).toBeTruthy()
  })

  // P3-15 — a 「+」 pick must replace the token the user is ACTUALLY typing
  // (live caret), not trust the `/` hook's stale state: type `/发布检查清单`,
  // dismiss the panel with Esc, then pick 整理本周周报 from 「+」 — the body
  // must be exactly the new invocation, with no `/发布检查清单` residue.
  it('a 「+」 pick after a dismissed `/` filter leaves NO typed-token residue', async () => {
    harness({ promptTemplates: PROMPTS })
    typeComposerText('/发布检查清单')
    await waitFor(() => expect(document.querySelector('[data-inline-menu]')).toBeTruthy())
    // Dismiss without picking — the typed filter text stays in the body…
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(document.querySelector('[data-inline-menu]')).toBeNull()
    expect(composerValue()).toBe('/发布检查清单')

    // …but the 「+」 pick replaces it: the typed segment is the 键入段.
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('title')?.startsWith('整理本周周报'))!)
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 '))
  })
})

// ============================================================================
// P3-17 — the `/` panel ranks prompt rows by MATCH TIER (the same tier-sorted
// matcher the flat panels' matcher provides), instead of the raw directory
// order.
// ============================================================================

describe('P3-17 — `/` 面板按匹配层级排序', () => {
  it('query `zb` ranks name-hit > initials-prefix > initials-subsequence', async () => {
    const tiered = [
      { name: '整理本周周报', description: '' }, // 'zb' → initials-subsequence (z…b…z)
      { name: '周报', description: '' }, // 'zb' → initials-prefix
      { name: 'zb', description: '' }, // 'zb' → verbatim name
    ]
    harness({ promptTemplates: tiered })
    typeComposerText('/zb')
    await waitFor(() => expect(document.querySelector('[data-inline-menu]')).toBeTruthy())
    // POO-402 U4: the skills group rides the same panel — scope the tier
    // order to the PROMPT rows (the `zb` query also matches the weekly-report
    // skill, which is correct behavior, not part of this ranking).
    // POO-414 lazy-matcher semantics: the verbatim `zb` name hit opens the
    // panel on the substring tiers with ONE row; the pinyin-ranked rows join
    // once the lazy module lands, so wait for the full tier set.
    const promptRows = () => Array.from(document.querySelectorAll('[data-inline-menu] [data-selected]'))
      .filter(el => el.getAttribute('data-testid') === 'prompt-picker-row')
    await waitFor(() => expect(promptRows()).toHaveLength(3))
    expect(promptRows()[0]!.textContent).toContain('zb')
    expect(promptRows()[1]!.textContent).toContain('周报')
    expect(promptRows()[2]!.textContent).toContain('整理本周周报')
  })
})

// ============================================================================
// POO-402 — the 「+」 flat panel at the composer-equal width, clamped per
// 规则 01 (POO-397's clamp, now serving the flat panel).
// ============================================================================

const { ComposerPlusMenu } = await import('../composer-plus-menu')

/** happy-dom viewport helper — setViewport when the detached-window API is
 * there, otherwise pin innerWidth. MUST run BEFORE the panel opens: the float
 * closes on viewport resize. */
function setViewportWidth(width: number) {
  const w = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height?: number }) => void } }
  if (typeof w.happyDOM?.setViewport === 'function') {
    w.happyDOM.setViewport({ width, height: 800 })
  } else {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }
}

/** Renders the desktop panel DIRECTLY (no composer around it) so its clamped
 * width can be pinned per composerWidth fixture. */
function renderPlusMenuDirect(extra: Record<string, unknown> = {}) {
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  const composer = document.createElement('div')
  document.body.appendChild(composer)
  return render(
    createElement(I18nextProvider, { i18n },
      createElement(ComposerPlusMenu, {
        open: true,
        onOpenChange: () => {},
        anchorRef: { current: anchor },
        composerRef: { current: composer },
        onUpload: () => {},
        onMentionFile: () => {},
        skills: SKILLS,
        onPickSkill: () => {},
        promptTemplates: PROMPTS,
        onPickPrompt: () => {},
        ...extra,
      } as never),
    ),
  )
}

describe('POO-402 — 「+」面板等宽 clamp（规则 01）', () => {
  afterEach(() => {
    setViewportWidth(1024)
  })

  it('composerWidth 840 → the panel is 840 wide', () => {
    renderPlusMenuDirect({ composerWidth: 840 })
    expect((screen.getByTestId('composer-plus-panel') as HTMLElement).style.width).toBe('840px')
  })

  it('composerWidth 300 → clamped up to the 420 floor', () => {
    renderPlusMenuDirect({ composerWidth: 300 })
    expect((screen.getByTestId('composer-plus-panel') as HTMLElement).style.width).toBe('420px')
  })

  it('viewport 800 → the panel caps at viewport−16 = 784 (composerWidth 900 ignored)', () => {
    setViewportWidth(800)
    renderPlusMenuDirect({ composerWidth: 900 })
    expect((screen.getByTestId('composer-plus-panel') as HTMLElement).style.width).toBe('784px')
  })

  it('no composerWidth (unknown) → safe default 480, never NaN', () => {
    renderPlusMenuDirect()
    expect((screen.getByTestId('composer-plus-panel') as HTMLElement).style.width).toBe('480px')
  })
})
