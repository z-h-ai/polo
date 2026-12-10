/**
 * POO-304 修复批 P1-3 — the ChatPage file-open path resolution matrix.
 *
 * ChatPage.handleOpenFile resolves a clicked path against the session
 * working directory ONLY for bare relative targets. Absolute forms — unix,
 * home-relative, Windows drive letters (both slash styles), UNC — pass
 * through UNTOUCHED (FP-03: before the fix a drive-letter path was glued to
 * the working directory and never opened). The ChatDisplay-level routing
 * test (ChatDisplay.source-url-routing.isolated.ts) pins the click chain
 * into this function; this file owns the resolution matrix.
 * Run per-file: `bun test ./apps/electron/src/renderer/lib/__tests__/chat-open-file-path.test.ts`
 */

import { describe, expect, it } from 'bun:test'
import { resolveChatOpenFilePath } from '../chat-open-file-path'

const BASE = { workingDirectory: '/Users/me/project', workspaceRoot: '/Users/me/ws' }

describe('resolveChatOpenFilePath — absolute forms pass through (P1-3)', () => {
  it('unix absolute paths pass through', () => {
    expect(resolveChatOpenFilePath('/tmp/report.md', BASE)).toBe('/tmp/report.md')
    expect(resolveChatOpenFilePath('/etc/hosts', { workingDirectory: null, workspaceRoot: '/ws' })).toBe('/etc/hosts')
  })

  it('home-relative paths pass through', () => {
    expect(resolveChatOpenFilePath('~/Documents/需求 v2.md', BASE)).toBe('~/Documents/需求 v2.md')
  })

  it('Windows drive letters pass through in BOTH slash styles (the P1-3 regression)', () => {
    expect(resolveChatOpenFilePath('C:\\Users\\me\\文档\\setup.cmd', BASE)).toBe('C:\\Users\\me\\文档\\setup.cmd')
    expect(resolveChatOpenFilePath('C:/Users/Tester/Deck.pptx', BASE)).toBe('C:/Users/Tester/Deck.pptx')
    expect(resolveChatOpenFilePath('d:\\data\\file.cmd', BASE)).toBe('d:\\data\\file.cmd')
    // Pre-fix these became `<workdir>/C:\Users\…` — the regression shape.
    expect(resolveChatOpenFilePath('C:\\x.md', BASE)).not.toContain('/Users/me/project')
  })

  it('UNC paths pass through', () => {
    expect(resolveChatOpenFilePath('\\\\server\\share\\report.docx', BASE)).toBe('\\\\server\\share\\report.docx')
  })

  it('an absolute form passes through even with NO base directory', () => {
    expect(resolveChatOpenFilePath('C:\\tmp\\a.md', {})).toBe('C:\\tmp\\a.md')
    expect(resolveChatOpenFilePath('/tmp/a.md', {})).toBe('/tmp/a.md')
  })
})

describe('resolveChatOpenFilePath — bare relative targets resolve (D2 base)', () => {
  it('resolves against the working directory', () => {
    expect(resolveChatOpenFilePath('docs/brief.docx', BASE)).toBe('/Users/me/project/docs/brief.docx')
    expect(resolveChatOpenFilePath('README.md', BASE)).toBe('/Users/me/project/README.md')
  })

  it('strips a leading ./ and falls back to the workspace root', () => {
    expect(resolveChatOpenFilePath('./notes/a.md', BASE)).toBe('/Users/me/project/notes/a.md')
    expect(resolveChatOpenFilePath('notes/a.md', { workingDirectory: null, workspaceRoot: '/Users/me/ws/' })).toBe('/Users/me/ws/notes/a.md')
  })

  it('without any base the path is returned unchanged', () => {
    expect(resolveChatOpenFilePath('notes/a.md', {})).toBe('notes/a.md')
    expect(resolveChatOpenFilePath('notes/a.md', { workingDirectory: null, workspaceRoot: null })).toBe('notes/a.md')
  })
})
