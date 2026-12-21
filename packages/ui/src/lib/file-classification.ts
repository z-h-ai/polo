/**
 * File type classification for the link interceptor.
 *
 * Classifies file paths by extension to determine whether the app can show
 * an in-app preview overlay, and if so, which type of preview to use.
 * Used by useLinkInterceptor to decide between in-app preview vs. opening externally.
 */

/** Preview types that map to specific overlay components */
export type FilePreviewType = 'image' | 'code' | 'markdown' | 'json' | 'text' | 'pdf'

export interface FileClassification {
  /** The preview type, or null if no in-app preview is available */
  type: FilePreviewType | null
  /** Whether the file can be previewed in-app */
  canPreview: boolean
}

/**
 * Image formats — rendered in ImagePreviewOverlay via data URL.
 * POO-304 (D9): HEIC/HEIF/TIFF joined the set — Chromium has no codec for
 * them, but `file:readDataUrl` now TRANSCODES them (device image processor →
 * JPEG; a device that cannot decode answers the coded unsupported error and
 * the tab shows the localized 「无法显示」 face), so they preview in-app
 * wherever the device can decode them.
 */
const IMAGE_EXTENSIONS = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico', 'avif',
  'heic', 'heif', 'tiff', 'tif',
])

/**
 * Code file extensions — rendered in CodePreviewOverlay with syntax highlighting.
 * Mirrors LANGUAGE_MAP from file-utils.ts but as a flat set for classification only.
 */
const CODE_EXTENSIONS = new Set([
  'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs',
  'py', 'rb', 'rs', 'go', 'java', 'kt', 'swift',
  'c', 'cpp', 'h', 'hpp', 'cs',
  'css', 'scss', 'less',
  'html', 'htm', 'xml', 'svg',  // SVG is also code-viewable, but image takes priority
  'yaml', 'yml', 'toml',
  'sh', 'bash', 'zsh', 'fish',
  'sql', 'graphql',
  'dockerfile',
  'makefile',
  'r', 'lua', 'perl', 'php',
  'vue', 'svelte', 'astro', 'prisma',
])

/** Markdown files — rendered with the Markdown component */
const MARKDOWN_EXTENSIONS = new Set(['md', 'mdx'])

/** JSON files — rendered in JSONPreviewOverlay or code viewer */
const JSON_EXTENSIONS = new Set(['json', 'jsonc', 'json5'])

/** Plain text files — rendered as plaintext in code viewer */
const TEXT_EXTENSIONS = new Set([
  'txt', 'log', 'csv', 'tsv',
  'cfg', 'ini', 'conf',
  'env', 'env.local', 'env.development', 'env.production',
  'gitignore', 'gitattributes', 'editorconfig',
  'npmrc', 'nvmrc',
  'rtf',
])

/** PDF files — rendered in PDFPreviewOverlay via embedded viewer */
const PDF_EXTENSIONS = new Set(['pdf'])

/**
 * POO-304 (D10, U3): the OFFICE formats whose preview ITEM is offered (the
 * rendering itself lands in U4 — until then the viewer degrades to the
 * cannot-render face). The LEGACY formats (.doc/.xls/.ppt) are deliberately
 * ABSENT: 本卡按裁决不可预览 (rule 12 — no extra parser), so they do not
 * show a preview item at all.
 */
const OFFICE_PREVIEW_EXTENSIONS = new Set(['docx', 'xlsx', 'pptx'])

/**
 * POO-449 (U10): the LEGACY Office formats the `file:convert-legacy-office`
 * converter understands. These are deliberately NOT previewable (rule 12 —
 * never marked previewable, never in OFFICE_PREVIEW_EXTENSIONS); the only
 * thing this classifier answers is which CONVERSION TARGET the tab's
 * 「转成新格式后打开」 face offers.
 */
const LEGACY_OFFICE_EXTENSIONS: Record<string, 'doc' | 'xls' | 'ppt'> = {
  doc: 'doc',
  xls: 'xls',
  ppt: 'ppt',
}

/** The legacy Office kind for a path, or null when it is not .doc/.xls/.ppt. */
export function legacyOfficeKind(filePath: string): 'doc' | 'xls' | 'ppt' | null {
  return LEGACY_OFFICE_EXTENSIONS[getExtension(filePath)] ?? null
}

/**
 * External-only file extensions — recognized as file links but opened externally.
 * These are included in FILE_EXTENSIONS_PATTERN so linkify.ts detects them as file paths,
 * but classifyFile() returns canPreview: false so they route to the system opener.
 */
const EXTERNAL_EXTENSIONS = new Set([
  'xlsx', 'xls', 'xlsm',   // Spreadsheets
  'docx', 'doc',             // Word documents
  'pptx', 'ppt',             // Presentations
  'zip', 'tar', 'gz', 'rar', '7z',  // Archives
  'dmg', 'pkg', 'exe', 'msi',       // Installers
  'mp3', 'wav', 'flac', 'aac',      // Audio
  'mp4', 'mov', 'avi', 'mkv',       // Video
  // (POO-304 D9: heic/heif/tiff/tif moved into IMAGE_EXTENSIONS — they
  // transcode through the device image processor instead.)
])

/**
 * Extract the file extension from a path, lowercased.
 * Handles compound extensions like .env.local by returning the last segment.
 */
function getExtension(filePath: string): string {
  const basename = filePath.split('/').pop() ?? filePath
  const dotIndex = basename.lastIndexOf('.')
  if (dotIndex === -1 || dotIndex === 0) return ''
  return basename.slice(dotIndex + 1).toLowerCase()
}

/**
 * Classify a file path by extension to determine preview capability.
 *
 * Priority order when an extension matches multiple sets (e.g. svg):
 * image > code > markdown > json > text > pdf
 */
export function classifyFile(filePath: string): FileClassification {
  const ext = getExtension(filePath)
  if (!ext) return { type: null, canPreview: false }

  if (IMAGE_EXTENSIONS.has(ext))    return { type: 'image', canPreview: true }
  if (MARKDOWN_EXTENSIONS.has(ext)) return { type: 'markdown', canPreview: true }
  if (JSON_EXTENSIONS.has(ext))     return { type: 'json', canPreview: true }
  if (CODE_EXTENSIONS.has(ext))     return { type: 'code', canPreview: true }
  if (TEXT_EXTENSIONS.has(ext))     return { type: 'text', canPreview: true }
  if (PDF_EXTENSIONS.has(ext))      return { type: 'pdf', canPreview: true }

  return { type: null, canPreview: false }
}

/**
 * POO-304 (D10 / FP-17): whether the files-page row menu offers 「预览」 for
 * this file name. Previewable = image / markdown / code (HTML included) /
 * text / JSON / PDF / the NEW Office formats; archives, audio/video, other
 * binaries and the legacy .doc/.xls/.ppt do NOT get a preview item (rule 12).
 * Name-based on purpose: the menu decides BEFORE anything is fetched — the
 * download flow behind the item handles the rest.
 */
export function isPreviewableFileName(fileName: string): boolean {
  const ext = getExtension(fileName)
  if (!ext) return false
  return IMAGE_EXTENSIONS.has(ext)
    || MARKDOWN_EXTENSIONS.has(ext)
    || JSON_EXTENSIONS.has(ext)
    || CODE_EXTENSIONS.has(ext)
    || TEXT_EXTENSIONS.has(ext)
    || PDF_EXTENSIONS.has(ext)
    || OFFICE_PREVIEW_EXTENSIONS.has(ext)
}

/**
 * Regex alternation of all known file extensions (e.g. "ts|tsx|js|...").
 * Derived from the classification sets above so link detection stays in sync
 * with preview support automatically.
 */
export const FILE_EXTENSIONS_PATTERN = [
  ...IMAGE_EXTENSIONS,
  ...CODE_EXTENSIONS,
  ...MARKDOWN_EXTENSIONS,
  ...JSON_EXTENSIONS,
  ...TEXT_EXTENSIONS,
  ...PDF_EXTENSIONS,
  ...EXTERNAL_EXTENSIONS,
].join('|')
