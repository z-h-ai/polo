// Base overlay components
export { FullscreenOverlayBase, type FullscreenOverlayBaseProps } from './FullscreenOverlayBase'
export { FullscreenOverlayBaseHeader, type FullscreenOverlayBaseHeaderProps, type OverlayTypeBadge } from './FullscreenOverlayBaseHeader'
export { PreviewOverlay, type PreviewOverlayProps, type BadgeVariant } from './PreviewOverlay'
export { ContentFrame, type ContentFrameProps } from './ContentFrame'

// POO-585 (plan §2.1): the context-scoped viewer-chrome registry + portal
// pair — viewers' header controls teleport into a tabbed host's second row.
export {
  ViewerChromeProvider,
  ViewerChromeOutlet,
  ViewerChromePortal,
  useViewerChrome,
  useViewerChromeLayout,
  useViewerChromeCapabilities,
  useViewerChromeMenuActions,
  useViewerChromeZoom,
  createViewerChromeRegistry,
  type ViewerChromeRegistry,
  type ViewerChromeLayout,
  type ViewerChromeCapabilities,
  type ViewerChromeMenuAction,
  type ViewerChromeZoomRequest,
} from './viewer-chrome'

// Helper components
export { CopyButton, type CopyButtonProps } from './CopyButton'
export { ItemNavigator, type ItemNavigatorProps } from './ItemNavigator'
export { OverlayErrorBanner, type OverlayErrorBannerProps } from './OverlayErrorBanner'
// POO-449 U4: the merged viewer zoom control (PDF/PPT/U9 overlays)
export { ZoomControl, type ZoomControlProps, type ZoomControlFit } from './ZoomControl'

// Specialized overlays
export { CodePreviewOverlay, type CodePreviewOverlayProps } from './CodePreviewOverlay'
export { MultiDiffPreviewOverlay, type MultiDiffPreviewOverlayProps, type FileChange, type DiffViewerSettings } from './MultiDiffPreviewOverlay'
export { TerminalPreviewOverlay, type TerminalPreviewOverlayProps } from './TerminalPreviewOverlay'
export { GenericOverlay, detectLanguage, detectLanguageFromPath, type GenericOverlayProps } from './GenericOverlay'
export { JSONPreviewOverlay, type JSONPreviewOverlayProps } from './JSONPreviewOverlay'
export { DataTableOverlay, type DataTableOverlayProps } from './DataTableOverlay'
export { DocumentFormattedMarkdownOverlay, type DocumentFormattedMarkdownOverlayProps } from './DocumentFormattedMarkdownOverlay'
export { ImagePreviewOverlay, type ImagePreviewOverlayProps } from './ImagePreviewOverlay'
// POO-414 R5: the same-name lazy boundary — react-pdf/pdfjs-dist load when a
// preview actually opens, not in the first-screen closure. Same props type.
export { LazyPDFPreviewOverlay as PDFPreviewOverlay } from './LazyPDFPreviewOverlay'
export type { PDFPreviewOverlayProps } from './PDFPreviewOverlay'
export { MermaidPreviewOverlay, type MermaidPreviewOverlayProps } from './MermaidPreviewOverlay'
export { HTMLPreviewOverlay, type HTMLPreviewOverlayProps } from './HTMLPreviewOverlay'
export { ActivityCardsOverlay, type ActivityCardsOverlayProps } from './ActivityCardsOverlay'
