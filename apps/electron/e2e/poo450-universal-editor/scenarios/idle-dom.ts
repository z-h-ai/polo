/**
 * UEE-33 — idle DOM stays clean (the opt-in assertion on the production tab
 * surfaces). While nothing is selected and no assistant change set exists:
 * - markdown/text: the direct-edit face mounts (U10's default for editable
 *   local files — its own face marker is documented and expected), but ZERO
 *   overlay nodes exist (layer/anchored cards/quiet marker/sync layer);
 * - office/pdf: zero `data-file-editor-*` nodes of ANY kind and zero
 *   `[data-testid^="file-editor"]` — the viewer DOM is exactly the pre-editor
 *   shape;
 * - the header save chip does not exist on a clean file.
 */
import { join } from 'node:path'
import type { Scenario } from './types'
import {
  FIXTURE_MD,
  FIXTURE_TXT,
  FIXTURE_PPTX,
  FIXTURE_PDF_60P,
  openFileTab,
  waitFor,
  waitForFileTab,
  settle,
  domCount,
  fileEditorNodes,
  fileEditorTestIds,
} from './helpers'

/** Overlay attributes that must NEVER exist while idle. The two face markers
 * (markdown/plain-text) are the U10 editing faces themselves — presence on an
 * editable file is the product design, recorded per format. */
const OVERLAY_ATTRS = [
  'data-file-editor-layer',
  'data-file-editor-ai-layer',
  'data-file-editor-ai-card',
  'data-file-editor-ai-diff',
  'data-file-editor-mini-input',
  'data-file-editor-pending-card',
  'data-file-editor-quiet-marker',
  'data-file-editor-three-option-card',
  'data-file-editor-sync-layer',
]

function overlayOnly(nodes: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
  return nodes.filter(n => OVERLAY_ATTRS.includes(String(n.attr)))
}

export const IDLE_DOM_CLEAN: Scenario = {
  id: 'UEE-33',
  title: 'idle DOM 无 data-file-editor-*：md/txt 零浮层；office/pdf 零任何编辑器节点',
  unit: 'U14',
  status: 'implemented',
  async run(ctx) {
    // ── markdown: face mounts, overlays don't. ──
    const mdPath = join(ctx.workspace, 'fixtures', FIXTURE_MD)
    await openFileTab(ctx, mdPath)
    await waitForFileTab(ctx, FIXTURE_MD)
    await waitFor(ctx, '[data-testid="markdown-file-editor"] p')
    await settle(ctx, 800)
    const mdNodes = await fileEditorNodes(ctx)
    ctx.check('md idle: zero overlay nodes', overlayOnly(mdNodes).length === 0, overlayOnly(mdNodes))
    ctx.check('md idle: no editor testids rendered', (await fileEditorTestIds(ctx)).length === 0, await fileEditorTestIds(ctx))
    ctx.check('md idle: no save chip on a clean file', await domCount(ctx, '[data-testid="file-editor-save-status"]') === 0, await domCount(ctx, '[data-testid="file-editor-save-status"]'))
    const mdFace = mdNodes.filter(n => String(n.attr) === 'data-file-editor-markdown-face')
    void ctx.evidence('UEE-33-md', { nodes: mdNodes, facePresent: mdFace.length > 0 })

    // ── plain text: same shape. ──
    const txtPath = join(ctx.workspace, 'fixtures', FIXTURE_TXT)
    await openFileTab(ctx, txtPath)
    await waitForFileTab(ctx, FIXTURE_TXT)
    await waitFor(ctx, '[data-testid="plain-text-file-editor"]')
    await settle(ctx, 800)
    const txtNodes = await fileEditorNodes(ctx)
    ctx.check('txt idle: zero overlay nodes', overlayOnly(txtNodes).length === 0, overlayOnly(txtNodes))
    ctx.check('txt idle: no editor testids rendered', (await fileEditorTestIds(ctx)).length === 0, await fileEditorTestIds(ctx))
    void ctx.evidence('UEE-33-txt', { nodes: txtNodes })

    // ── pptx: the viewer DOM must be EXACTLY the pre-editor shape — no
    //    editor node of any kind. ──
    const pptxPath = join(ctx.workspace, 'fixtures', FIXTURE_PPTX)
    await openFileTab(ctx, pptxPath)
    await waitForFileTab(ctx, FIXTURE_PPTX)
    await settle(ctx, 2500)
    const pptxNodes = await fileEditorNodes(ctx)
    ctx.check('pptx idle: zero data-file-editor-* nodes (viewer DOM unchanged)', pptxNodes.length === 0, pptxNodes)
    ctx.check('pptx idle: zero editor testids', (await fileEditorTestIds(ctx)).length === 0, await fileEditorTestIds(ctx))
    ctx.check('pptx idle: viewer really rendered', await domCount(ctx, '[data-slide-index]') > 0, await domCount(ctx, '[data-slide-index]'))
    void ctx.evidence('UEE-33-pptx', { nodes: pptxNodes })

    // ── pdf: same zero-node assertion. ──
    const pdfPath = join(ctx.workspace, 'fixtures', FIXTURE_PDF_60P)
    await openFileTab(ctx, pdfPath)
    await waitForFileTab(ctx, FIXTURE_PDF_60P)
    await settle(ctx, 2500)
    const pdfNodes = await fileEditorNodes(ctx)
    ctx.check('pdf idle: zero data-file-editor-* nodes', pdfNodes.length === 0, pdfNodes)
    ctx.check('pdf idle: zero editor testids', (await fileEditorTestIds(ctx)).length === 0, await fileEditorTestIds(ctx))
    void ctx.evidence('UEE-33-pdf', { nodes: pdfNodes })
    await ctx.capture('UEE-33-idle-pdf')
  },
}
