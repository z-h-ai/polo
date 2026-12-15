import { describe, test, expect } from 'bun:test'
import { mimeFromName, isTextClassFile, PLAIN_TEXT_EXTENSIONS } from '../upload-mime'

/**
 * POO-373 — the upload mime table is the single source shared by the UI
 * entry points (asset-upload-prep re-export) and the chat-transfer tool
 * path (chatTransferUploadOneFile inference). The table was migrated
 * VERBATIM from the renderer; these pins guard against drift in either
 * direction during future edits.
 *
 * POO-384 — the plain-text extension table is now ALSO here (migrated
 * verbatim from server-core's POO-376 line-text, one shared source), with
 * `isTextClassFile` driving the renderer's 仅存储 gate.
 */

describe('mimeFromName (POO-373 shared single source)', () => {
  test('known extensions map exactly like the UI table always has', () => {
    expect(mimeFromName('方案.md')).toBe('text/markdown')
    expect(mimeFromName('readme.markdown')).toBe('text/markdown')
    expect(mimeFromName('notes.txt')).toBe('text/plain')
    expect(mimeFromName('table.csv')).toBe('text/csv')
    expect(mimeFromName('data.json')).toBe('application/json')
    expect(mimeFromName('spec.pdf')).toBe('application/pdf')
    expect(mimeFromName('合同.docx')).toBe('application/vnd.openxmlformats-officedocument.wordprocessingml.document')
    expect(mimeFromName('chart.png')).toBe('image/png')
    expect(mimeFromName('photo.jpeg')).toBe('image/jpeg')
    expect(mimeFromName('page.html')).toBe('text/html')
    expect(mimeFromName('archive.zip')).toBe('application/zip')
  })

  test('the extension is case-insensitive', () => {
    expect(mimeFromName('REPORT.MD')).toBe('text/markdown')
    expect(mimeFromName('scan.PDF')).toBe('application/pdf')
  })

  test('unknown extensions and extension-less names fall back to application/octet-stream', () => {
    expect(mimeFromName('artifact.weird')).toBe('application/octet-stream')
    expect(mimeFromName('noext')).toBe('application/octet-stream')
  })
})

describe('isTextClassFile (POO-384 shared plain-text table)', () => {
  test('every extension of the POO-376 line-text table is text-class', () => {
    for (const ext of PLAIN_TEXT_EXTENSIONS) {
      expect(isTextClassFile(`file${ext}`)).toBe(true)
    }
    // Spot pins on the aligned list (dotted entries, lowercase).
    expect(PLAIN_TEXT_EXTENSIONS.has('.mdx')).toBe(true)
    expect(PLAIN_TEXT_EXTENSIONS.has('.vtt')).toBe(true)
    expect(PLAIN_TEXT_EXTENSIONS.has('.csv')).toBe(true)
  })

  test('binary and store-only formats are NOT text-class — regardless of name casing', () => {
    expect(isTextClassFile('archive.zip')).toBe(false)
    expect(isTextClassFile('合同.docx')).toBe(false)
    expect(isTextClassFile('report.PDF')).toBe(false)
    expect(isTextClassFile('scan.png')).toBe(false)
  })

  test('the name check is case-insensitive and extension-less names are not text-class by extension', () => {
    expect(isTextClassFile('README.MD')).toBe(true)
    expect(isTextClassFile('Notes.TXT')).toBe(true)
    expect(isTextClassFile('noext')).toBe(false)
  })

  test('a text/* mime marks a file text-class even with an unknown extension', () => {
    expect(isTextClassFile('artifact.weird', 'text/plain')).toBe(true)
    expect(isTextClassFile('artifact.weird', 'text/csv')).toBe(true)
    expect(isTextClassFile('artifact.weird', 'application/json')).toBe(false)
    expect(isTextClassFile('artifact.weird', null)).toBe(false)
    expect(isTextClassFile('artifact.weird')).toBe(false)
  })

  test('text-class detection drives the 仅存储 gate: docx stays non-text even though .mdx shares the prefix', () => {
    expect(isTextClassFile('doc.docx')).toBe(false)
    expect(isTextClassFile('doc.mdx')).toBe(true)
  })
})
