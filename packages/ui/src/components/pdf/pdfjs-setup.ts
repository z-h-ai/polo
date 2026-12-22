/**
 * pdfjs-setup (POO-449 U5) — the ONE place that configures the pdf.js
 * worker. Extracted from PDFPreviewOverlay (whose rendering logic stays
 * untouched; it only swaps its two inline lines for this import) so
 * PdfPagedViewer shares the exact same cross-platform worker wiring.
 */

import { pdfjs } from 'react-pdf'
// Configure pdf.js worker using Vite's ?url import for cross-platform dev/prod compatibility
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url'

let configured = false

/** Idempotent: assigns the worker asset URL exactly once per JS context. */
export function ensurePdfjsWorker(): void {
  if (configured) return
  pdfjs.GlobalWorkerOptions.workerSrc = pdfjsWorker
  configured = true
}
