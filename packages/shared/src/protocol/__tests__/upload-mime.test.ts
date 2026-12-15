import { describe, test, expect } from 'bun:test'
import { mimeFromName } from '../upload-mime'

/**
 * POO-373 — the upload mime table is the single source shared by the UI
 * entry points (asset-upload-prep re-export) and the chat-transfer tool
 * path (chatTransferUploadOneFile inference). The table was migrated
 * VERBATIM from the renderer; these pins guard against drift in either
 * direction during future edits.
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
