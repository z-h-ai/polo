/**
 * POO-414 review round 2 — the pinyin-landing rerun both inline hooks share
 * (usePinyinLandingRerun), driven through the REAL useInlineSkillMention and
 * useInlineSlashCommand with a MOCKED, manually-resolved
 * `preloadPinyinMatcher` (@polo-ai/shared/search). The real suites exercise
 * the landing with the real chunk (fast but unordered); these cases pin the
 * ORDER deterministically in a cold process:
 *
 *   1. a zero-row trigger (`$fb` / `/zb`) closes the panel and kicks the
 *      preload; landing re-runs the input and opens the panel;
 *   2. a draft the host rewrites during the wait (craft:insert-text /
 *      session switch — no hook notification) does NOT pop the panel;
 *   3. a send that clears the draft during the wait (submitMessage →
 *      setInput('')) does NOT pop the ghost panel — the review's regression;
 *   4. a failed preload re-arms: the next zero-row keystroke retries, and a
 *      still-nonmatching query re-closes honestly after landing;
 *   5. an IME composition frame (committed frame stale, query visible only
 *      through getRenderedInput) reopens with the COMPOSING query — the
 *      unfiltered-pop regression.
 *
 * The mocked matcher mirrors the real module's loading face: substring-only
 * until the (mocked) preload resolves, pinyin initials after.
 * Run per-file: `bun test --isolate ./apps/electron/src/renderer/components/ui/__tests__/pinyin-landing-rerun.isolated.ts`
 */
import { afterEach, beforeEach, describe, expect, it, mock } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register()
}

// The module graph reaches Vite-only leaves (the other ui suites stub the
// same set) — cut them before the first import of the modules under test.
mock.module('pdfjs-dist/build/pdf.worker.min.mjs?url', () => ({ default: '' }))
mock.module('pdfjs-dist', () => ({ GlobalWorkerOptions: { workerSrc: '' }, getDocument: () => ({}) }))
mock.module('@/components/ui/skill-avatar', () => ({ SkillAvatar: () => null }))

// --- The controllable preload + two-mode matcher (real module otherwise). ---
const actualSearch = await import('@polo-ai/shared/search')
let pinyinLanded = false
let preloadCalls = 0
interface DeferredPreload {
  resolve: () => void
  reject: (error: unknown) => void
}
const pendingPreloads: DeferredPreload[] = []

/** Per-name initials (hardcoded for the fixtures — the tiers under test). */
const INITIALS: Record<string, string> = {
  发布检查清单: 'fbjcqd', // 发布检查清单 → initials f b j c q d = 'fbjcqd'
  整理本周周报: 'zlbzzb', // 整理本周周报 → initials z l b z z b = 'zlbzzb'
}

mock.module('@polo-ai/shared/search', () => ({
  ...actualSearch,
  preloadPinyinMatcher: () => {
    preloadCalls += 1
    if (pinyinLanded) return Promise.resolve()
    let resolve!: () => void
    let reject!: (error: unknown) => void
    const promise = new Promise<void>((res, rej) => { resolve = res; reject = rej })
    pendingPreloads.push({ resolve, reject })
    return promise.then(() => { pinyinLanded = true })
  },
  filterBySearchQuery: (items: readonly unknown[], query: string, get: (item: unknown) => { name: string; description?: string }) => {
    const raw = query.trim().toLowerCase()
    if (!raw) return [...items]
    return items.filter((item) => {
      const target = get(item)
      if (target.name.toLowerCase().includes(raw)) return true
      const description = target.description?.trim().toLowerCase()
      if (description && description.includes(raw)) return true
      // Pinyin tiers only once the (mocked) module has landed.
      const initials = INITIALS[target.name]
      if (!pinyinLanded || !initials) return false
      if (initials.startsWith(raw)) return true // initials-prefix
      let at = 0 // initials-subsequence
      for (const ch of raw) {
        at = initials.indexOf(ch, at)
        if (at < 0) return false
        at++
      }
      return true
    })
  },
}))

const { createElement, useRef } = await import('react')
const { act, cleanup, render, waitFor } = await import('@testing-library/react')
const skillMenu = await import('../skill-mention-menu')
const slashMenu = await import('../slash-command-menu')
type ProjectCallableSkill = import('@polo-ai/shared/protocol').ProjectCallableSkill
type SkillMentionInputElement = import('../skill-mention-menu').SkillMentionInputElement
type UseInlineSkillMentionReturn = import('../skill-mention-menu').UseInlineSkillMentionReturn
type SlashCommandInputElement = import('../slash-command-menu').SlashCommandInputElement
type UseInlineSlashCommandReturn = import('../slash-command-menu').UseInlineSlashCommandReturn

const SKILLS: ProjectCallableSkill[] = [
  { slug: 'release-checklist', name: '发布检查清单', description: '上线前的检查项核对', icon: null, source: 'project', skillId: null, spaceName: null },
  { slug: 'weekly-report', name: '整理本周周报', description: '把本周会话整理成周报', icon: null, source: 'project', skillId: null, spaceName: null },
]

const rect = () => ({ left: 10, top: 620, right: 210, bottom: 636, width: 200, height: 16, x: 10, y: 620, toJSON: () => ({}) }) as unknown as DOMRect

interface HookHarness<TInput, THook> {
  inputRef: { current: TInput }
  hookRef: { current: THook | null }
}

function renderSkillHook(): HookHarness<SkillMentionInputElement, UseInlineSkillMentionReturn> {
  const inputRef: { current: SkillMentionInputElement } = {
    current: { value: '', selectionStart: 0, getBoundingClientRect: rect, getCaretRect: rect },
  }
  const hookRef: { current: UseInlineSkillMentionReturn | null } = { current: null }
  function Harness() {
    const input = useRef(inputRef.current)
    const hook = skillMenu.useInlineSkillMention({ inputRef: input, skills: SKILLS })
    hookRef.current = hook
    return null
  }
  render(createElement(Harness))
  return { inputRef, hookRef }
}

function renderSlashHook(): HookHarness<SlashCommandInputElement, UseInlineSlashCommandReturn> {
  const inputRef: { current: SlashCommandInputElement } = {
    current: { value: '', selectionStart: 0, getBoundingClientRect: rect, getCaretRect: rect },
  }
  const hookRef: { current: UseInlineSlashCommandReturn | null } = { current: null }
  function Harness() {
    const input = useRef(inputRef.current)
    const hook = slashMenu.useInlineSlashCommand({
      inputRef: input,
      onSelectCommand: () => {},
      onSelectFolder: () => {},
      skills: SKILLS,
    })
    hookRef.current = hook
    return null
  }
  render(createElement(Harness))
  return { inputRef, hookRef }
}

/** Types through the REAL onInput path: live element + hook notification. */
function typeInto<TInput extends { value: string; selectionStart: number }, THook extends { handleInputChange: (value: string, caret: number) => void }>(
  harness: HookHarness<TInput, THook>,
  value: string,
) {
  act(() => {
    harness.inputRef.current.value = value
    harness.inputRef.current.selectionStart = value.length
    harness.hookRef.current!.handleInputChange(value, value.length)
  })
}

/** Rewrites the draft BEHIND the hook — the host paths (send / insert-text /
 * session switch) that never call handleInputChange. */
function rewriteDraftBehindHook<TInput extends { value: string; selectionStart: number }, THook>(
  harness: HookHarness<TInput, THook>,
  value: string,
) {
  act(() => {
    harness.inputRef.current.value = value
    harness.inputRef.current.selectionStart = value.length
  })
}

/** An IME composition frame: the hook receives the composing query through
 * its composition companion (the host's ONLY mid-composition feed) while the
 * handle's committed value/caret stay on the last confirmed frame — the
 * composing text is visible ONLY through getRenderedInput (real
 * RichTextInputHandle contract). */
function composeFrame<TInput extends { value: string; selectionStart: number; getRenderedInput?: () => { value: string; selectionStart: number } }, THook extends { handleInputChange: (value: string, caret: number) => void }>(
  harness: HookHarness<TInput, THook>,
  composing: string,
  committed: string,
) {
  act(() => {
    harness.inputRef.current.value = committed
    harness.inputRef.current.selectionStart = committed.length
    harness.inputRef.current.getRenderedInput = () => ({ value: composing, selectionStart: composing.length })
    harness.hookRef.current!.handleInputChange(composing, composing.length)
  })
}

/** Resolves every pending (mocked) preload — the chunk "lands". */
async function landPinyin() {
  await act(async () => {
    for (const deferred of pendingPreloads.splice(0)) deferred.resolve()
    await Promise.resolve()
  })
}

/** Rejects every pending (mocked) preload — the chunk fails to load. */
async function failPreload() {
  await act(async () => {
    for (const deferred of pendingPreloads.splice(0)) deferred.reject(new Error('chunk load failed'))
    await Promise.resolve()
  })
}

/** Settle past any late rerun before a stays-closed assertion. */
async function settle() {
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 20))
  })
}

beforeEach(() => {
  document.body.innerHTML = ''
  pinyinLanded = false
  preloadCalls = 0
  pendingPreloads.length = 0
})

afterEach(() => {
  cleanup()
})

describe('useInlineSkillMention — the `$` landing rerun (shared hook)', () => {
  it('a zero-row `$fb` stays closed until the module lands, then the rerun opens it', async () => {
    const harness = renderSkillHook()
    typeInto(harness, '$fb')
    // Cold: no substring hit → panel closed, preload kicked exactly once.
    expect(harness.hookRef.current!.isOpen).toBe(false)
    expect(preloadCalls).toBe(1)

    await landPinyin()
    await waitFor(() => expect(harness.hookRef.current!.isOpen).toBe(true))
    expect(harness.hookRef.current!.filter).toBe('fb')
  })

  it('a draft the host rewrites during the wait does not pop the panel on landing', async () => {
    const harness = renderSkillHook()
    typeInto(harness, '$fb')
    expect(harness.hookRef.current!.isOpen).toBe(false)
    // craft:insert-text / session-switch path: value rewritten, NO notification.
    rewriteDraftBehindHook(harness, '会议纪要')

    await landPinyin()
    await settle()
    // The rerun must read the LIVE element (no `$` trigger anymore), not the
    // `$fb` snapshot.
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('a send that clears the draft during the wait does not pop the ghost panel', async () => {
    const harness = renderSkillHook()
    typeInto(harness, '$fb')
    expect(harness.hookRef.current!.isOpen).toBe(false)
    // submitMessage(): setInput('') + editor value sync — no hook notification,
    // Enter reaches the send path because the no-hits panel stays closed.
    rewriteDraftBehindHook(harness, '')

    await landPinyin()
    await settle()
    // Regression: the pre-fix rerun replayed the `$fb` snapshot and opened the
    // panel AFTER the message went out (swallowing the next Enter).
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('a failed preload re-arms — the next zero-row keystroke retries it', async () => {
    const harness = renderSkillHook()
    typeInto(harness, '$fb')
    expect(preloadCalls).toBe(1)
    await failPreload()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)

    // The failure reset the in-flight flag: the next zero-row keystroke
    // kicks again…
    typeInto(harness, '$fbx')
    expect(preloadCalls).toBe(2)
    // …and a landing that still does not match re-closes honestly.
    await landPinyin()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('an explicit close() during the wait (Esc dismiss) keeps the panel closed after landing', async () => {
    const harness = renderSkillHook()
    typeInto(harness, '$fb')
    expect(harness.hookRef.current!.isOpen).toBe(false)
    // The Esc branch / panel dismissal route through close(), which must
    // disarm the rerun — an explicit dismiss outranks the landing.
    act(() => { harness.hookRef.current!.close() })

    await landPinyin()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('a composing frame reopens with the COMPOSING query, not the committed text', async () => {
    const harness = renderSkillHook()
    // Real-handle contract mid-IME: the committed frame stays '' while the
    // editor draws `$fb`; the hook only sees the frame through the
    // composition companion + getRenderedInput.
    composeFrame(harness, '$fb', '')
    expect(harness.hookRef.current!.isOpen).toBe(false)

    await landPinyin()
    // isOpen AND the filter: reading the stale committed value here yields
    // either a closed panel (no trigger) or an UNFILTERED one — both wrong.
    await waitFor(() => expect(harness.hookRef.current!.isOpen).toBe(true))
    expect(harness.hookRef.current!.filter).toBe('fb')
  })
})

describe('useInlineSlashCommand — the `/` landing rerun (shared hook)', () => {
  it('a zero-row `/zb` stays closed until the module lands, then the rerun opens it', async () => {
    const harness = renderSlashHook()
    typeInto(harness, '/zb')
    // Cold: the `zb` query has no substring hit → panel closed, preload kicked.
    expect(harness.hookRef.current!.isOpen).toBe(false)
    expect(preloadCalls).toBe(1)

    await landPinyin()
    await waitFor(() => expect(harness.hookRef.current!.isOpen).toBe(true))
    expect(harness.hookRef.current!.filter).toBe('zb')
  })

  it('a draft the host rewrites during the wait does not pop the panel on landing', async () => {
    const harness = renderSlashHook()
    typeInto(harness, '/zb')
    expect(harness.hookRef.current!.isOpen).toBe(false)
    rewriteDraftBehindHook(harness, '帮我看看')

    await landPinyin()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('a send that clears the draft during the wait does not pop the ghost panel', async () => {
    const harness = renderSlashHook()
    typeInto(harness, '/zb')
    expect(harness.hookRef.current!.isOpen).toBe(false)
    rewriteDraftBehindHook(harness, '')

    await landPinyin()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('a failed preload re-arms — the next zero-row keystroke retries it', async () => {
    const harness = renderSlashHook()
    typeInto(harness, '/zb')
    expect(preloadCalls).toBe(1)
    await failPreload()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)

    typeInto(harness, '/zbx')
    expect(preloadCalls).toBe(2)
    await landPinyin()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('an explicit close() during the wait (Esc dismiss) keeps the panel closed after landing', async () => {
    const harness = renderSlashHook()
    typeInto(harness, '/zb')
    expect(harness.hookRef.current!.isOpen).toBe(false)
    act(() => { harness.hookRef.current!.close() })

    await landPinyin()
    await settle()
    expect(harness.hookRef.current!.isOpen).toBe(false)
  })

  it('a composing frame reopens with the COMPOSING query, not the committed text', async () => {
    const harness = renderSlashHook()
    // Committed `/` + composing `/zlbz` (review repro): reading the stale
    // committed frame opens an UNFILTERED panel (filter '') — the filter
    // assertion is what catches it.
    composeFrame(harness, '/zlbz', '/')
    expect(harness.hookRef.current!.isOpen).toBe(false)

    await landPinyin()
    await waitFor(() => expect(harness.hookRef.current!.isOpen).toBe(true))
    expect(harness.hookRef.current!.filter).toBe('zlbz')
  })
})
