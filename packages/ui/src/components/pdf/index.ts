/**
 * PDF viewer components (POO-449 U5). The paged viewer is the RIGHT-SIDEBAR
 * surface only — the chat-side overlay keeps its own rendering (which this
 * package must not touch beyond the shared worker setup).
 *
 * The barrel exports the LAZY boundary (POO-414 R5 discipline): importing
 * `PdfPagedViewer` from `@polo-ai/ui` must not pull react-pdf / pdfjs-dist
 * into the static closure — the real viewer loads when a PDF tab mounts.
 */

export { LazyPdfPagedViewer as PdfPagedViewer } from './LazyPdfPagedViewer'
export type { PdfPagedViewerProps } from './PdfPagedViewer'
// NOTE: pdfjs-setup (the ?url worker wiring) is deliberately NOT exported
// here — a static re-export would pull the pdf.js worker asset into every
// barrel importer's static closure (POO-414 R5). The two PDF surfaces
// import it directly by path.
