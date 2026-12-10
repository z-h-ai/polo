/**
 * useLinkInterceptor - Centralized hook for intercepting file/URL open requests.
 *
 * Replaces the old handleOpenFile/handleOpenUrl in App.tsx that always opened externally.
 * Now classifies file types and decides whether to show an in-app preview overlay
 * or fall back to opening in the default external application.
 *
 * Architecture:
 *   Markdown click → PlatformContext → App.tsx → useLinkInterceptor
 *     ├── canPreview? → set previewState (renders overlay in App.tsx)
 *     └── can't preview? → electronAPI.openFile (opens externally)
 *
 * Uses refs for options to keep returned callbacks referentially stable,
 * preventing unnecessary re-renders of consumers (AppShellContext, PlatformProvider).
 */

import { useState, useCallback, useRef, useEffect } from 'react'
import { classifyFile, type FilePreviewType } from '@polo-ai/ui'
import { getLanguageFromPath } from '@/lib/file-utils'
import { i18n } from '@polo-ai/shared/i18n'

// ── Preview state types ────────────────────────────────────────────────────────
// Each variant carries the data needed to render its specific overlay.
// For text-based files (code, markdown, json, text), content starts as null
// while the file is being read, then gets populated.

interface HTMLPreview {
  scopeKey?: string | null
  type: 'html'
  filePath: string
  content: string | null
  error?: string
}

interface ImagePreview {
  /** Immutable ProductSpace context key this preview was opened under. */
  scopeKey?: string | null
  type: 'image'
  filePath: string
}

interface PDFPreview {
  /** Immutable ProductSpace context key this preview was opened under. */
  scopeKey?: string | null
  type: 'pdf'
  filePath: string
}

interface CodePreview {
  /** Immutable ProductSpace context key this preview was opened under. */
  scopeKey?: string | null
  type: 'code'
  filePath: string
  content: string | null
  language: string
  error?: string
}

interface MarkdownPreview {
  /** Immutable ProductSpace context key this preview was opened under. */
  scopeKey?: string | null
  type: 'markdown'
  filePath: string
  content: string | null
  error?: string
}

interface JSONPreview {
  /** Immutable ProductSpace context key this preview was opened under. */
  scopeKey?: string | null
  type: 'json'
  filePath: string
  content: string | null
  error?: string
}

interface TextPreview {
  /** Immutable ProductSpace context key this preview was opened under. */
  scopeKey?: string | null
  type: 'text'
  filePath: string
  content: string | null
  error?: string
}

export type FilePreviewState = (
  | HTMLPreview
  | ImagePreview
  | PDFPreview
  | CodePreview
  | MarkdownPreview
  | JSONPreview
  | TextPreview
) & { ownerSessionId?: string | null }

// ── Hook options ───────────────────────────────────────────────────────────────
// Callbacks injected by App.tsx so the hook doesn't depend on window.electronAPI directly.

interface LinkInterceptorOptions {
  /** Open file in default external application (e.g., VS Code) */
  openFileExternal: (path: string) => Promise<void>
  /** Open URL in default browser */
  openUrl: (url: string) => Promise<void>
  /** Reveal file in system file manager */
  showInFolder: (path: string) => Promise<void>
  /** Read file as UTF-8 text (for code, markdown, json, text previews) */
  readFile: (path: string) => Promise<string>
  /** Read file as data URL (for image previews) */
  readFileDataUrl: (path: string) => Promise<string>
  /** Read file as binary (Uint8Array) for PDF previews via react-pdf */
  readFileBinary: (path: string) => Promise<Uint8Array>
  /**
   * Immutable ProductSpace context key of the scope that owns this
   * interceptor. Every opened preview is SEALED with this key so App can
   * reject a retained previous-scope preview synchronously during render
   * (Review R33/R34 scope-isolation boundary).
   */
  sessionId?: () => string | null
  scopeKey?: () => string | null
}

// ── Hook return type ───────────────────────────────────────────────────────────

interface LinkInterceptorResult {
  /** Replacement for App.tsx handleOpenFile — classifies and routes */
  handleOpenFile: (path: string) => void
  /** Replacement for App.tsx handleOpenUrl — always opens externally */
  handleOpenUrl: (url: string) => void
  /** Open file directly in external app, bypassing classification/preview */
  openFileExternal: (path: string) => void
  /** Current preview state, drives which overlay renders in App.tsx */
  previewState: FilePreviewState | null
  previewVisible: boolean
  hidePreview: () => void
  showPreview: () => void
  /** Close the preview overlay */
  closePreview: () => void
  /** Open the currently previewed file in external app */
  openCurrentExternal: () => void
  /** Reveal the currently previewed file in system file manager */
  revealCurrentInFinder: () => void
  /** Read file as data URL — passed to image overlays as their loader */
  readFileDataUrl: (path: string) => Promise<string>
  /** Read file as binary — passed to PDF overlays for react-pdf */
  readFileBinary: (path: string) => Promise<Uint8Array>
}

// ── Hook implementation ────────────────────────────────────────────────────────

export function useLinkInterceptor(options: LinkInterceptorOptions): LinkInterceptorResult {
  const [previewVisible, setPreviewVisible] = useState(false)
  const requestRef = useRef(0)
  const [previewState, setPreviewState] = useState<FilePreviewState | null>(null)

  // Use refs for options so callbacks remain referentially stable.
  // Without this, every render creates a new options object → new callbacks → cascading
  // re-renders of AppShellContext and PlatformProvider consumers.
  const optionsRef = useRef(options)
  optionsRef.current = options
  const selectedSessionId = options.sessionId?.() ?? null
  const previousSessionId = useRef(selectedSessionId)
  const sessionStale = !!options.sessionId && previewState !== null && previewState.ownerSessionId !== selectedSessionId
  const sealedPreviewState = sessionStale ? null : previewState
  useEffect(() => {
    if (previousSessionId.current === selectedSessionId) return
    previousSessionId.current = selectedSessionId
    requestRef.current += 1
    setPreviewState(null)
    setPreviewVisible(false)
  }, [selectedSessionId])

  // Also track previewState in a ref for the openCurrentExternal/revealCurrentInFinder
  // callbacks, so they don't need previewState in their dependency array.
  const previewStateRef = useRef(sealedPreviewState)
  previewStateRef.current = sealedPreviewState

  /**
   * Main entry point for file link clicks.
   * Classifies the file by extension, then either opens a preview overlay
   * or falls back to opening externally.
   *
   * For text-based files (code, markdown, json, text), reads the content BEFORE
   * showing the overlay — local filesystem reads are near-instant, so no loading
   * state is needed. This avoids null-content issues in overlay components
   * (e.g., @uiw/react-json-view crashes on null value).
   */
  const handleOpenFile = useCallback(async (path: string) => {
    const classification = /\.html?$/i.test(path) ? { type: 'html' as const, canPreview: true } : classifyFile(path)

    if (!classification.canPreview || !classification.type) {
      // No preview available — open in default external app
      optionsRef.current.openFileExternal(path)
      return
    }

    const request = ++requestRef.current
    setPreviewVisible(true)
    const type = classification.type
    // Seal the preview to the immutable scope that opened it (Review R33/R34).
    const scopeKey = optionsRef.current.scopeKey?.() ?? null
    const ownerSessionId = optionsRef.current.sessionId?.() ?? null

    // For image/pdf: set state immediately — the overlay handles its own async loading
    if (type === 'image' || type === 'pdf') {
      setPreviewState({ type, filePath: path, scopeKey, ownerSessionId })
      return
    }

    const state = type === 'html' ? { type: 'html' as const, filePath: path, content: null } : buildInitialTextState(type, path)
    setPreviewState({ ...state, scopeKey, ownerSessionId } as FilePreviewState)
    const current = () => request === requestRef.current && scopeKey === (optionsRef.current.scopeKey?.() ?? null) && ownerSessionId === (optionsRef.current.sessionId?.() ?? null)
    try {
      const content = await optionsRef.current.readFile(path)
      if (current()) setPreviewState({ ...state, content, scopeKey, ownerSessionId } as FilePreviewState)
    } catch (err) {
      // POO-304 (D1): the preview error face is localized — err.message
      // (English Node prose) goes to the console, not the interface.
      console.error('Failed to read preview file:', err)
      const errorMsg = i18n.t('chat.unknownError')
      if (current()) setPreviewState({ ...state, content: '', error: errorMsg, scopeKey, ownerSessionId } as FilePreviewState)
    }
  }, []) // Stable: uses optionsRef

  /** Open file directly in external app, bypassing classification/preview.
   * Used by overlay header badges — when already viewing a file, "Open" should launch the editor. */
  const openFileExternal = useCallback((path: string) => {
    optionsRef.current.openFileExternal(path)
  }, []) // Stable: uses optionsRef

  /** URLs always open externally — no in-app browser for security */
  const handleOpenUrl = useCallback((url: string) => {
    optionsRef.current.openUrl(url)
  }, []) // Stable: uses optionsRef

  const closePreview = useCallback(() => {
    requestRef.current += 1
    setPreviewState(null)
    setPreviewVisible(false)
  }, [])

  /** Open the currently previewed file in external app (from overlay header) */
  const openCurrentExternal = useCallback(() => {
    const state = previewStateRef.current
    if (state) {
      optionsRef.current.openFileExternal(state.filePath)
    }
  }, []) // Stable: uses refs

  /** Reveal the currently previewed file in system file manager (from overlay header) */
  const revealCurrentInFinder = useCallback(() => {
    const state = previewStateRef.current
    if (state) {
      optionsRef.current.showInFolder(state.filePath)
    }
  }, []) // Stable: uses refs

  /** Stable reference to readFileDataUrl for overlay components */
  const readFileDataUrl = useCallback((path: string) => {
    return optionsRef.current.readFileDataUrl(path)
  }, []) // Stable: uses optionsRef

  /** Stable reference to readFileBinary for PDF overlay */
  const readFileBinary = useCallback((path: string) => {
    return optionsRef.current.readFileBinary(path)
  }, []) // Stable: uses optionsRef

  return {
    handleOpenFile,
    handleOpenUrl,
    openFileExternal,
    previewState: sealedPreviewState,
    previewVisible: !!sealedPreviewState && previewVisible,
    hidePreview: useCallback(() => setPreviewVisible(false), []),
    showPreview: useCallback(() => setPreviewVisible(true), []),
    closePreview,
    openCurrentExternal,
    revealCurrentInFinder,
    readFileDataUrl,
    readFileBinary,
  }
}

// ── Helpers ────────────────────────────────────────────────────────────────────

/**
 * Build the initial preview state for text-based file types.
 * Content is null initially (loading), and gets populated after async read.
 * Exported for the file tab's built-in viewer (U8b) — the same shapes so
 * FilePreviewPane renders identically on both surfaces.
 */
export function buildInitialTextState(type: FilePreviewType, path: string): FilePreviewState {
  switch (type) {
    case 'code':
      return { type: 'code', filePath: path, content: null, language: getLanguageFromPath(path) }
    case 'markdown':
      return { type: 'markdown', filePath: path, content: null }
    case 'json':
      return { type: 'json', filePath: path, content: null }
    case 'text':
      return { type: 'text', filePath: path, content: null }
    default:
      // Should never happen — image/pdf are handled before this function is called
      return { type: 'text', filePath: path, content: null }
  }
}
