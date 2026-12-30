/**
 * POO-585 U4 — the PDF 200% fix's static guard (plan §1-⑧ / risk 3):
 * - the CHAT-side global clamps in apps/electron/src/renderer/index.css stay
 *   byte-for-byte on their contract (the chat PDF block depends on them —
 *   the fix must never widen its blast radius);
 * - the paged viewer's scoped override file carries BOTH overrides under the
 *   `.pdf-paged-viewer-scroll` prefix (specificity (0,2,0) beats (0,1,0),
 *   load order irrelevant);
 * - the wiring: PdfPagedViewer imports the file and marks its scroll
 *   container with the class.
 *
 * Run per-file: `bun test ./packages/ui/src/components/pdf/__tests__/pdf-paged-zoom-css.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const WORKTREE_ROOT = join(import.meta.dir, '../../../../..', '..')
// ^ …/packages/ui/src/components/pdf/__tests__ → worktree root (6 levels up).
const globalCss = readFileSync(join(WORKTREE_ROOT, 'apps/electron/src/renderer/index.css'), 'utf-8')
const scopedCss = readFileSync(join(import.meta.dir, '../pdf-paged-viewer.css'), 'utf-8')
const viewer = readFileSync(join(import.meta.dir, '../PdfPagedViewer.tsx'), 'utf-8')

/** Strip comments so the assertions read real CSS, not this file's prose. */
function stripComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, '')
}

describe('chat-side global PDF clamps stay untouched (plan 不变项 5)', () => {
  const css = stripComments(globalCss)

  it('.react-pdf__Page keeps the max-width:100% clamp', () => {
    expect(css).toMatch(/\.react-pdf__Page\s*\{[^}]*max-width:\s*100%;[^}]*\}/)
  })

  it('.react-pdf__Page__canvas keeps max-width:100% AND height:auto !important', () => {
    expect(css).toMatch(/\.react-pdf__Page__canvas\s*\{[^}]*max-width:\s*100%;[^}]*height:\s*auto\s*!important;[^}]*\}/)
  })

  it('the global rules carry NO .pdf-paged-viewer-scroll scoping (the fix did not touch them)', () => {
    expect(css).not.toContain('pdf-paged-viewer-scroll')
  })
})

describe('the paged viewer scoped override (plan §1-⑧)', () => {
  const css = stripComments(scopedCss)

  it('overrides .react-pdf__Page max-width under the .pdf-paged-viewer-scroll prefix', () => {
    expect(css).toMatch(/\.pdf-paged-viewer-scroll\s+\.react-pdf__Page\s*\{[^}]*max-width:\s*none;[^}]*\}/)
  })

  it('overrides .react-pdf__Page__canvas max-width AND height under the same prefix (mirrors both global clamps)', () => {
    expect(css).toMatch(/\.pdf-paged-viewer-scroll\s+\.react-pdf__Page__canvas\s*\{[^}]*max-width:\s*none;[^}]*height:\s*auto\s*!important;[^}]*\}/)
  })

  it('every rule in the file is scoped — nothing global ships from here', () => {
    const unscoped = css.replace(/\.pdf-paged-viewer-scroll\s+\.react-pdf__(?:Page__canvas|Page)\s*\{[^}]*\}/g, '')
    expect(unscoped.trim()).toBe('')
  })
})

describe('the paged viewer wiring', () => {
  it('PdfPagedViewer imports pdf-paged-viewer.css and marks its scroll container', () => {
    expect(viewer).toContain("import './pdf-paged-viewer.css'")
    expect(viewer).toContain('pdf-paged-viewer-scroll')
    // The wrapper keeps the left edge reachable once content outgrows the container.
    expect(viewer).toMatch(/className="flex min-h-full w-max min-w-full flex-col items-center p-4"/)
  })
})
