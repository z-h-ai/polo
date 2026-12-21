export {
  FILE_SELECTION_TEXT_MAX,
  FileEditorViewerContextProvider,
  truncateFileSelectionText,
  useOptionalFileEditorViewerContext,
} from './file-editor-context'
export type {
  FileSelection,
  FileSelectionAnchorHint,
  FileSelectionFormat,
  FileEditorChangeHighlight,
  FileEditorViewerController,
} from './file-editor-context'
export {
  FILE_EDITOR_CHANGE_HIGHLIGHT_NAME,
  applyChangeHighlights,
  clearChangeHighlights,
  ensureFileEditorHighlightStyles,
  findTextRange,
  revealTextRange,
} from './highlight-range'
