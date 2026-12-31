/**
 * POO-585 U5 (plan §1-⑨) — the raw HTML nodes end to end:
 * - round-trip equality `ser(parse(s)) === s` for block / inline / comment
 *   HTML through the SAME parse surface the editing editor and the guard
 *   share (createMarkdownGuardEditor);
 * - the raw source rides node attrs verbatim (rawHtmlBlock/rawHtmlInline);
 * - SECURITY: a document carrying `<script>`/`onerror`/`onmouseover` mounts
 *   with NO script/img elements in the editor DOM, the globals stay
 *   undefined, and the raw source is visible as code-style text;
 * - regression pin: markdown-it-task-lists' injected checkbox html_inline
 *   keeps its verbatim pass-through (the data-checked parse depends on it).
 *
 * Run per-file:
 * `bun test ./apps/electron/src/renderer/components/file-editor/__tests__/tiptap-raw-html.isolated.tsx`
 */

import { afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

if (typeof window === 'undefined') {
  GlobalRegistrator.register({})
}

const React = await import('react')
const { render, cleanup, act } = await import('@testing-library/react')
const { setupI18n } = await import('@polo-ai/shared/i18n')
const { createMarkdownGuardEditor, TiptapMarkdownEditor } = await import('@polo-ai/ui/tiptap')

beforeAll(async () => {
  setupI18n().changeLanguage('en')
})

afterEach(cleanup)

type GuardJson = { type: string; attrs?: Record<string, unknown>; content?: { type: string; attrs?: Record<string, unknown>; text?: string; content?: unknown[] }[] }

interface GuardSurface {
  commands: { setContent(content: string): unknown }
  storage: { markdown?: { getMarkdown?: () => string } }
  getJSON(): GuardJson
  destroy(): void
}

function roundTrip(source: string): { output: string; json: GuardJson } {
  const editor = createMarkdownGuardEditor('') as unknown as GuardSurface
  act(() => {
    editor.commands.setContent(source)
  })
  const output = editor.storage.markdown?.getMarkdown?.() ?? ''
  const json = editor.getJSON()
  editor.destroy()
  return { output, json }
}

describe('raw HTML round-trip (ser(parse(s)) === s)', () => {
  const CASES: Array<[string, string, string]> = [
    ['block element', '<div class="box">hello</div>', '<div class="box">hello</div>'],
    ['block element + paragraph', '<div class="box">hello</div>\n\nworld', '<div class="box">hello</div>\n\nworld'],
    ['inline element', 'Hello <span style="color:red">red</span> world.', 'Hello <span style="color:red">red</span> world.'],
    ['block comment', '<!-- a note -->', '<!-- a note -->'],
    ['inline comment', 'before <!-- secret --> after', 'before <!-- secret --> after'],
    ['html table', '<table><tr><td>x</td></tr></table>\n', '<table><tr><td>x</td></tr></table>'],
    ['two paragraphs of html', '<p>para one</p>\n\n<p>para two</p>', '<p>para one</p>\n\n<p>para two</p>'],
    ['script block', '<script>window.__pwned=1</script>\n', '<script>window.__pwned=1</script>'],
    ['html + markdown mixed', 'text\n\n<br/>\n\nmore', 'text\n\n<br/>\n\nmore'],
  ]

  for (const [name, source, expected] of CASES) {
    it(`${name} round-trips exactly and is idempotent`, () => {
      const first = roundTrip(source)
      expect(first.output).toBe(expected)
      // The canonical form is a fixed point — a second pass writes nothing new.
      expect(roundTrip(first.output).output).toBe(first.output)
    })
  }

  it('the raw source rides the node attrs verbatim (no re-encoding)', () => {
    const { json } = roundTrip('<div class="box">hello</div>\n\nHello <span style="color:red">red</span> world.')
    const doc = JSON.stringify(json)
    expect(doc).toContain('"type":"rawHtmlBlock"')
    expect(doc).toContain('"type":"rawHtmlInline"')
    expect(doc).toContain('"html":"<div class=\\"box\\">hello</div>"')
    // Inline HTML splits at markdown-it's html_inline token granularity: the
    // open tag, the inner text (a plain text node) and the close tag are
    // separate nodes — serialization writes them back verbatim in order.
    expect(doc).toContain('"html":"<span style=\\"color:red\\">"')
    expect(doc).toContain('"html":"</span>"')
    expect(doc).toContain('"text":"red"')
    // The schema has NO html-ish node types beyond the raw carriers.
    expect(doc).not.toContain('"type":"markdownHTMLNode"')
  })

  it('regression pin: the task-list checkbox html_inline keeps its verbatim pass-through', () => {
    // markdown-it-task-lists injects `<input class="task-list-item-checkbox" …>`
    // as an html_inline token; tiptap-markdown's taskItem updateDOM consumes
    // the REAL input (querySelector('input') → data-checked). Placeholdering
    // it produced checked:false + literal `<input>` in the markdown.
    const { output, json } = roundTrip('- [x] done\n- [ ] todo\n')
    expect(JSON.stringify(json)).toContain('"checked":true')
    expect(JSON.stringify(json)).not.toContain('rawHtmlInline')
    expect(output).not.toContain('<input')
    expect(output).toContain('- [x] done')
  })

  it('review P2-5: a CRAFTED task-list-checkbox-shaped inline tag takes the placeholder door (no live input element)', () => {
    // The verbatim door is an EXACT match of the two plugin-emitted strings —
    // a user-authored tag that merely STARTS with the class must placeholder
    // like every other raw HTML, never materialize as live DOM.
    const crafted = 'Before <input class="task-list-item-checkbox" type="image" src="x" onerror="window.__pwned = 4"> after'
    const { json } = roundTrip(crafted)
    // The source rides the rawHtmlInline attr (placeholder door), NOT verbatim.
    expect(JSON.stringify(json)).toContain('"type":"rawHtmlInline"')
    expect(JSON.stringify(json)).toContain('task-list-item-checkbox')

    const view = render(
      React.createElement(TiptapMarkdownEditor, { content: crafted, editable: false } as never),
    )
    // Nothing materialized as live DOM: no <input> element, no fired handler.
    expect(view.container.querySelector('input')).toBeNull()
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()
    // The raw source IS the content — visible as code-style text.
    expect(view.container.textContent).toContain('<input class="task-list-item-checkbox" type="image" src="x" onerror="window.__pwned = 4">')
    expect(view.container.querySelectorAll('.raw-html-source').length).toBeGreaterThan(0)
    view.unmount()
  })
})

describe('raw HTML is inert in the mounted editor DOM (security bottom line)', () => {
  it('a script/onerror document creates no script/img elements, defines no globals, and shows the source as text', () => {
    const content = [
      '# Safe title',
      '',
      '<script>window.__pwned = 1</script>',
      '',
      '<img src=x onerror="window.__pwned = 2">',
      '',
      'Before <span onmouseover="window.__pwned = 3">hover</span> after',
    ].join('\n')

    const view = render(
      React.createElement(TiptapMarkdownEditor, { content, editable: false } as never),
    )

    // Nothing materialized as live DOM.
    expect(view.container.querySelector('script')).toBeNull()
    expect(view.container.querySelector('img')).toBeNull()
    expect(view.container.querySelector('span[onmouseover]')).toBeNull()
    expect((window as unknown as { __pwned?: number }).__pwned).toBeUndefined()

    // The raw source IS the content — visible as code-style text.
    expect(view.container.textContent).toContain('<script>window.__pwned = 1</script>')
    expect(view.container.textContent).toContain('<img src=x onerror="window.__pwned = 2">')
    expect(view.container.textContent).toContain('<span onmouseover="window.__pwned = 3">hover</span>')
    // Rendered through the raw-html node's code display, not raw markup.
    expect(view.container.querySelectorAll('.raw-html-source').length).toBeGreaterThan(0)
    view.unmount()
  })
})
