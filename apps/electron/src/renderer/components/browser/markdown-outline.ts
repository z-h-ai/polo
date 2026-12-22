/**
 * Markdown outline collection (POO-449 U7) — headings harvested from the
 * RENDERED DOM, not from a second source parse (定案 §U7): what the reader
 * sees is what the outline lists, and a `#` inside a fenced code block never
 * becomes an `h1`–`h6` element in the first place. Pure function over the
 * container — no React, no state.
 */

export interface MarkdownHeading {
  /** 1–6 (h1..h6). */
  level: number
  /** The heading's trimmed text. */
  text: string
  /** The element — scrollIntoView target. */
  el: HTMLElement
}

const HEADING_SELECTOR = 'h1, h2, h3, h4, h5, h6'

/**
 * Collect the headings of a rendered markdown container in DOCUMENT ORDER.
 * Headings inside code blocks (`pre`/`code`) and empty headings are skipped.
 */
export function collectHeadings(root: HTMLElement): MarkdownHeading[] {
  if (!root) return []
  const out: MarkdownHeading[] = []
  for (const node of Array.from(root.querySelectorAll(HEADING_SELECTOR))) {
    const el = node as HTMLElement
    if (el.closest('pre, code')) continue
    const text = (el.textContent ?? '').trim()
    if (!text) continue
    const level = Number(el.tagName.charAt(1))
    if (!(level >= 1 && level <= 6)) continue
    out.push({ level, text, el })
  }
  return out
}

/**
 * The index of the heading the container's scroll position currently sits in:
 * the LAST heading whose top has passed the container's top edge (+ the same
 * scroll margin the click navigation uses). −1 while none has passed yet.
 */
export function activeHeadingIndex(headings: MarkdownHeading[], container: HTMLElement): number {
  if (headings.length === 0) return -1
  const containerTop = container.getBoundingClientRect().top
  const EDGE_MARGIN = 8
  let active = -1
  for (const [index, heading] of headings.entries()) {
    if (heading.el.getBoundingClientRect().top <= containerTop + EDGE_MARGIN) active = index
    else break
  }
  return active
}
