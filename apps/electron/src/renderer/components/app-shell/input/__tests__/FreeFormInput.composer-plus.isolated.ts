/** POO-306 — the composer's 「+」 unified entry and the `$` skill panel,
 * driven through the REAL FreeFormInput (isolated harness, same pattern as
 * FreeFormInput.submit-gate.isolated.ts).
 *
 * Proven here: the three-row menu (upload / mention-file / skills), upload →
 * the hidden file input, 引用项目文件 → the `@` handed to the project-file
 * popover, hover preview vs explicit expansion + search focus, →/Esc two-stage
 * keyboard, a picked skill (and a second one) landing in the composer body as
 * `[skill:slug] ` mentions, the 添加技能到项目… tail callback, the no-skills
 * empty state, the compact drawer path, and the `$` trigger rule at the
 * composer level (opens on `$fb`, not on `US$10`, closes with no hits).
 *
 * 修正单 2 additions: the callable directory's scope-keyed in-flight dedup
 * (N1 — the atom test rides this listed composer suite), the preview-state
 * Tab guard (N3), the PLUS-08 boundary assertions (N4 — captured generic
 * menu sections + the popover stub's `@` takeover), and the REAL
 * onCompositionInput wiring (N10). */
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
// drops the ref — the whole `$`/mention caret path reads it). ---
const stubState = { value: '', caret: 0, focusCount: 0 }
const latestInputProps: { current: Record<string, ((...args: unknown[]) => unknown) | undefined> | null } = { current: null }

const { forwardRef, useImperativeHandle } = await import('react')
const RichTextInputStub = forwardRef((props: Record<string, unknown>, ref) => {
  latestInputProps.current = props as never
  useImperativeHandle(ref, () => ({
    focus: () => { stubState.focusCount++ },
    blur: () => {},
    setSelectionRange: (start: number) => { stubState.caret = start },
    get value() { return (props.value as string) ?? '' },
    get selectionStart() { return stubState.caret },
    getBoundingClientRect: () => ({ left: 20, top: 600, right: 620, bottom: 660, width: 600, height: 60, x: 20, y: 600, toJSON: () => ({}) }) as unknown as DOMRect,
    getCaretRect: () => ({ left: 40, top: 620, right: 41, bottom: 636, width: 1, height: 16, x: 40, y: 620, toJSON: () => ({}) }) as unknown as DOMRect,
    element: null,
  }))
  return createElement('div', {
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

// The @ project-file popover — the 引用项目文件 entry hands the new `@`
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
  openProjectSkillsCalls: number
  inputChanges: string[]
}

function harness(extra: Record<string, unknown> = {}) : { handlers: Handlers; unmount: () => void } {
  const handlers: Handlers = {
    submissions: [],
    openProjectSkillsCalls: 0,
    inputChanges: [],
  }
  const props = {
    currentModel: '',
    projectComposer: true,
    inputValue: stubState.value,
    onSubmit: (message: string, _a?: unknown, skills?: string[]) => { handlers.submissions.push({ message, skills }) },
    onInputChange: (value: string) => { handlers.inputChanges.push(value) },
    composerSkills: SKILLS,
    onOpenProjectSkills: () => { handlers.openProjectSkillsCalls++ },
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

/** Types into the composer through the real onInput path (value + caret). */
function typeComposerText(text: string, caret?: number) {
  stubState.value = text
  stubState.caret = caret ?? text.length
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
  assetStub.openCalls.length = 0
  assetStub.closeCount = 0
  latestInputProps.current = null
})

afterEach(() => {
  cleanup()
})

describe('POO-306 「+」 two-level menu', () => {
  it('clicking 「+」 opens the three-row menu (upload / mention-file / skills ›)', () => {
    harness()
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()
    expect(screen.getByTestId('composer-plus-upload').textContent).toContain('上传文件')
    expect(screen.getByTestId('composer-plus-mention-file').textContent).toContain('引用项目文件')
    expect(screen.getByTestId('composer-plus-skills').textContent).toContain('技能')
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
    // The menu closed after acting.
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
  })

  it('引用项目文件 inserts `@` at the caret and hands the trigger to the project-file popover', async () => {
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

  it('hovering 技能 previews the layer WITHOUT stealing focus; clicking expands + focuses the search box', async () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    // Hover preview: layer visible, focus untouched (no search focus).
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    expect(document.activeElement?.getAttribute('data-testid')).not.toBe('skill-picker-search')

    // Explicit expansion: click the row — focus moves INTO the search box.
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('skill-picker-search'))
  })

  it('real pointer sequence (mousedown → click) picks a skill row in the second layer', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    const row = (screen.getAllByTestId('skill-picker-row'))
      .find(r => r.getAttribute('data-slug') === 'release-checklist')!
    // The REAL user sequence: mousedown first, then click. The second layer is
    // a SEPARATE portal node — mousedown on it must NOT count as an outside
    // click, or the menu closes under the pointer and the click is lost.
    fireEvent.mouseDown(row)
    fireEvent.click(row)
    expect(composerValue()).toBe('[skill:release-checklist] ')
  })

  it('real pointer sequence on the layer search box: mousedown keeps the menu open and typing filters', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    const search = screen.getByTestId('skill-picker-search')
    fireEvent.mouseDown(search)
    fireEvent.click(search)
    expect(screen.getByTestId('composer-plus-layer')).toBeTruthy()
    fireEvent.change(search, { target: { value: '周' } })
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('data-slug')).toBe('weekly-report')
  })

  it('real pointer sequence on the tail row: mousedown keeps the menu open and the click calls the add callback', () => {
    const { handlers } = harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.mouseDown(screen.getByTestId('skill-picker-add'))
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(handlers.openProjectSkillsCalls).toBe(1)
  })

  it('filtered Enter picks the HIGHLIGHTED row — the keyboard index follows the filtered list', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    // Expand first (the preview never takes focus, so filtering happens in
    // the EXPANDED layer), then filter.
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    fireEvent.change(screen.getByTestId('skill-picker-search'), { target: { value: '周' } })
    // The highlight sits on the one filtered row; Enter must pick THAT row,
    // not `skills[0]` of the unfiltered directory.
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('data-selected')).toBe('true')
    fireEvent.keyDown(document, { key: 'Enter' })
    expect(composerValue()).toBe('[skill:weekly-report] ')
  })

  it('keyboard: → expands the layer, Esc collapses it first, then closes the menu', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()

    // ↓ ↓ lands on the skills row (row 2), → expands.
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(screen.getByTestId('composer-plus-layer')).toBeTruthy()

    // First Esc collapses the LAYER, menu survives.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-plus-layer')).toBeNull()
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()

    // Second Esc closes the menu and refocuses the composer.
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
    expect(stubState.focusCount).toBeGreaterThan(0)
  })

  it('hover preview + Enter EXPANDS the layer (the preview state must not pick)', async () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.keyDown(document, { key: 'Enter' })
    // D1: while the layer is only HOVER-PREVIEWED, Enter acts as the expand
    // action — the layer stays (now explicitly expanded, search focused) and
    // nothing is picked into the composer.
    expect(screen.getByTestId('composer-plus-layer')).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('skill-picker-search'))
    expect(composerValue()).toBe('')
  })

  it('hover preview + → expands the layer too (same expand action as Enter)', async () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.keyDown(document, { key: 'ArrowRight' })
    expect(screen.getByTestId('composer-plus-layer')).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('skill-picker-search'))
    expect(composerValue()).toBe('')
  })

  it('hover preview + Tab does NOT pick — it expands the layer like Enter (N3)', async () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.keyDown(document, { key: 'Tab' })
    // 修正单 2 N3: while the layer is only HOVER-PREVIEWED, Tab must act as
    // the expand action like Enter/→ — the previewed content never responds
    // to keys as a pick, so the composer body stays empty and the menu
    // survives with the search box focused.
    expect(screen.getByTestId('composer-plus-layer')).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('skill-picker-search'))
    expect(composerValue()).toBe('')
  })

  it('← collapses the layer and returns focus to the composer', async () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('skill-picker-search'))
    fireEvent.keyDown(document, { key: 'ArrowLeft' })
    expect(screen.queryByTestId('composer-plus-layer')).toBeNull()
    // D1: focus must NOT fall to body — it goes back to the composer.
    await waitFor(() => expect(stubState.focusCount).toBeGreaterThan(0))
  })

  it('a picked skill (and a second one) land in the composer body as mentions', async () => {
    const { handlers } = harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    const rows = screen.getAllByTestId('skill-picker-row')
    fireEvent.click(rows.find(r => r.getAttribute('data-slug') === 'release-checklist')!)
    expect(composerValue()).toBe('[skill:release-checklist] ')
    // Let the pick's caret-restore timer fire before the next pick.
    await new Promise(r => setTimeout(r, 10))

    // Second pick — one message may carry multiple mentions.
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.click((screen.getAllByTestId('skill-picker-row')).find(r => r.getAttribute('data-slug') === 'weekly-report')!)
    expect(composerValue()).toBe('[skill:release-checklist] [skill:weekly-report] ')

    // The submit-time parser recognizes BOTH inserted mentions — the message
    // carries both slugs in insertion order.
    typeComposerText(composerValue())
    const form = document.querySelector('form')!
    fireEvent.submit(form)
    expect(handlers.submissions.length).toBe(1)
    expect(handlers.submissions[0]?.skills).toEqual(['release-checklist', 'weekly-report'])
  })

  it('「添加技能到项目…」 calls the D4 callback', () => {
    const { handlers } = harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(handlers.openProjectSkillsCalls).toBe(1)
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
  })

  it('a project with no skills shows the empty state and the same add entry', () => {
    harness({ composerSkills: [] })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    expect(screen.getByTestId('skill-picker-empty')).toBeTruthy()
    expect(screen.getByTestId('skill-picker-add')).toBeTruthy()
  })
})

describe('POO-306 `$` skill panel at the composer level', () => {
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

  it('typing after `$` filters through the pinyin matcher (fb)', () => {
    harness()
    typeComposerText('$fb')
    expect(screen.getByTestId('inline-skill-mention')?.textContent).toContain('发布检查清单')
    // Continue typing a different prefix — the panel tracks the filter.
    typeComposerText('$fb', 1)
    typeComposerText('$发', 2)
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

describe('POO-306 compact drawer', () => {
  it('the compact toolbar 「+」 opens the drawer; the skills list expands inside it', () => {
    harness({ compactMode: true })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-drawer-upload').textContent).toContain('上传文件')
    expect(screen.getByTestId('composer-plus-drawer-mention-file').textContent).toContain('引用项目文件')

    fireEvent.click(screen.getByTestId('composer-plus-drawer-skills'))
    expect(screen.getByTestId('skill-picker-search')).toBeTruthy()
    expect(screen.getAllByTestId('skill-picker-row').length).toBe(2)
  })

  it('the drawer skills view search box accepts input and filters the rows', () => {
    harness({ compactMode: true })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-drawer-skills'))
    fireEvent.change(screen.getByTestId('skill-picker-search'), { target: { value: '周' } })
    const rows = screen.getAllByTestId('skill-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('data-slug')).toBe('weekly-report')
  })

  it('picking a skill inside the drawer closes it and inserts the mention', async () => {
    harness({ compactMode: true })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-drawer-skills'))
    fireEvent.click((screen.getAllByTestId('skill-picker-row')).find(r => r.getAttribute('data-slug') === 'weekly-report')!)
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
// POO-305 D4 (CMD-12) — the fourth row 「常用提示词 ›」 and its second layer.
// The row renders ONLY when the host passes `promptTemplates`; picking a
// prompt goes through the SAME insertion as the `/` panel (D3).
// ============================================================================

const PROMPTS = [
  { name: '整理本周周报', description: '把本周会话与文件整理成周报' },
  { name: '发布检查清单', description: '上线前的检查项核对' },
]

describe('POO-330 A6 — 「+」菜单保持四行守卫（文件夹不加入口，定案题6选C）', () => {
  it('the menu renders EXACTLY the four known rows (upload / mention-file / skills / prompts) and nothing else', () => {
    // Full-menu shape (prompts row present): any fifth row — e.g. a folder
    // upload entry — would break this guard by making the count (or the id
    // set) drift.
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()
    const rowTestIds = Array.from(
      screen.getByTestId('composer-plus-menu').querySelectorAll('button'),
    ).map((button) => button.getAttribute('data-testid'))
    expect(rowTestIds).toEqual([
      'composer-plus-upload',
      'composer-plus-mention-file',
      'composer-plus-skills',
      'composer-plus-prompts',
    ])
    // And explicitly: no folder entry of any shape.
    expect(rowTestIds.some(id => id?.includes('folder'))).toBe(false)
  })

  it('without prompts the menu is the three baseline rows — still no folder entry', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    const rowTestIds = Array.from(
      screen.getByTestId('composer-plus-menu').querySelectorAll('button'),
    ).map((button) => button.getAttribute('data-testid'))
    expect(rowTestIds).toEqual([
      'composer-plus-upload',
      'composer-plus-mention-file',
      'composer-plus-skills',
    ])
    expect(rowTestIds.some(id => id?.includes('folder'))).toBe(false)
  })
})

describe('POO-305 「+」 fourth row — 常用提示词', () => {
  it('without promptTemplates there is no fourth row; with them the row renders', () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()
    expect(screen.queryByTestId('composer-plus-prompts')).toBeNull()
    cleanup()

    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    expect(screen.getByTestId('composer-plus-prompts').textContent).toContain('常用提示词')
  })

  it('hovering the fourth row previews the prompts layer; clicking expands + focuses its search box', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-prompts'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    expect(document.activeElement?.getAttribute('data-testid')).not.toBe('prompt-picker-search')

    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    await waitFor(() => expect(document.activeElement?.getAttribute('data-testid')).toBe('prompt-picker-search'))
    // Rows carry name + description (name first).
    const rows = screen.getAllByTestId('prompt-picker-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.getAttribute('data-name')).toBe('整理本周周报')
  })

  it('picking a prompt inserts `/名称 ` at the START of the body and keeps the old text', async () => {
    harness({ promptTemplates: PROMPTS, inputValue: '重点写风险' })
    typeComposerText('重点写风险')
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('data-name') === '整理本周周报')!)
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 重点写风险'))
    // The caret lands after the inserted invocation.
    await waitFor(() => expect(stubState.caret).toBe('/整理本周周报 '.length))
  })

  it('the layer search screens through the pinyin matcher (zlbz → 整理本周周报 only)', () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    fireEvent.change(screen.getByTestId('prompt-picker-search'), { target: { value: 'zlbz' } })
    const rows = screen.getAllByTestId('prompt-picker-row')
    expect(rows).toHaveLength(1)
    expect(rows[0]!.getAttribute('data-name')).toBe('整理本周周报')
  })

  it('an empty project shows the empty state and the create row; the create click calls the host', () => {
    let createPromptCalls = 0
    harness({ promptTemplates: [], onCreatePrompt: () => { createPromptCalls++ } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    expect(screen.getByTestId('prompt-picker-empty').textContent).toContain('还没有常用提示词')
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
    fireEvent.click(screen.getByTestId('prompt-picker-create'))
    expect(createPromptCalls).toBe(1)
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
  })

  // P2-1 — the directory's degradation faces mirror the skills layer: the
  // latest load failed → 暂不可用 + 重试 (never the plain empty copy); a
  // first load in flight → 加载中; only a CONFIRMED empty list shows
  // 「还没有常用提示词」.
  it('a FAILED directory load shows 暂不可用 + 重试 instead of the empty copy, and retry calls back', () => {
    let retries = 0
    harness({ promptTemplates: [], composerPromptsStatus: { loadFailed: true, retry: () => { retries += 1 } } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    expect(screen.getByTestId('prompt-picker-load-failed').textContent).toContain('暂不可用')
    expect(screen.getByTestId('prompt-picker-load-failed').textContent).toContain('重试')
    expect(screen.queryByTestId('prompt-picker-empty')).toBeNull()
    fireEvent.click(screen.getByTestId('prompt-picker-retry'))
    expect(retries).toBe(1)
  })

  it('a load in flight shows 加载中; a confirmed empty directory still shows the empty copy', () => {
    harness({ promptTemplates: [], composerPromptsStatus: { loading: true } })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    expect(screen.getByTestId('prompt-picker-loading').textContent).toContain('加载中')
    expect(screen.queryByTestId('prompt-picker-empty')).toBeNull()
    cleanup()

    harness({ promptTemplates: [], composerPromptsStatus: {} })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    expect(screen.getByTestId('prompt-picker-empty').textContent).toContain('还没有常用提示词')
    expect(screen.queryByTestId('prompt-picker-loading')).toBeNull()
  })

  it('without a host onCreatePrompt the create row renders disabled and does not close the menu', () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    const createRow = screen.getByTestId('prompt-picker-create')
    expect((createRow as HTMLButtonElement).disabled).toBe(true)
    fireEvent.click(createRow)
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()
  })

  it('the compact drawer carries the fourth row and the prompts view', () => {
    harness({ compactMode: true, promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-drawer-prompts'))
    expect(screen.getByTestId('prompt-picker-search')).toBeTruthy()
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.getByTestId('prompt-picker-create').textContent).toContain('新建常用提示词')
  })

  // P3-15 — a 「+」 pick must strip the token the user is ACTUALLY typing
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
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('data-name') === '整理本周周报')!)
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 '))
  })
})

// ============================================================================
// P3-17 — the `/` panel ranks prompt rows by MATCH TIER (the same tier-sorted
// matcher the 「+」 second layer uses), instead of the raw directory order.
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
    const rows = Array.from(document.querySelectorAll('[data-inline-menu] [data-selected]'))
    expect(rows).toHaveLength(3)
    expect(rows[0]!.textContent).toContain('zb')
    expect(rows[1]!.textContent).toContain('周报')
    expect(rows[2]!.textContent).toContain('整理本周周报')
  })
})

// ============================================================================
// POO-397 — the 「+」 second layer is the tabbed big panel at the
// composer-equal width, and the `$` panel carries the prompts tab with the
// `$`-aware `/名称 ` insertion.
// ============================================================================

const { ComposerPlusMenu } = await import('../composer-plus-menu')

/** happy-dom viewport helper — setViewport when the detached-window API is
 * there, otherwise pin innerWidth. MUST run BEFORE the menu opens: the float
 * closes on viewport resize. */
function setViewportWidth(width: number) {
  const w = window as unknown as { happyDOM?: { setViewport?: (v: { width: number; height?: number }) => void } }
  if (typeof w.happyDOM?.setViewport === 'function') {
    w.happyDOM.setViewport({ width, height: 800 })
  } else {
    Object.defineProperty(window, 'innerWidth', { configurable: true, value: width })
  }
}

/** Renders the desktop menu DIRECTLY (no composer around it) so the layer's
 * clamped width can be pinned per composerWidth fixture. */
function renderPlusMenuDirect(extra: Record<string, unknown> = {}) {
  const anchor = document.createElement('button')
  document.body.appendChild(anchor)
  return render(
    createElement(I18nextProvider, { i18n },
      createElement(ComposerPlusMenu, {
        open: true,
        onOpenChange: () => {},
        anchorRef: { current: anchor },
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

describe('POO-397 — 「+」二级层等宽 clamp（规则 01）', () => {
  afterEach(() => {
    setViewportWidth(1024)
  })

  it('composerWidth 840 → the layer is 840 wide', () => {
    renderPlusMenuDirect({ composerWidth: 840 })
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    expect((screen.getByTestId('composer-plus-layer') as HTMLElement).style.width).toBe('840px')
  })

  // 复查 F1 — the layer box and the inner panel share the 440 ceiling (the
  // old 320 clipped the tabbed panel; the style string is the unit-testable
  // layer — happy-dom has no layout).
  it('the layer maxHeight is 440 and reaches the inner panel (单一高度来源)', () => {
    renderPlusMenuDirect({ composerWidth: 840 })
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    expect((screen.getByTestId('composer-plus-layer') as HTMLElement).style.maxHeight).toBe('440px')
    expect((screen.getByTestId('picker-big-panel') as HTMLElement).style.maxHeight).toBe('440px')
  })

  it('composerWidth 300 → clamped up to the 420 floor', () => {
    renderPlusMenuDirect({ composerWidth: 300 })
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    expect((screen.getByTestId('composer-plus-layer') as HTMLElement).style.width).toBe('420px')
  })

  it('viewport 800 → the layer caps at viewport−16 = 784 (composerWidth 900 ignored)', () => {
    setViewportWidth(800)
    renderPlusMenuDirect({ composerWidth: 900 })
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    expect((screen.getByTestId('composer-plus-layer') as HTMLElement).style.width).toBe('784px')
  })

  it('no composerWidth (unknown) → safe default 480, never NaN', () => {
    renderPlusMenuDirect()
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    expect((screen.getByTestId('composer-plus-layer') as HTMLElement).style.width).toBe('480px')
  })
})

describe('POO-397 — 「+」二级层页签（规则 03）', () => {
  it('「常用提示词 ›」 lands DIRECTLY on the prompts tab (prompt rows + create footer)', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-prompts'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
    expect(screen.queryByTestId('picker-search-display')).toBeNull()
  })

  it('「技能 ›」 lands on the skills tab; clicking the tab header switches BOTH list and footer', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.mouseEnter(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)

    // Switch to prompts: list AND footer follow the tab.
    fireEvent.click(screen.getByTestId('picker-tab-prompts'))
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByTestId('prompt-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('skill-picker-row')).toBeNull()
    expect(screen.getByTestId('prompt-picker-create').textContent).toContain('新建常用提示词')
    // …and back.
    fireEvent.click(screen.getByTestId('picker-tab-skills'))
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(screen.getByTestId('skill-picker-add').textContent).toContain('添加技能到项目')
  })

  // 复查 F6 — a REAL selection-归-0 walk: ↓ first moves the prompts highlight
  // OFF row 0, then ⌘1/⌘2 round-trips must re-anchor it on row 0 (the old
  // test only exercised an index that was 0 anyway).
  it('⌘1/⌘2 switch tabs; after the switch ↑↓/Enter walk the NEW tab (selection 归 0)', async () => {
    const { handlers } = harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    // ↓ moves the prompts highlight to row 1 FIRST.
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(screen.getAllByTestId('prompt-picker-row')[1]!.getAttribute('data-selected')).toBe('true')
    // Round-trip the tabs — the prompts selection must re-anchor on row 0.
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(screen.getAllByTestId('prompt-picker-row')[0]!.getAttribute('data-selected')).toBe('true')
    expect(screen.getAllByTestId('prompt-picker-row')[1]!.getAttribute('data-selected')).toBe('false')
    // Enter picks THAT (row 0).
    fireEvent.keyDown(document, { key: 'Enter' })
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 '))
    expect(handlers.submissions.length).toBe(0)
  })

  it('⌘1 switches back to the skills tab', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    fireEvent.keyDown(document, { key: '1', metaKey: true })
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
  })

  // 复查 F6 — the REAL ⌘2 no-op on a prompts-less project: the layer stays
  // on its skills content and NO tab header appears (hasPromptsRow=false
  // renders none); the composer body is untouched.
  it('a prompts-less project ignores ⌘2 (layer intact, no tab header appears)', async () => {
    harness()
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(screen.getByTestId('composer-plus-layer')).toBeTruthy()
    expect(screen.getAllByTestId('skill-picker-row')).toHaveLength(2)
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
    expect(screen.queryByTestId('picker-tab-skills')).toBeNull()
    expect(composerValue()).toBe('')
  })

  // 复查 F6 — IME-composing ⌘2 belongs to the input method: never routed
  // (the 「+」 host's guard), the tab does not switch.
  it('a composing ⌘2 does NOT switch tabs (isComposing guard)', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    fireEvent.keyDown(document, { key: '2', metaKey: true, isComposing: true })
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
  })

  it('keyboard on the prompts tab: ↑↓ walk the prompt rows and Enter picks the highlighted one', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-prompts'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    expect(screen.getAllByTestId('prompt-picker-row')[1]!.getAttribute('data-selected')).toBe('true')
    fireEvent.keyDown(document, { key: 'Enter' })
    await waitFor(() => expect(composerValue()).toBe('/发布检查清单 '))
    await waitFor(() => expect(stubState.caret).toBe('/发布检查清单 '.length))
  })

  it('Esc collapses the tabbed layer first, menu survives (unchanged two-stage Esc)', async () => {
    harness({ promptTemplates: PROMPTS })
    fireEvent.click(screen.getByTestId('composer-plus-button'))
    fireEvent.click(screen.getByTestId('composer-plus-skills'))
    await waitFor(() => expect(screen.getByTestId('composer-plus-layer')).toBeTruthy())
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-plus-layer')).toBeNull()
    expect(screen.getByTestId('composer-plus-menu')).toBeTruthy()
    fireEvent.keyDown(document, { key: 'Escape' })
    expect(screen.queryByTestId('composer-plus-menu')).toBeNull()
  })
})

// ============================================================================
// POO-397 — the `$` panel at the composer level: tabs, ⌘1/⌘2, and the
// `$`-aware prompt insertion (handleInlineSkillPromptSelect — NOT the `/`
// strip path). `$` opens on the SKILLS tab (rule 03).
// ============================================================================

describe('POO-397 — `$` 面板页签与 `/名称 ` 插入（composer 级）', () => {
  it('typing `$fb` opens the tabbed panel on the SKILLS tab with the readonly $fb line', async () => {
    harness({ promptTemplates: PROMPTS })
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
    expect(screen.getByTestId('picker-search-display').textContent).toBe('$fb')
    // READONLY: no search input inside the `$` panel.
    expect(screen.queryByTestId('skill-picker-search')).toBeNull()
    expect(screen.queryByTestId('prompt-picker-search')).toBeNull()
  })

  it('no promptTemplates → the `$` panel shows NO tabs (single-column fallback, 规则 06)', async () => {
    harness()
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    expect(screen.queryByTestId('picker-tab-skills')).toBeNull()
    expect(screen.queryByTestId('picker-tab-prompts')).toBeNull()
  })

  it('⌘2 → prompts tab; Enter inserts `/名称 ` and the caret lands right after it', async () => {
    harness({ promptTemplates: PROMPTS })
    // `$zl` hits BOTH directories on 整理本周周报 — the `$`-analog of the
    // `/整理本周周报 ` scenario (the typed token opens the panel, the prompt
    // tab carries the same-named prompt).
    typeComposerText('$zl')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    const promptRows = screen.getAllByTestId('prompt-picker-row')
    expect(promptRows).toHaveLength(1)
    expect(promptRows[0]!.getAttribute('data-selected')).toBe('true')
    fireEvent.keyDown(document, { key: 'Enter' })
    // Body: the `$zl` token (trigger at 0 → caret) stripped, `/名称 ` in its
    // place; caret right after the inserted invocation.
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 '))
    await waitFor(() => expect(stubState.caret).toBe('/整理本周周报 '.length))
    expect(screen.queryByTestId('inline-skill-mention')).toBeNull()
  })

  it('the caret-restored insertion via CLICK keeps the text before the `$` (remainder 保留)', async () => {
    harness({ promptTemplates: PROMPTS })
    typeComposerText('先看 $zl')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('data-name') === '整理本周周报')!)
    // 复查 F5: remainder is trim()ed (the `/` path's semantics) — a trailing
    // space going with it is accepted.
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 先看'))
    await waitFor(() => expect(stubState.caret).toBe('/整理本周周报 '.length))
  })

  // 复查 F2 — the strip range is the HOOK's stored trigger/caret snapshot, so
  // a program-moved caret (selectionStart off the trigger) must NOT re-scope
  // the removal: 「帮我整理 」 must survive the pick. The old live-rematch
  // path ate it (matched nothing before the moved caret → stripped from 0).
  it('a program-moved caret does NOT re-scope the strip — the draft before the `$` survives (复查 F2)', async () => {
    harness({ promptTemplates: PROMPTS })
    typeComposerText('帮我整理 $周报')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    // Move the LIVE caret off the trigger (mid-draft, no `$` before it).
    stubState.caret = 5
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    fireEvent.click(screen.getAllByTestId('prompt-picker-row').find(r => r.getAttribute('data-name') === '整理本周周报')!)
    // The STORED strip removes exactly `$周报`; 「帮我整理 」 is the remainder.
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 帮我整理'))
    await waitFor(() => expect(stubState.caret).toBe('/整理本周周报 '.length))
  })

  // 复查 F4 — the panel's own footer rows don't close it; the HOST closes
  // the `$` panel before acting (the 「+」 host's beat). Assert BOTH footers
  // close the panel AND still call through.
  it('the skills footer 添加技能到项目… closes the `$` panel and calls through (复查 F4)', async () => {
    const { handlers } = harness({ promptTemplates: PROMPTS })
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    fireEvent.click(screen.getByTestId('skill-picker-add'))
    expect(handlers.openProjectSkillsCalls).toBe(1)
    await waitFor(() => expect(screen.queryByTestId('inline-skill-mention')).toBeNull())
  })

  it('the prompts footer 新建常用提示词… closes the `$` panel and calls through (复查 F4)', async () => {
    let createPromptCalls = 0
    harness({ promptTemplates: PROMPTS, onCreatePrompt: () => { createPromptCalls++ } })
    typeComposerText('$zl')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(screen.getByTestId('prompt-picker-create')).toBeTruthy()
    fireEvent.click(screen.getByTestId('prompt-picker-create'))
    expect(createPromptCalls).toBe(1)
    await waitFor(() => expect(screen.queryByTestId('inline-skill-mention')).toBeNull())
  })

  // 复查 F6.3 边界 — the filter hits ONLY the skills side, so the prompts
  // tab's activeLen is 0: ↑↓ must not move anything and Enter must neither
  // pick nor send.
  it('prompts tab with an activeLen of 0 (filter misses that side): ↑↓ dead, Enter neither picks nor sends', async () => {
    const { handlers } = harness({ promptTemplates: [{ name: '周报模板', description: '' }] })
    // `$fb` matches the SKILLS directory (发布检查清单, fb initials) but not
    // the one-shot 周报模板 — the panel opens, the prompts side is empty.
    typeComposerText('$fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    expect(screen.getByTestId('picker-tab-prompts').getAttribute('aria-selected')).toBe('true')
    expect(screen.queryAllByTestId('prompt-picker-row')).toHaveLength(0)
    fireEvent.keyDown(document, { key: 'ArrowDown' })
    fireEvent.keyDown(document, { key: 'ArrowUp' })
    expect(document.querySelector('[data-testid="inline-skill-mention"] [data-selected="true"]')).toBeNull()
    fireEvent.keyDown(document, { key: 'Enter' })
    // No pick (nothing highlighted) and no send (Enter is consumed by the
    // panel's keyboard router).
    expect(handlers.submissions).toEqual([])
    expect(composerValue()).toBe('$fb')
    expect(screen.getByTestId('inline-skill-mention')).toBeTruthy()
  })

  it('a fresh `$` re-opens on the SKILLS tab even after a prompts-tab session', async () => {
    harness({ promptTemplates: PROMPTS })
    typeComposerText('$zl')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    fireEvent.keyDown(document, { key: '2', metaKey: true })
    fireEvent.keyDown(document, { key: 'Enter' })
    await waitFor(() => expect(composerValue()).toBe('/整理本周周报 '))
    // Type a fresh `$` trigger that hits the skills directory again.
    typeComposerText('/整理本周周报 $fb')
    await waitFor(() => expect(screen.getByTestId('inline-skill-mention')).toBeTruthy())
    expect(screen.getByTestId('picker-tab-skills').getAttribute('aria-selected')).toBe('true')
  })
})
