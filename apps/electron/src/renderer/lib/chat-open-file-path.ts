/**
 * POO-304 修复批 P1-3 — how ChatPage resolves a clicked file path before it
 * reaches the open chain (browserArea.openFile / the sandbox viewer).
 *
 * Absolute path forms pass through UNCHANGED — unix (`/…`), home-relative
 * (`~/…`), Windows drive letters (`C:\…`, `C:/…`) and UNC (`\\server\share`).
 * Before the fix only `/` and `~/` were recognized, so a drive-letter path
 * was glued onto the working directory (`<workdir>/C:\Users\me\setup.cmd`),
 * missing the file and degrading FP-01–FP-03 on Windows.
 *
 * Everything else is a RELATIVE target and resolves against the session
 * working directory (workspace root as fallback) — the D2 base for
 * assistant output.
 */

export interface ResolveChatOpenFilePathOptions {
  /** The session's working directory (preferred base for relative paths). */
  workingDirectory?: string | null
  /** The active workspace root (fallback when no working directory is set). */
  workspaceRoot?: string | null
}

const WINDOWS_DRIVE_RE = /^[A-Za-z]:[\\/]/
const WINDOWS_UNC_RE = /^\\\\/

export function resolveChatOpenFilePath(path: string, options: ResolveChatOpenFilePathOptions = {}): string {
  // Absolute forms are already addresses — never prefixed.
  if (path.startsWith('/') || path.startsWith('~/') || WINDOWS_DRIVE_RE.test(path) || WINDOWS_UNC_RE.test(path)) {
    return path
  }

  const baseDir = options.workingDirectory || options.workspaceRoot
  if (!baseDir) return path

  const cleanedBase = baseDir.replace(/\/+$/, '')
  const cleanedPath = path.replace(/^\.\//, '')
  return `${cleanedBase}/${cleanedPath}`
}

// ---------------------------------------------------------------------------
// POO-366 — the full click handler (extracted from ChatPage.handleOpenFile so
// the rawPath contract is unit-owned, same split as the resolution matrix
// above).
// ---------------------------------------------------------------------------

/** What a file-link CLICK carries besides the path (classifier steps ③④). */
export interface ChatOpenFileClickOptions {
  relativeToSession?: boolean
  /** The UNDECODED href spelling — Main's missing-name retry fuel. */
  rawPath?: string
}

/** Minimal shape of one `electronAPI.searchFiles` row (closest-match scan). */
export interface ChatOpenFileSearchMatch {
  type: string
  name: string
  path: string
  relativePath: string
}

export interface CreateChatOpenFileHandlerOptions {
  /** The session's working directory (preferred base for relative targets). */
  workingDirectory?: string | null
  /** The active workspace root (fallback when no working directory is set). */
  workspaceRoot?: string | null
  /** The downstream opener (App's handleOpenFileRouted → browserArea.openFile). */
  onOpenFile: (path: string, opts?: { rawPath?: string }) => void
  /** The bridge search behind the same-basename closest-match fallback. */
  searchFiles: (basePath: string, query: string) => Promise<ChatOpenFileSearchMatch[]>
  /** Closest-match notification (toast); omitted → silent. */
  onOpenClosestMatch?: (relativePath: string) => void
}

/**
 * Build the `(path, click?) => Promise<void>` handler ChatPage hands to the
 * markdown surface. Both spellings resolve against the SAME base — a RELATIVE
 * `click.rawPath` forwarded raw would make Main join it against the session
 * directory while this page has already rebased the target onto the working
 * directory (POO-366 review P2). Main never decodes again, so the decoded
 * `path` is tried first and the rebased rawPath is the missing-name fallback.
 */
export function createChatOpenFileHandler(
  options: CreateChatOpenFileHandlerOptions,
): (path: string, click?: ChatOpenFileClickOptions) => Promise<void> {
  return async (path, click) => {
    const resolveOpts: ResolveChatOpenFilePathOptions = {
      workingDirectory: options.workingDirectory,
      workspaceRoot: options.workspaceRoot,
    }
    const resolved = resolveChatOpenFilePath(path, resolveOpts)
    const rawPath = click?.rawPath ? resolveChatOpenFilePath(click.rawPath, resolveOpts) : ''

    // Smart fallback for missing files in AI output: if the exact path
    // doesn't exist, search nearby for the same basename (e.g.
    // markdown/linkify.test.ts -> markdown/__tests__/linkify.test.ts).
    if (resolved.startsWith('/')) {
      const lastSlash = resolved.lastIndexOf('/')
      if (lastSlash > 0 && lastSlash < resolved.length - 1) {
        const parentDir = resolved.slice(0, lastSlash)
        const fileName = resolved.slice(lastSlash + 1)
        try {
          const matches = await options.searchFiles(parentDir, fileName)
          const files = matches.filter((m) => m.type === 'file' && m.name === fileName)
          const exact = files.find((m) => m.path === resolved)
          if (exact) {
            options.onOpenFile(exact.path, rawPath ? { rawPath } : undefined)
            return
          }

          if (files.length === 1) {
            // A closest match is a DIFFERENT spelling of the target — the raw
            // href no longer describes it, so rawPath is dropped.
            options.onOpenFile(files[0]!.path)
            options.onOpenClosestMatch?.(files[0]!.relativePath)
            return
          }
        } catch {
          // Search fallback is best-effort; proceed with the resolved path.
        }
      }
    }

    options.onOpenFile(resolved, rawPath ? { rawPath } : undefined)
  }
}
