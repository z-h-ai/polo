import { describe, it, expect, mock, beforeEach } from 'bun:test'

// Substitute the two Generative UI gates so each test can toggle a track
// without touching the remote capability cache or the Settings kill switches.
// The real two-level intersection is covered by config/__tests__/generative-ui.test.ts.
let inlineEnabled = true
let canvasEnabled = true
mock.module('../../config/generative-ui.ts', () => ({
  GenerativeUiCapabilitySchema: {
    safeParse: (value: unknown) => ({ success: true as const, data: value }),
    parse: (value: unknown) => value,
  },
  setGenerativeUiRemoteCapability: () => {},
  isGenerativeUiRemoteInlineDisabled: () => false,
  isGenerativeUiRemoteCanvasDisabled: () => false,
  isGenerativeUiInlineEnabled: () => inlineEnabled,
  isGenerativeUiCanvasEnabled: () => canvasEnabled,
}))

// Stub the preferences module exactly like system.test.ts does, so the prompt
// never depends on the developer's real on-disk preferences.
let mockIncludeCoAuthoredBy = false
mock.module('../../config/preferences.ts', () => ({
  getCoAuthorPreference: () => mockIncludeCoAuthoredBy,
  formatPreferencesForPrompt: () => '',
}))

import { getSystemPrompt } from '../system'
import { DOC_REFS } from '../../docs/index.ts'

const SECTION_HEADING = '## Interactive UI and Apps'
const INLINE_PARAGRAPH = 'You can render interactive UI cards inline in the chat with the `render_ui` tool.'
const CANVAS_PARAGRAPH_START = 'You can build small web apps for the user in the conversation with the `generate_app` tool'
const OWN_APP_SENTENCE = 'An app created in a conversation is the user\'s own app'
const GENUI_DOC_LINE = `Full reference: \`${DOC_REFS.genUi}\``
const BUILTIN_EXAMPLE_WITH_CREATE_APP = '(e.g. `polo-upload-app`, `polo-upload-skill`, `polo-create-app`)'
const BUILTIN_EXAMPLE_BASELINE = '(e.g. `polo-upload-app`, `polo-upload-skill`)'
const CONFIG_TABLE_ROW_SENTENCE = 'Reference for `render_ui` / `generate_app`; read the `polo-create-app` skill BEFORE the first `generate_app` call'
const DOC_TABLE_BASELINE_ROW = `| Generative UI | \`${DOC_REFS.genUi}\` | BEFORE using \`render_ui\` or \`generate_app\` |`

function buildPrompt(): string {
  return getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
}

function countOccurrences(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1
}

beforeEach(() => {
  inlineEnabled = true
  canvasEnabled = true
})

describe('Interactive UI and Apps section of the system prompt', () => {
  it('POO-592 GG-02: the cards paragraph names the content moment (decide / choose / confirm / act)', () => {
    const prompt = buildPrompt()

    expect(prompt).toContain(
      'Use it instead of plain text when the user should decide, choose, confirm or act on data — the tool description carries the authoritative component catalog and rules.',
    )
    // The old trigger phrase is gone, not just augmented: a change that adds
    // the new sentence while keeping the old one must fail here.
    expect(prompt).not.toContain('when the answer is actionable or data-dense')
  })

  it('with both tracks on, merges cards and apps into one section, points at polo-create-app, and keeps no Canvas Apps wording', () => {
    const prompt = buildPrompt()

    expect(prompt).toContain(SECTION_HEADING)
    expect(prompt).toContain(INLINE_PARAGRAPH)
    expect(prompt).toContain(CANVAS_PARAGRAPH_START)
    expect(prompt).toContain(OWN_APP_SENTENCE)
    expect(prompt).toContain('read the built-in skill `polo-create-app`')
    expect(prompt).toContain(GENUI_DOC_LINE)
    expect(prompt).not.toContain('## Canvas Apps')
    expect(prompt).not.toContain('## Interactive UI Cards')
    // The duplicated contract bullet list was removed from the prompt — the
    // tool description is the only authority for the HTML contract.
    expect(prompt).not.toContain('512 KB hard limit per bundle')
    expect(prompt).not.toContain('Contract:')
  })

  it('with the inline track off, the cards paragraph disappears but the section stays for apps', () => {
    inlineEnabled = false
    const prompt = buildPrompt()

    expect(prompt).toContain(SECTION_HEADING)
    expect(prompt).not.toContain(INLINE_PARAGRAPH)
    expect(prompt).toContain(CANVAS_PARAGRAPH_START)
    expect(prompt).toContain(GENUI_DOC_LINE)
  })

  it('with the canvas track off, the apps paragraph disappears but the section stays for cards', () => {
    canvasEnabled = false
    const prompt = buildPrompt()

    expect(prompt).toContain(SECTION_HEADING)
    expect(prompt).toContain(INLINE_PARAGRAPH)
    expect(prompt).toContain(GENUI_DOC_LINE)
    expect(prompt).not.toContain(OWN_APP_SENTENCE)
    expect(prompt).not.toContain('read the built-in skill `polo-create-app`')
  })

  it('with both tracks off, the whole section is absent', () => {
    inlineEnabled = false
    canvasEnabled = false
    const prompt = buildPrompt()

    expect(prompt).not.toContain(SECTION_HEADING)
    expect(prompt).not.toContain(INLINE_PARAGRAPH)
    expect(prompt).not.toContain(CANVAS_PARAGRAPH_START)
    expect(prompt).not.toContain(GENUI_DOC_LINE)
  })
})

describe('polo-create-app availability gating (APPSKILL-09)', () => {
  it('canvas off: the rendered prompt contains zero polo-create-app occurrences regardless of the inline track', () => {
    inlineEnabled = true
    canvasEnabled = false
    let prompt = buildPrompt()
    expect(countOccurrences(prompt, 'polo-create-app')).toBe(0)
    // Zero occurrences is not enough — the canvas-off fallback branch must
    // leave the baseline wording intact: the doc-table row without the skill
    // pointer, the baseline built-in example, and exactly one generate_app
    // mention (the one inside the doc-table row).
    expect(prompt).toContain(DOC_TABLE_BASELINE_ROW)
    expect(prompt).toContain(BUILTIN_EXAMPLE_BASELINE)
    expect(countOccurrences(prompt, 'generate_app')).toBe(1)

    inlineEnabled = false
    prompt = buildPrompt()
    expect(countOccurrences(prompt, 'polo-create-app')).toBe(0)
    expect(prompt).toContain(DOC_TABLE_BASELINE_ROW)
    expect(prompt).toContain(BUILTIN_EXAMPLE_BASELINE)
    expect(countOccurrences(prompt, 'generate_app')).toBe(1)
  })

  it('canvas on: the built-in example and the configuration-table sentence each appear exactly once regardless of the inline track', () => {
    inlineEnabled = true
    const prompt = buildPrompt()
    expect(countOccurrences(prompt, BUILTIN_EXAMPLE_WITH_CREATE_APP)).toBe(1)
    expect(countOccurrences(prompt, CONFIG_TABLE_ROW_SENTENCE)).toBe(1)
    expect(prompt).not.toContain(BUILTIN_EXAMPLE_BASELINE)

    inlineEnabled = false
    const promptWithoutCards = buildPrompt()
    expect(countOccurrences(promptWithoutCards, BUILTIN_EXAMPLE_WITH_CREATE_APP)).toBe(1)
    expect(countOccurrences(promptWithoutCards, CONFIG_TABLE_ROW_SENTENCE)).toBe(1)
  })
})
