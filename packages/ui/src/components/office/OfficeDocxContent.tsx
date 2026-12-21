/**
 * POO-304 (D8) — the Word (.docx) renderer, `docx-preview@0.4.0` (pinned).
 *
 * `renderAsync` options mirror ZCode's viewer/panel pair (office-runtime
 * DocxView.tsx + previewPaneOfficeDocxContent.tsx — 借鉴逻辑，不复制其
 * `#ui/…` 导入、样式表或资产加载器; both sources verified against the
 * office-spike REPORT). Render happens into a DETACHED container and only a
 * finished render attaches — a slow render never flashes into the live DOM.
 *
 * Security: `useBase64URL: true` inlines media as data: URLs (no blob: and no
 * network fetches); `renderComments/Changes/AltChunks` stay off (Spec 第四节:
 * comments and tracked changes are not rendered); the link guard covers every
 * anchor the parser emits.
 */

import { useEffect, useRef, useState } from 'react'
import { renderAsync, type Options } from 'docx-preview'
import { installLinkGuard, scrollToDocumentAnchor } from './office-link-guard'
import type { OfficeContentProps } from './OfficePreview'

const DOCX_RENDER_OPTIONS = {
  breakPages: true,
  debug: false,
  experimental: true,
  ignoreFonts: false,
  ignoreHeight: false,
  // docx-preview@0.4.0 merges same-paper-size sections when this is false,
  // losing the page break after a cover section (ZCode's verified option set).
  ignoreLastRenderedPageBreak: true,
  ignoreWidth: false,
  inWrapper: true,
  renderAltChunks: false,
  renderChanges: false,
  renderComments: false,
  renderEndnotes: true,
  renderFooters: true,
  renderFootnotes: true,
  renderHeaders: true,
  useBase64URL: true,
} satisfies Partial<Options>

/**
 * Word list bullets use private-use glyphs of the Symbol/Wingdings fonts that
 * the device does not have; map the common ones onto Unicode bullets inside
 * the generated numbering CSS (ported from ZCode DocxView.fixSymbolBullets).
 */
const SYMBOL_BULLETS: Record<number, string> = {
  0xf0b7: '\u2022',
  0xf0a7: '\u25aa',
  0xf06f: '\u25e6',
  0xf0a8: '\u25cb',
  0xf0d8: '\u27a2',
  0xf0e0: '\u27a2',
  0xf0fc: '\u2713',
  0xf076: '\u2756',
}

function fixSymbolBullets(styleHost: HTMLElement): void {
  for (const style of Array.from(styleHost.querySelectorAll('style'))) {
    const text = style.textContent ?? ''
    const next = text.replace(
      /[\uf020-\uf0ff]/g,
      (char: string) => SYMBOL_BULLETS[char.charCodeAt(0)] ?? '\u2022',
    )
    if (next !== text) style.textContent = next
  }
}

/** Unique per-mount class so the injected paper styles stay scoped. */
let docxClassCounter = 0

export default function OfficeDocxContent({ bytes, isDark, onOpenLink, onReady, onFailed }: OfficeContentProps) {
  const hostRef = useRef<HTMLDivElement | null>(null)
  const callbacks = useRef({ onOpenLink, onReady, onFailed })
  callbacks.current = { onOpenLink, onReady, onFailed }
  // `unique per component instance` — a re-render of the SAME document keeps
  // its class (the effect keyed on bytes re-renders into a fresh container).
  const [className] = useState(() => `polo-docx-preview-${++docxClassCounter}`)

  useEffect(() => {
    const host = hostRef.current
    if (!host) return
    let active = true
    let disposeGuard: (() => void) | undefined

    const styleHost = document.createElement('div')
    const bodyHost = document.createElement('div')
    bodyHost.dataset.docxBody = ''

    host.replaceChildren()
    renderAsync(bytes, bodyHost, styleHost, { ...DOCX_RENDER_OPTIONS, className })
      .then(() => {
        if (!active) return
        fixSymbolBullets(styleHost)

        // The generated wrapper carries a grey background + fixed padding and
        // the pages a heavy 50% shadow (ZCode's Polo-side adjustments) —
        // replace them with the app's quiet paper look.
        const wrapper = bodyHost.querySelector<HTMLElement>(`.${className}-wrapper`)
        if (wrapper) {
          wrapper.style.background = 'transparent'
          wrapper.style.padding = '0'
          wrapper.style.width = 'max-content'
        }
        const paperStyle = document.createElement('style')
        paperStyle.dataset.docxPaperStyle = ''
        paperStyle.textContent = [
          `.${className}-wrapper>section.${className} {`,
          // POO-452 B2 复审修正: 纸面恒白 #ffffff，深浅两主题同值——docx-preview
          // renderDefaultStyle 对节内文字写死 `color: black`（docx-preview.mjs
          // `.${c} { color: black; … }`），纸面若跟 --surface 走暗面则黑字不可读，
          // 字面量系有意豁免（先例：AssetRow.tsx 强调描边的内联豁免注释）。
          '  background: #ffffff;',
          '  margin: 0 auto 16px;',
          // POO-452 B2 (D2): 真阴影退 1px 细线（shadow-thin 等值），颜色走令牌。
          '  box-shadow: 0 0 0 1px rgba(var(--foreground-rgb), 0.06);',
          '}',
          `.${className}-wrapper { margin: 0 auto; }`,
        ].join('\n')
        styleHost.appendChild(paperStyle)

        host.replaceChildren(styleHost, bodyHost)
        // `#bookmark` links (Word TOC) scroll INSIDE the document: docx-preview
        // renders bookmarkStart as `<span id="{name}">` and internal
        // hyperlinks as `href="#{anchor}"` (U4 review P2 — 文档内定位接线).
        disposeGuard = installLinkGuard(host, (url) => callbacks.current.onOpenLink(url), (hash) =>
          scrollToDocumentAnchor(host, hash),
        )
        callbacks.current.onReady()
      })
      .catch((error: unknown) => {
        if (active) callbacks.current.onFailed(error)
      })

    return () => {
      active = false
      disposeGuard?.()
      host.replaceChildren()
    }
  }, [bytes, className])

  // The paper stays white in both themes (`background: #ffffff` above) —
  // docx-preview hardcodes `color: black` on section text, so a theme-following
  // paper would go black-on-dark. `isDark` is part of the content contract and
  // intentionally unused here.
  void isDark
  return <div ref={hostRef} data-testid="office-docx-content" data-office-preview-kind="docx" className="min-h-0 min-w-0" />
}
