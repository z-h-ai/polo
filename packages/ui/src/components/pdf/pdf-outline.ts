/**
 * pdf-outline (POO-449 U5) — flattens `pdf.getOutline()`'s tree into a
 * plain ordered list for PdfPagedViewer's TOC panel. Pure async functions,
 * no React, so the resolution rules are unit-testable against a fake proxy.
 *
 * Page-number resolution per outline item: a string `dest` is a NAMED
 * destination → `pdf.getDestination(name)` yields the explicit dest array;
 * the array's first element is the page ref → `pdf.getPageIndex(ref)` is
 * 0-based (+1 for display). Malformed PDFs sometimes carry the ref itself
 * as an `"n g R"` string — parsed into `{ num, gen }` before the lookup.
 * Anything unresolved keeps `pageNumber: null` (the entry renders disabled).
 */

/** Structural slice of pdf.js' PDFDocumentProxy the flattener needs. */
export interface PdfOutlineSource {
  getOutline(): Promise<PdfOutlineNode[] | null | undefined>
  getDestination?(id: string): Promise<Array<unknown> | null>
  getPageIndex?(ref: { num: number; gen: number }): Promise<number>
}

export interface PdfOutlineNode {
  title?: string
  dest?: string | Array<unknown> | null
  items?: PdfOutlineNode[] | null
}

export interface PdfOutlineEntry {
  /** 0-based nesting depth of the item (root entries are 0). */
  depth: number
  title: string
  /** 1-based page number, or null when the destination could not be resolved. */
  pageNumber: number | null
}

/** Hard cap so a malformed (cyclic or gigantic) outline cannot hang the viewer. */
const MAX_ENTRIES = 2000

const RAW_REF_PATTERN = /^(\d+)\s+(\d+)\s+R$/

async function resolveDestPageNumber(
  pdf: PdfOutlineSource,
  dest: string | Array<unknown> | null | undefined,
): Promise<number | null> {
  try {
    let explicit = dest
    if (typeof dest === 'string') {
      if (!pdf.getDestination) return null
      explicit = await pdf.getDestination(dest)
    }
    if (!Array.isArray(explicit) || explicit.length === 0) return null
    const ref = explicit[0]
    if (ref == null) return null

    let normalized: { num: number; gen: number } | null = null
    if (typeof ref === 'string') {
      const match = RAW_REF_PATTERN.exec(ref.trim())
      if (!match) return null
      normalized = { num: Number(match[1]), gen: Number(match[2]) }
    } else if (typeof ref === 'object' && typeof (ref as { num?: unknown }).num === 'number') {
      normalized = ref as { num: number; gen: number }
    }
    if (!normalized || !pdf.getPageIndex) return null

    const index = await pdf.getPageIndex(normalized)
    return Number.isInteger(index) && index >= 0 ? index + 1 : null
  } catch {
    return null
  }
}

/**
 * Depth-first flatten of the outline tree (document order). A missing or
 * empty outline flattens to `[]` — the viewer then renders no TOC toggle.
 */
export async function flattenPdfOutline(pdf: PdfOutlineSource): Promise<PdfOutlineEntry[]> {
  let root: PdfOutlineNode[] | null | undefined
  try {
    root = await pdf.getOutline()
  } catch {
    return []
  }
  if (!root || root.length === 0) return []

  const entries: PdfOutlineEntry[] = []
  const walk = async (nodes: PdfOutlineNode[] | null | undefined, depth: number): Promise<void> => {
    if (!nodes) return
    for (const node of nodes) {
      if (!node || entries.length >= MAX_ENTRIES) return
      entries.push({
        depth,
        title: typeof node.title === 'string' ? node.title : '',
        pageNumber: await resolveDestPageNumber(pdf, node.dest),
      })
      if (node.items && node.items.length > 0) await walk(node.items, depth + 1)
    }
  }
  await walk(root, 0)
  return entries
}

/**
 * Indices of the TOC entries to HIGHLIGHT for `pageNumber`: every matching
 * entry plus its ancestor chain (the closest preceding entries with each
 * smaller depth). Pure so the highlight rule is unit-testable.
 */
export function computeActiveOutlineIndices(
  entries: ReadonlyArray<PdfOutlineEntry>,
  pageNumber: number | null,
): Set<number> {
  const active = new Set<number>()
  if (pageNumber == null) return active
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index]
    if (!entry || entry.pageNumber !== pageNumber) continue
    active.add(index)
    let expectedDepth = entry.depth - 1
    let cursor = index - 1
    while (cursor >= 0 && expectedDepth >= 0) {
      const ancestor = entries[cursor]
      if (!ancestor) break
      if (ancestor.depth === expectedDepth) {
        active.add(cursor)
        expectedDepth -= 1
      } else if (ancestor.depth < expectedDepth) {
        break
      }
      cursor -= 1
    }
  }
  return active
}
