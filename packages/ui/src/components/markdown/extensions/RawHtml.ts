/**
 * POO-585 (plan §1-⑨) — the EMBEDDED HTML nodes: `rawHtmlBlock` /
 * `rawHtmlInline`. Raw HTML in a markdown file stops being a guard downgrade
 * and becomes content the editor can represent and write back losslessly.
 *
 * Three doors open together (the guard's parse surface —
 * `createMarkdownGuardEditor` — shares `markdownCoreNodes`, so all three
 * apply to the guard too):
 * 1. these two nodes join `markdownCoreNodes()`;
 * 2. the legacy markdown extension runs with `html: true`, so markdown-it
 *    tokenizes raw HTML instead of escaping it into prose;
 * 3. `markdown.parse.setup` (tiptap-markdown 0.9.0's per-parse hook)
 *    OVERRIDES markdown-it's `html_block` / `html_inline` renderer rules so
 *    the rendered HTML string carries PLACEHOLDER elements
 *    (`div[data-raw-html]` / `span[data-raw-html]`) whose attribute holds the
 *    ESCAPED raw source — the original HTML is never materialized as DOM.
 *    The node `parseDOM` rules read the attribute back (the DOM parser
 *    decodes entities once, so the attr is the raw text again).
 *
 * SECURITY BOTTOM LINE: raw HTML never becomes live DOM. The renderer rules
 * escape it into an attribute; `renderHTML` emits it as a TEXT child
 * (code-style, via `document.createTextNode`) — no `innerHTML` anywhere — so
 * `<script>` and `on*` handlers render as inert code text.
 *
 * Serialization mirrors tiptap-markdown's own `markdownHTMLNode` shape:
 * `state.write(attrs.html)` (+ `closeBlock` for the block node), writing the
 * raw source back verbatim. The stability and visible-text gates of the
 * markdown guard stay in charge: a source whose HTML cannot round-trip
 * cleanly still degrades to source mode (and is never written).
 */
import { Node, mergeAttributes } from '@tiptap/core'

/** The raw HTML source carried verbatim in attrs (never parsed as markup). */
export interface RawHtmlAttributes {
  html: string
}

/** markdown-it strips ONE trailing newline from a block token before the blank line — mirror that so `ser(parse(s)) === s`. */
function blockTokenContent(content: string): string {
  return content.replace(/\n+$/, '')
}

/**
 * markdown-it-task-lists (installed by tiptap-markdown's own TaskList spec)
 * injects its checkbox as an html_inline TOKEN holding one of these two
 * fixed, plugin-generated strings (makeCheckbox, `disableCheckboxes` default
 * true → ` disabled="" `; verified against node_modules dist). tiptap-markdown's
 * taskItem `updateDOM` consumes the REAL input element (querySelector('input')
 * → data-checked), so exactly THESE tokens must keep rendering verbatim —
 * placeholdering them would break the checked-state parse (and they were
 * verbatim under `html: false` before POO-585 anyway; a user typing one of
 * these exact strings gets the identical pre-change outcome).
 *
 * EXACT match, not a prefix (review P2-5): anything else that merely STARTS
 * with the class — e.g. a user-authored `<input class="task-list-item-checkbox"
 * type="image" src=x onerror=…>` — must take the placeholder door like every
 * other raw HTML, or an inline tag would materialize as live DOM.
 */
const TASK_LIST_CHECKBOX_STRINGS: readonly string[] = [
  '<input class="task-list-item-checkbox" disabled="" type="checkbox">',
  '<input class="task-list-item-checkbox" checked="" disabled="" type="checkbox">',
]

function rawHtmlBlockParseSetup(md: {
  renderer: { rules: Record<string, ((...args: never[]) => string) | null> }
  utils: { escapeHtml(value: string): string }
}): void {
  const escapeHtml = md.utils.escapeHtml
  md.renderer.rules.html_block = ((tokens: { content: string }[], idx: number) => {
    return `<div data-raw-html="${escapeHtml(blockTokenContent(tokens[idx]!.content))}"></div>`
  }) as never
  md.renderer.rules.html_inline = ((tokens: { content: string }[], idx: number) => {
    const content = tokens[idx]!.content
    if (TASK_LIST_CHECKBOX_STRINGS.includes(content)) return content
    return `<span data-raw-html="${escapeHtml(content)}"></span>`
  }) as never
}

/** Block-level raw HTML (`<div>…</div>` on its own line, `<!-- -->`, doctypes…). */
export const RawHtmlBlock = Node.create({
  name: 'rawHtmlBlock',
  group: 'block',
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      html: { default: '' },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'div[data-raw-html]',
        getAttrs: (element) => ({ html: element.getAttribute('data-raw-html') ?? '' }),
      },
    ]
  },

  /** The escaped source as a TEXT child (code-style) — never live markup. */
  renderHTML({ node }) {
    return [
      'div',
      mergeAttributes({ 'data-raw-html': node.attrs.html, class: 'raw-html-source raw-html-source--block' }),
      ['code', {}, String(node.attrs.html)],
    ]
  },

  addStorage() {
    return {
      markdown: {
        serialize(state: { write(value: string): void; closeBlock(node: { isBlock: boolean }): void }, node: { attrs: RawHtmlAttributes; isBlock: boolean }) {
          state.write(node.attrs.html)
          if (node.isBlock) state.closeBlock(node)
        },
        parse: {
          // tiptap-markdown's MarkdownParser calls this with its markdown-it
          // instance before every parse (idempotent override).
          setup: rawHtmlBlockParseSetup,
        },
      },
    }
  },
})

/** Inline raw HTML (`<b>…</b>` inside a paragraph). */
export const RawHtmlInline = Node.create({
  name: 'rawHtmlInline',
  group: 'inline',
  inline: true,
  atom: true,
  selectable: true,

  addAttributes() {
    return {
      html: { default: '' },
    }
  },

  parseHTML() {
    return [
      {
        tag: 'span[data-raw-html]',
        getAttrs: (element) => ({ html: element.getAttribute('data-raw-html') ?? '' }),
      },
    ]
  },

  renderHTML({ node }) {
    return [
      'span',
      mergeAttributes({ 'data-raw-html': node.attrs.html, class: 'raw-html-source raw-html-source--inline' }),
      ['code', {}, String(node.attrs.html)],
    ]
  },

  addStorage() {
    return {
      markdown: {
        serialize(state: { write(value: string): void; closeBlock(node: { isBlock: boolean }): void }, node: { attrs: RawHtmlAttributes; isBlock: boolean }) {
          state.write(node.attrs.html)
          if (node.isBlock) state.closeBlock(node)
        },
        parse: {
          // The placeholder rules are shared; whichever node's setup runs
          // first installs them (both install the same pair).
          setup: rawHtmlBlockParseSetup,
        },
      },
    }
  },
})
