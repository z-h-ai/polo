/**
 * POO-373 — the single source of truth for upload MIME derivation from a
 * file name. Migrated VERBATIM from the renderer's asset-upload-prep
 * (POO-196) so the chat-transfer tool path and the UI entry points agree:
 * the backend classifies imports by this mime, and an unspecified one used
 * to fall back to `application/octet-stream` (classified `unsupported` —
 * the「仅存储」defect). UI consumers keep re-exporting `mimeFromName` from
 * asset-upload-prep; the server-side upload path reads it from here.
 */

const MIME_BY_EXTENSION: Record<string, string> = {
  html: 'text/html',
  htm: 'text/html',
  md: 'text/markdown',
  markdown: 'text/markdown',
  txt: 'text/plain',
  csv: 'text/csv',
  json: 'application/json',
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  zip: 'application/zip',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
}

export function mimeFromName(name: string): string {
  const dot = name.lastIndexOf('.')
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : ''
  return MIME_BY_EXTENSION[ext] ?? 'application/octet-stream'
}

/**
 * POO-384 — the plain-text extension table, now the SHARED single source.
 * Migrated VERBATIM from server-core's POO-376 line-text (dotted, lowercase
 * extensions read directly as UTF-8 there; the renderer's 仅存储 badge and
 * the upload path read the same list through `isTextClassFile`), so the line
 * tools and the UI can never disagree about what counts as a text-class file.
 * Extensions carry the leading dot exactly as line-text matches them.
 */
export const PLAIN_TEXT_EXTENSIONS: ReadonlySet<string> = new Set([
  '.txt', '.md', '.markdown', '.mdx', '.rst', '.csv', '.tsv', '.log',
  '.json', '.yaml', '.yml', '.toml', '.ini', '.xml', '.html', '.htm',
  '.tex', '.srt', '.vtt',
])

/**
 * The bare lowercased extension of a name (no dot), or '' when it has none.
 * POO-384 review fix: the SHARED extension reader — the renderer's 仅存储
 * badge reads a row's format through THIS (its local `storeOnlyFormatOf`
 * duplicate is gone), so the badge hint and the upload MIME derivation can
 * never disagree about a file name's extension.
 */
export function fileExtensionOf(name: string): string {
  const lower = name.toLowerCase()
  const dot = lower.lastIndexOf('.')
  return dot > 0 && dot < lower.length - 1 ? lower.slice(dot + 1) : ''
}

/**
 * POO-384 — a TEXT-CLASS file, by the shared table or a `text/*` mime. The
 * 仅存储 badge never renders for these (裁决：服务端误标也只记诊断 — a
 * mislabelled text file keeps its downloadable row without the badge).
 */
export function isTextClassFile(name: string, mime?: string | null): boolean {
  const dot = name.toLowerCase().lastIndexOf('.')
  const dotted = dot >= 0 ? name.toLowerCase().slice(dot) : ''
  if (PLAIN_TEXT_EXTENSIONS.has(dotted)) return true
  return typeof mime === 'string' && mime.startsWith('text/')
}
