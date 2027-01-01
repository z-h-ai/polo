/**
 * @polo-ai/ui - Shared React UI components for Polo AI
 *
 * This package provides platform-agnostic UI components that work in both:
 * - Electron desktop app (full interactive mode)
 * - Web session viewer (read-only mode)
 *
 * Key components:
 * - SessionViewer: Read-only session transcript viewer (used by web viewer)
 * - TurnCard: Email-like display for assistant turns
 * - Markdown: Customizable markdown renderer with syntax highlighting
 *
 * Platform abstraction:
 * - PlatformProvider/usePlatform: Inject platform-specific actions
 */

// Context
export {
  PlatformProvider,
  usePlatform,
  type PlatformActions,
  type PlatformProviderProps,
  ShikiThemeProvider,
  useShikiTheme,
  type ShikiThemeProviderProps,
  SaveToProjectProvider,
  useSaveToProject,
  type SaveToProjectEntryActions,
  type SaveToProjectEntryStatus,
  BodyLayerScopeProvider,
  useRegisterBodyLayer,
  type BodyLayerScopeProviderProps,
  ViewerStateKeyProvider,
  useViewerViewState,
  useUpdateViewerViewState,
  type ViewerStateKeyProviderProps,
} from './context'

// Chat components
export {
  SessionViewer,
  TurnCard,
  TurnCardActionsMenu,
  ResponseCard,
  UserMessageBubble,
  SystemMessage,
  DistillSuggestionCard,
  parseDistillSuggestions,
  isDistillSuggestToolName,
  FileTypeIcon,
  getFileTypeLabel,
  FolderAttachmentIcon,
  folderCountLabel,
  asRecord,
  getAnnotationNoteText,
  getAnnotationFollowUpState,
  isAnnotationFollowUpSent,
  extractAnnotationSelectedText,
  normalizeFollowUpText,
  // Inline execution for EditPopover
  InlineExecution,
  mapToolEventToActivity,
  SIZE_CONFIG,
  ActivityStatusIcon,
  type DistillSuggestion,
  type DistillEntryResult,
  type DistillRelatedItem,
  type DistillRelatedSummary,
  type SessionViewerProps,
  type SessionViewerMode,
  type TurnCardProps,
  type TurnCardActionsMenuProps,
  type ResponseCardProps,
  type UserMessageBubbleProps,
  type SystemMessageProps,
  type SystemMessageType,
  type FileTypeIconProps,
  type ActivityItem,
  type ActivityStatus,
  type ResponseContent,
  type TodoItem,
  type InlineExecutionProps,
  type InlineExecutionStatus,
  type InlineActivityItem,
  type MemoryNoticeLineProps,
  type MemoryReferenceItem,
  type MemoryReferencesLineProps,
} from './components/chat'

// Markdown
export {
  Markdown,
  MemoizedMarkdown,
  CodeBlock,
  InlineCode,
  CollapsibleMarkdownProvider,
  useCollapsibleMarkdown,
  MarkdownDatatableBlock,
  MarkdownSpreadsheetBlock,
  MarkdownImageBlock,
  ImageCardStack,
  type MarkdownProps,
  type RenderMode,
  // POO-414 R5: NOTHING from the Tiptap editor module is re-exported here —
  // the subpath '@polo-ai/ui/tiptap' owns the editor AND its types, so the
  // barrel keeps no reference to the module at all. (An explicit
  // `export type … from` WOULD be erased at compile time and cost no bundle
  // bytes — excluding it keeps tiptap types out of the barrel's API surface,
  // not out of the bundle.)
  type MarkdownDatatableBlockProps,
  type MarkdownSpreadsheetBlockProps,
  type MarkdownImageBlockProps,
  type ImageCardStackProps,
  type ImageCardStackItem,
  type OnProjectFileClick,
  type OnFactEntryClick,
} from './components/markdown'

// UI primitives
export {
  Spinner,
  SimpleDropdown,
  SimpleDropdownItem,
  PreviewHeader,
  PreviewHeaderBadge,
  PREVIEW_BADGE_VARIANTS,
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuSub,
  DropdownMenuShortcut,
  StyledDropdownMenuContent,
  StyledDropdownMenuItem,
  StyledDropdownMenuSeparator,
  StyledDropdownMenuSubTrigger,
  StyledDropdownMenuSubContent,
  BrowserShader,
  BrowserControls,
  BrowserEmptyStateCard,
  FilterableSelectPopover,
  Island,
  IslandContentView,
  IslandFollowUpContentView,
  useIslandNavigation,
  type SpinnerProps,
  type SimpleDropdownProps,
  type SimpleDropdownItemProps,
  type PreviewHeaderProps,
  type PreviewHeaderBadgeProps,
  type PreviewBadgeVariant,
  type BrowserShaderProps,
  type BrowserControlsProps,
  type BrowserEmptyStateCardProps,
  type BrowserEmptyPromptSample,
  type FilterableSelectPopoverProps,
  type FilterableSelectRenderState,
  type IslandProps,
  type IslandContentViewProps,
  type IslandTransitionConfig,
  type IslandActiveViewSize,
  type IslandMorphTarget,
  type IslandFollowUpContentViewProps,
  type IslandFollowUpMode,
  type IslandNavigation,
  type IslandDialogBehavior,
  type AnchorX,
  type AnchorY,
} from './components/ui'

// Tooltip
export {
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
} from './components/tooltip'

// Code viewer components
export {
  ShikiCodeViewer,
  ShikiDiffViewer,
  getDiffStats,
  UnifiedDiffViewer,
  getUnifiedDiffStats,
  DiffViewerControls,
  DiffSplitIcon,
  DiffUnifiedIcon,
  DiffBackgroundIcon,
  LANGUAGE_MAP,
  getLanguageFromPath,
  formatFilePath,
  truncateFilePath,
  type ShikiCodeViewerProps,
  type ShikiDiffViewerProps,
  type UnifiedDiffViewerProps,
  type DiffViewerControlsProps,
} from './components/code-viewer'

// Lazy content boundaries (POO-414 R5)
export { LazyBoundary, loadChunkWithFreshUrl, pickChunkExport } from './components/lazy/LazyBoundary'

// Terminal components
export {
  TerminalOutput,
  parseAnsi,
  stripAnsi,
  isGrepContentOutput,
  parseGrepOutput,
  ANSI_COLORS,
  type TerminalOutputProps,
  type ToolType,
  type AnsiSpan,
  type GrepLine,
} from './components/terminal'

// Overlay components
export {
  // Base overlay components
  FullscreenOverlayBase,
  FullscreenOverlayBaseHeader,
  PreviewOverlay,
  ContentFrame,
  CopyButton,
  ZoomControl,
  // POO-585 (plan §2.1): viewer-chrome registry + portal pair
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
  type FullscreenOverlayBaseProps,
  type FullscreenOverlayBaseHeaderProps,
  type OverlayTypeBadge,
  type PreviewOverlayProps,
  type ContentFrameProps,
  type BadgeVariant,
  type CopyButtonProps,
  type ZoomControlProps,
  type ZoomControlFit,
  // Specialized overlays
  CodePreviewOverlay,
  MultiDiffPreviewOverlay,
  TerminalPreviewOverlay,
  GenericOverlay,
  JSONPreviewOverlay,
  DataTableOverlay,
  DocumentFormattedMarkdownOverlay,
  ImagePreviewOverlay,
  PDFPreviewOverlay,
  detectLanguage,
  detectLanguageFromPath,
  type CodePreviewOverlayProps,
  type MultiDiffPreviewOverlayProps,
  type FileChange,
  type DiffViewerSettings,
  type TerminalPreviewOverlayProps,
  type GenericOverlayProps,
  type JSONPreviewOverlayProps,
  type DataTableOverlayProps,
  type DocumentFormattedMarkdownOverlayProps,
  type ImagePreviewOverlayProps,
  type PDFPreviewOverlayProps,
  ActivityCardsOverlay,
  type ActivityCardsOverlayProps,
} from './components/overlay'

// Office preview (POO-304 D8 — the lazy renderers load from the host through
// OfficePreview; the text version is the fallback-chain endpoint)
export {
  OfficePreview,
  type OfficePreviewProps,
  type OfficePreviewKind,
  type OfficeContentProps,
} from './components/office/OfficePreview'
export {
  OfficeTextVersion,
  type OfficeTextVersionProps,
} from './components/office/OfficeTextVersion'
// POO-449 U6a: the pptx view API surface (the type + the search-hit shape the
// chrome and hosts see; the implementation stays internal to OfficePptxContent).
export type { PptxViewApi, PptxSearchHit } from './components/office/pptx-view-api'

// POO-450 U8 (mechanism 2): the shared selection context the viewer adapters
// read — the provider side is the renderer's FileEditorHost (subpath export
// `@polo-ai/ui/file-editor` keeps the barrel lean for non-editor hosts).
// POO-450 U9: the change-highlight type + the text-highlight helpers ride the
// same block (the docx viewer and the markdown pane share them).
export {
  FILE_SELECTION_TEXT_MAX,
  FILE_EDITOR_CHANGE_HIGHLIGHT_NAME,
  FileEditorViewerContextProvider,
  applyChangeHighlights,
  clearChangeHighlights,
  ensureFileEditorHighlightStyles,
  findTextRange,
  revealTextRange,
  truncateFileSelectionText,
  useOptionalFileEditorViewerContext,
  type FileEditorChangeHighlight,
  type FileEditorViewerController,
  type FileSelection,
  type FileSelectionAnchorHint,
  type FileSelectionFormat,
} from './components/file-editor'

// PDF paged viewer (POO-449 U5 — the right-sidebar surface; chat side keeps
// PDFPreviewOverlay untouched)
export {
  PdfPagedViewer,
  type PdfPagedViewerProps,
} from './components/pdf'

// File classification (for link interceptor)
export {
  classifyFile,
  isPreviewableFileName,
  legacyOfficeKind,
  type FilePreviewType,
  type FileClassification,
} from './lib/file-classification'

// Utilities
export { cn } from './lib/utils'
export {
  openExternalUrl,
  type OpenExternalUrlResult,
} from './lib/open-external-url'
// POO-449 U4: the unified clipboard write with toast-on-failure.
export { copyTextWithFeedback } from './lib/clipboard'
// POO-449 U4: the viewer-state store's test hooks (the store itself is
// reached through the context hooks above).
export {
  resetViewerStateForTests,
} from './lib/viewer-state'
export {
  setDismissibleLayerBridge,
  getDismissibleLayerBridge,
  type DismissibleLayerBridge,
  type DismissibleLayerRegistration,
  type DismissibleLayerSnapshot,
  type DismissibleLayerType,
} from './lib/dismissible-layer-bridge'

// POO-449 U1: the body-layer registry + its React scope binding — the
// "leaving the polo surface closes its body-level overlays" mechanism.
export {
  registerBodyLayer,
  dismissBodyLayers,
  listBodyLayers,
  resetBodyLayersForTests,
  POLO_SURFACE_SCOPE,
  type BodyLayerScope,
  type BodyLayerEntry,
} from './lib/body-layer-registry'

// Layout constants and hooks
export {
  CHAT_LAYOUT,
  CHAT_CLASSES,
  OVERLAY_LAYOUT,
  useOverlayMode,
  type OverlayMode,
} from './lib/layout'

// Tool result parsers
export {
  parseReadResult,
  parseBashResult,
  parseGrepResult,
  parseGlobResult,
  extractOverlayData,
  extractOverlayCards,
  type ReadResult,
  type BashResult,
  type GrepResult,
  type GlobResult,
  type CodeOverlayData,
  type TerminalOverlayData,
  type GenericOverlayData,
  type JSONOverlayData,
  type DocumentOverlayData,
  type OverlayData,
  type OverlayCard,
} from './lib/tool-parsers'

// Turn utilities (pure functions)
export * from './components/chat/turn-utils'
export { MemoryNoticeLine, MemoryReferencesLine } from './components/chat'

// Icons
export {
  Icon_Folder,
  Icon_Home,
  Icon_Inbox,
  type IconProps,
} from './components/icons'
