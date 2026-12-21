/**
 * UEV-05/06 — the paged PDF viewer (PdfPagedViewer): 60-page paging, page
 * input, five zoom modes, the outline panel on guide-toc.pdf and its
 * absence for guide-60p.pdf.
 *
 * U0 PLACEHOLDER: the production PdfPagedViewer belongs to U4+U5. The
 * fixtures (fixtures/guide-60p.pdf, fixtures/guide-toc.pdf) and the harness
 * capabilities (real keys, bodyLayers, lang probes) are already in place —
 * later units fill run() without touching the skeleton.
 */
import type { Scenario } from './types'

export const PDF_60P: Scenario = {
  id: 'UEV-05',
  title: '60 页 PDF：上一页/下一页、输入页码 40、五种缩放（U5 后填充）',
  unit: 'U5',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-05 not implemented yet — fill this scenario when U5 (PdfPagedViewer) lands. TODO: drive with real ←/→/PageUp/PageDown, type 40 into pdf-page-input, assert canvas size per zoom mode.')
  },
}

export const PDF_TOC: Scenario = {
  id: 'UEV-06',
  title: 'PDF 目录：guide-toc.pdf 列出书签并跳页；guide-60p.pdf 无目录开关（U5 后填充）',
  unit: 'U5',
  status: 'defined',
  async run(ctx) {
    void ctx
    throw new Error('UEV-06 not implemented yet — fill this scenario when U5 lands. TODO: pdf-toc-toggle on 指南-带目录.pdf, click pdf-toc-item-<i>, assert page change; absence of the toggle on 指南-60页.pdf.')
  },
}
