/**
 * POO-449 U3 (BUG-053) — the ⌘F routing decision, pure:
 * - web tabs keep the find bar (现状);
 * - pptx file tabs route to the viewer-find request (the U6b panel);
 * - every other kind (pdf/code/canvas/agent-less shapes) has NO receiver;
 * - legacy `.ppt` titles never route (those tabs carry the U10 convert face);
 * - the decision is case-insensitive and survives unbound reference markers.
 *
 * Run per-file: `bun test ./apps/electron/src/renderer/components/browser/__tests__/find-request-target.isolated.ts`
 */

import { describe, expect, it } from 'bun:test'
import { resolveFindRequestTarget } from '../find-request-target'

type Tab = Parameters<typeof resolveFindRequestTarget>[0]

function tab(kind: Tab extends null ? never : 'web' | 'file-html' | 'canvas', title: string, url: string): NonNullable<Tab> {
  return { kind, title, url } as NonNullable<Tab>
}

describe('resolveFindRequestTarget (POO-449 U3, BUG-053)', () => {
  it('web tabs route to the find bar (现状)', () => {
    expect(resolveFindRequestTarget(tab('web', 'Docs', 'https://example.com/docs'))).toBe('web')
  })

  it('pptx file tabs route to the viewer-find request', () => {
    expect(resolveFindRequestTarget(tab('file-html', 'deck.pptx', 'polo-file://local/tmp/deck.pptx'))).toBe('pptx')
    // Case-insensitive, project-file shapes included.
    expect(resolveFindRequestTarget(tab('file-html', '汇报.PPTX', 'polo-ref://project/asset-1'))).toBe('pptx')
    // The extension only in the url still routes (unbound marker fallback).
    expect(resolveFindRequestTarget(tab('file-html', 'deck', 'polo-ref://project/deck.pptx'))).toBe('pptx')
  })

  it('no tab (or a bare shape) routes nowhere', () => {
    expect(resolveFindRequestTarget(null)).toBe('none')
    expect(resolveFindRequestTarget(undefined)).toBe('none')
    expect(resolveFindRequestTarget({ kind: 'file-html', title: '', url: '' })).toBe('none')
  })

  it('non-pptx file tabs and canvas tabs have NO receiver (BUG-053: no more dead find bars)', () => {
    for (const candidate of [
      tab('file-html', 'guide.pdf', 'polo-file://local/tmp/guide.pdf'),
      tab('file-html', 'App.tsx', '/tmp/ws/App.tsx'),
      tab('file-html', 'notes.txt', '/tmp/ws/notes.txt'),
      tab('file-html', 'data.json', '/tmp/ws/data.json'),
      tab('file-html', 'report.docx', '/tmp/ws/report.docx'),
      tab('file-html', 'sheet.xlsx', '/tmp/ws/sheet.xlsx'),
      tab('canvas', 'Weather Card', ''),
    ]) {
      expect(resolveFindRequestTarget(candidate)).toBe('none')
    }
  })

  it('the LEGACY .ppt title never routes (those tabs carry the U10 convert face)', () => {
    expect(resolveFindRequestTarget(tab('file-html', '老稿.ppt', '/tmp/ws/老稿.ppt'))).toBe('none')
    // …and the .pptx check is not a prefix match.
    expect(resolveFindRequestTarget(tab('file-html', 'deck.pptx.bak', '/tmp/deck.pptx.bak'))).toBe('none')
  })
})
