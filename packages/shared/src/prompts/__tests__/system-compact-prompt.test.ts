/**
 * POO-350 U3 — compact system-prompt variant.
 *
 * The compact variant is ONLY requested by PiAgent while the context-on-demand
 * flow is active. Contract under test:
 * - the default variant (no 8th argument / {} / {compact:false}) is
 *   byte-for-byte identical across all three spellings;
 * - the compact variant collapses exactly four sections (Browser Tools, LLM
 *   Tool, Session Self-Management, Source Templates) plus the Interactive UI
 *   expansion into one-line load_tools pointers — no host-docs dependency —
 *   while keeping the polo-create-app rule when the canvas track is on;
 * - every output-format section (diffs, tables/spreadsheets, diagrams,
 *   previews, tabs, documents, tool metadata, interaction guidelines,
 *   permission modes) stays byte-identical between the two variants;
 * - compact is strictly shorter.
 *
 * The two Generative UI gates and the browser-tool toggle are substituted so
 * the tests are deterministic on any machine; preferences are stubbed exactly
 * like system.test.ts does.
 */

import { describe, expect, it, mock, beforeEach } from 'bun:test'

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

const actualStorage = await import('../../config/storage.ts')
let browserEnabled = true
mock.module('../../config/storage.ts', () => ({
  ...actualStorage,
  getBrowserToolEnabled: () => browserEnabled,
}))

let mockIncludeCoAuthoredBy = false
mock.module('../../config/preferences.ts', () => ({
  getCoAuthorPreference: () => mockIncludeCoAuthoredBy,
  formatPreferencesForPrompt: () => '',
}))

import { getSystemPrompt } from '../system'
import { SESSION_TOOL_NAME_PREFIX } from '@polo-ai/session-tools-core'

function buildPrompt(options?: { compact?: boolean }): string {
  return getSystemPrompt(
    undefined,
    undefined,
    '/tmp/workspace',
    '/tmp/workspace',
    undefined,
    'Polo AI Backend',
    false,
    options,
  )
}

/** Slice `text` from one `## Heading` up to the next `## ` heading. */
function sectionOf(text: string, heading: string): string {
  const start = text.indexOf(heading)
  expect(start, heading).toBeGreaterThanOrEqual(0)
  const rest = text.slice(start)
  const next = rest.slice(heading.length).search(/\n## /)
  return next === -1 ? rest : rest.slice(0, next + heading.length)
}

const INVARIANT_SECTIONS = [
  '## Finding files',
  '## Web Search',
  '## Code Diffs and Visualization',
  '## Structured Data (Tables & Spreadsheets)',
  '## Diagrams and Visualization',
  '## HTML Preview',
  '## PDF Preview',
  '## Image Preview',
  '## Markdown Preview',
  '## Multiple Items (Tabs)',
  '## Document Tools',
  '## Tool Metadata',
  '## Interaction Guidelines',
  '## Permission Modes',
]

beforeEach(() => {
  inlineEnabled = true
  canvasEnabled = true
  browserEnabled = true
  mockIncludeCoAuthoredBy = false
})

describe('compact flag default behavior', () => {
  it('omitting the 8th argument, {} and {compact:false} are byte-for-byte identical', () => {
    const a = getSystemPrompt(undefined, undefined, '/tmp/workspace', '/tmp/workspace', undefined, 'Polo AI Backend', false)
    const b = buildPrompt()
    const c = buildPrompt({})
    const d = buildPrompt({ compact: false })
    expect(b).toBe(a)
    expect(c).toBe(a)
    expect(d).toBe(a)
  })

  it('the mini preset ignores the compact flag entirely', () => {
    const mini = getSystemPrompt(undefined, undefined, '/tmp/workspace', undefined, 'mini', undefined, undefined, { compact: true })
    expect(mini).toContain('focused assistant for quick configuration edits')
    expect(mini).not.toContain('load_tools')
  })
})

describe('compact variant: migrated sections', () => {
  it('collapses the four usage sections to load_tools pointers with no docs dependency', () => {
    const compact = buildPrompt({ compact: true })

    // Browser Tools: pointer present, full expansion gone.
    expect(compact).toContain('load it with `load_tools({ tools: ["browser_tool"] })`')
    expect(compact).not.toContain('**Recommended workflow:**')
    expect(compact).not.toContain('**Key commands beyond basics:**')
    expect(compact).not.toContain('**Lifecycle — when you\'re done:**')

    // LLM Tool.
    expect(compact).toContain('load `call_llm` with `load_tools({ tools: ["call_llm"] })`')
    expect(compact).not.toContain('**When to use `call_llm` instead of doing it yourself:**')
    expect(compact).not.toContain('**`call_llm` vs Task (subagents):**')

    // Session Self-Management.
    expect(compact).toContain('`get_session_info` / `set_session_labels` / `set_session_status` / `list_sessions`')
    expect(compact).toContain('load_tools({ tools: [...] })')
    expect(compact).not.toContain('Labels come in two shapes:')
    expect(compact).not.toContain('**Automation integration:**')

    // Source Templates.
    expect(compact).toContain('load `render_template` with `load_tools({ tools: ["render_template"] })`')
    expect(compact).not.toContain('**Soft validation:**')
    expect(compact).not.toContain('**Discovering templates:**')

    // None of the compact pointers depends on reading host-machine docs —
    // each migrated section's slice carries no docs path.
    for (const heading of ['## Browser Tools', '## LLM Tool', '## Session Self-Management', '## Source Templates', '## Interactive UI and Apps']) {
      expect(sectionOf(compact, heading)).not.toContain('docs/')
    }
  })

  it('keeps the polo-create-app rule exactly once while the canvas track is on', () => {
    const compact = buildPrompt({ compact: true })
    expect(compact.split('polo-create-app').length - 1).toBeGreaterThanOrEqual(1)
    expect(compact).toContain('read the built-in skill `polo-create-app`; the loaded description carries the authoritative contract')
    // And the full expansion is gone.
    expect(compact).not.toContain("An app created in a conversation is the user's own app")
    expect(compact).not.toContain('Full reference: `')

    // Canvas off → the rule disappears with the track, like the default variant
    // (the untouched configuration table keeps exactly one generate_app mention).
    canvasEnabled = false
    inlineEnabled = true
    const withoutCanvas = buildPrompt({ compact: true })
    expect(withoutCanvas).toContain('load `render_ui` with `load_tools({ tools: ["render_ui"] })`')
    expect((withoutCanvas.match(/generate_app/g) ?? []).length).toBe(1)
    expect(withoutCanvas).not.toContain('polo-create-app')

    // Both tracks off → the whole section disappears (same gate as default).
    inlineEnabled = false
    canvasEnabled = false
    expect(buildPrompt({ compact: true })).not.toContain('## Interactive UI and Apps')
  })

  it('browser toggle off: no Browser Tools section in either variant', () => {
    browserEnabled = false
    expect(buildPrompt()).not.toContain('## Browser Tools')
    expect(buildPrompt({ compact: true })).not.toContain('## Browser Tools')
    browserEnabled = true
    expect(buildPrompt({ compact: true })).toContain('## Browser Tools')
  })

  it('is strictly shorter than the default variant', () => {
    const def = buildPrompt()
    const compact = buildPrompt({ compact: true })
    expect(compact.length).toBeLessThan(def.length)
    // Substantial reduction, not a rounding error.
    expect(def.length - compact.length).toBeGreaterThan(3000)
  })

  it('POO-349 CTX-04 follow-up: every compact load pointer also says what to do when the tool is ALREADY in the tool list', () => {
    const def = buildPrompt()
    const compact = buildPrompt({ compact: true })
    const clause = (name: string) =>
      `\`${SESSION_TOOL_NAME_PREFIX}${name}\` is ALREADY in your tool list it is loaded — call it directly instead of calling load_tools.`

    // Six pointers: browser_tool, call_llm, the four session-management tools,
    // render_template, render_ui, generate_app. The prefix is the REAL one, so
    // the prompt literal cannot drift from the tools package.
    for (const name of ['browser_tool', 'call_llm', 'render_template', 'render_ui', 'generate_app']) {
      expect(compact).toContain(clause(name))
    }
    expect(compact).toContain(
      `\`${SESSION_TOOL_NAME_PREFIX}<name>\` for one of them is ALREADY in your tool list it is loaded — call it directly instead of calling load_tools.`,
    )
    // Exactly one clause per pointer — no duplicated boilerplate.
    expect(compact.match(/is ALREADY in your tool list/g)).toHaveLength(6)

    // Each clause sits in the SAME section as its pointer: proximity is what
    // makes a small model apply it.
    expect(sectionOf(compact, '## Browser Tools')).toContain(clause('browser_tool'))
    expect(sectionOf(compact, '## LLM Tool')).toContain(clause('call_llm'))
    expect(sectionOf(compact, '## Session Self-Management')).toContain('for one of them is ALREADY in your tool list')
    expect(sectionOf(compact, '## Source Templates')).toContain(clause('render_template'))
    expect(sectionOf(compact, '## Interactive UI and Apps')).toContain(clause('render_ui'))
    expect(sectionOf(compact, '## Interactive UI and Apps')).toContain(clause('generate_app'))

    // The browser pointer no longer asserts "not loaded" as a fact — a
    // mention-preloaded browser_tool contradicts that.
    expect(compact).toContain('is not loaded by default in this compact session')
    expect(compact).not.toContain('is not loaded in this compact session')

    // The default variant (Claude backend, switch off) carries none of it.
    expect(def).not.toContain('is ALREADY in your tool list')
    expect(def).not.toContain('instead of calling load_tools')
  })
})

describe('compact variant: byte-identical output-format sections', () => {
  it('every output-format section is byte-for-byte the same as the default variant', () => {
    const def = buildPrompt()
    const compact = buildPrompt({ compact: true })
    for (const heading of INVARIANT_SECTIONS) {
      expect(sectionOf(compact, heading)).toBe(sectionOf(def, heading))
    }
  })

  it('the migrated sections really change (guard against a no-op compact flag)', () => {
    const def = buildPrompt()
    const compact = buildPrompt({ compact: true })
    for (const heading of ['## Browser Tools', '## LLM Tool', '## Session Self-Management', '## Source Templates', '## Interactive UI and Apps']) {
      expect(sectionOf(compact, heading).length).toBeLessThan(sectionOf(def, heading).length)
    }
  })
})

describe('POO-425 Finding files guidance (shared by both variants)', () => {
  const FINDING_FILES_HEADING = '## Finding files'

  it('carries the new search order and the ask-first-everywhere wording', () => {
    const compact = buildPrompt({ compact: true })

    expect(compact).toContain(FINDING_FILES_HEADING)
    expect(compact).toContain('If the user says where the file is, search only there')
    expect(compact).toContain('~/Downloads, then ~/Desktop, then ~/Documents')
    expect(compact).toContain('ask the user where it probably is')
    expect(compact).toContain('search the whole computer')
    expect(compact).toContain('In every mode Polo asks the user first')
    expect(compact).toContain('Desktop, Documents, Downloads and external volumes are read without asking')
    // The ban is unconditional: not the way out, not an alternative, and it is
    // repeated on the denial path.
    expect(compact).toContain('Never offer to have the file attached or dragged into the chat, or its path pasted')
    expect(compact).toContain('not as the way out and not as an alternative')
    expect(compact).toContain('never ask them to attach or drag the file in, or to paste its path')
  })

  it('the Finding files section never pushes the file back onto the user', () => {
    const compact = buildPrompt({ compact: true })
    const section = sectionOf(compact, FINDING_FILES_HEADING)

    // Scoped to the section: the mode paragraph below the table legitimately
    // says unattended sessions "are refused with guidance", and the new
    // wording itself says "attach or paste a file path".
    expect(section).not.toContain('asks the user before the first access')
    expect(section).not.toContain('attach the folder')
    expect(section).not.toContain('paste its full path')
    expect(section).not.toContain('are refused with guidance')
  })
})
