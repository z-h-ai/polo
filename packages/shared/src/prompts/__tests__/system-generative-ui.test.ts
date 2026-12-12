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

import { getSystemPrompt } from '../system'

const SECTION_HEADING = '## Interactive UI and Apps'
const INLINE_PARAGRAPH = 'You can render interactive UI cards inline in the chat with the `render_ui` tool.'
const CANVAS_PARAGRAPH_START = 'You can build small web apps for the user in the conversation with the `generate_app` tool'
const OWN_APP_SENTENCE = 'An app created in a conversation is the user\'s own app'

function buildPrompt(): string {
  return getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace')
}

beforeEach(() => {
  inlineEnabled = true
  canvasEnabled = true
})

describe('Interactive UI and Apps section of the system prompt', () => {
  it('with both tracks on, merges cards and apps into one section, points at polo-create-app, and keeps no Canvas Apps wording', () => {
    const prompt = buildPrompt()

    expect(prompt).toContain(SECTION_HEADING)
    expect(prompt).toContain(INLINE_PARAGRAPH)
    expect(prompt).toContain(CANVAS_PARAGRAPH_START)
    expect(prompt).toContain(OWN_APP_SENTENCE)
    expect(prompt).toContain('read the built-in skill `polo-create-app`')
    expect(prompt).toContain('Full reference:')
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
  })

  it('with the canvas track off, the apps paragraph disappears but the section stays for cards', () => {
    canvasEnabled = false
    const prompt = buildPrompt()

    expect(prompt).toContain(SECTION_HEADING)
    expect(prompt).toContain(INLINE_PARAGRAPH)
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
  })
})
