import { describe, expect, it } from 'bun:test'
import { i18n, setupI18n } from '@polo-ai/shared/i18n'
import { resolveProjectLastSession } from '../project-last-session'

/**
 * POO-430 U1 — the home continue-card projection. The REAL-session judgement
 * is imported (not copied) from selectProjectSessionByProjectId
 * (B4b/enter-project): hidden, archived and EMPTY sessions are not history,
 * and the most recent lastMessageAt (else createdAt, else id) wins. These
 * tests pin the decoration contract on top. POO-430 Fix-B: the title is the
 * repo's ONE session-title rule (utils/session.ts getSessionTitle — truthy
 * name → sanitized/truncated preview → the localized default title), not a
 * bare `name ?? preview ?? ''`: an EMPTY-string name falls through to the
 * preview, and a textless session reads the default title instead of
 * leaving the card with a bare 「上次」.
 */

setupI18n()

const DEFAULT_TITLE = () => i18n.t('session.defaultTitle') as string

type Meta = Parameters<typeof resolveProjectLastSession>[0][number]

function meta(overrides: Partial<Meta> & Pick<Meta, 'id'>): Meta {
  return { ...overrides }
}

describe('resolveProjectLastSession (POO-430 U1)', () => {
  it('returns null for no sessions, other projects, and empty-only rosters', () => {
    expect(resolveProjectLastSession([], 'pj-1')).toBeNull()
    expect(resolveProjectLastSession([meta({ id: 's-1', projectId: 'pj-2', preview: 'hello' })], 'pj-1')).toBeNull()
    expect(resolveProjectLastSession([meta({ id: 's-1' })], '')).toBeNull()
  })

  it('skips HIDDEN sessions of the project even when they are the most recent', () => {
    const metas = [
      meta({ id: 's-hidden', projectId: 'pj-1', preview: 'fresh', lastMessageAt: 9_000, hidden: true }),
      meta({ id: 's-real', projectId: 'pj-1', preview: 'older', lastMessageAt: 5_000 }),
    ]
    expect(resolveProjectLastSession(metas, 'pj-1')?.sessionId).toBe('s-real')
  })

  it('skips ARCHIVED sessions of the project', () => {
    const metas = [
      meta({ id: 's-archived', projectId: 'pj-1', name: 'archived', lastMessageAt: 9_000, isArchived: true }),
      meta({ id: 's-real', projectId: 'pj-1', preview: 'kept', lastMessageAt: 4_000 }),
    ]
    expect(resolveProjectLastSession(metas, 'pj-1')?.sessionId).toBe('s-real')
  })

  it('skips EMPTY sessions (no preview, no name, no final message) — an empty session is not history', () => {
    const metas = [
      meta({ id: 's-empty', projectId: 'pj-1', lastMessageAt: 9_000 }),
      meta({ id: 's-real', projectId: 'pj-1', preview: 'first words', lastMessageAt: 4_000 }),
    ]
    expect(resolveProjectLastSession(metas, 'pj-1')?.sessionId).toBe('s-real')
    // A session with ONLY a final message counts as real even without text.
    const metas2 = [
      meta({ id: 's-final-only', projectId: 'pj-1', lastFinalMessageId: 'm-9', lastMessageAt: 9_000 }),
      meta({ id: 's-real', projectId: 'pj-1', preview: 'first words', lastMessageAt: 4_000 }),
    ]
    expect(resolveProjectLastSession(metas2, 'pj-1')?.sessionId).toBe('s-final-only')
  })

  it('orders by lastMessageAt, then createdAt, then stable id', () => {
    const byLast = [
      meta({ id: 's-old', projectId: 'pj-1', preview: 'a', lastMessageAt: 1_000 }),
      meta({ id: 's-new', projectId: 'pj-1', preview: 'b', lastMessageAt: 2_000 }),
    ]
    expect(resolveProjectLastSession(byLast, 'pj-1')?.sessionId).toBe('s-new')

    const byCreated = [
      meta({ id: 's-b', projectId: 'pj-1', preview: 'a', createdAt: 3_000 }),
      meta({ id: 's-a', projectId: 'pj-1', preview: 'b', createdAt: 4_000 }),
    ]
    expect(resolveProjectLastSession(byCreated, 'pj-1')?.sessionId).toBe('s-a')

    const byId = [
      meta({ id: 's-b', projectId: 'pj-1', preview: 'a' }),
      meta({ id: 's-a', projectId: 'pj-1', preview: 'b' }),
    ]
    expect(resolveProjectLastSession(byId, 'pj-1')?.sessionId).toBe('s-a')
  })

  it('title prefers a TRUTHY name, falls back to preview, then the localized default title (Fix-B)', () => {
    const both = [meta({ id: 's-1', projectId: 'pj-1', name: '周报', preview: 'draft text' })]
    expect(resolveProjectLastSession(both, 'pj-1')?.title).toBe('周报')
    const previewOnly = [meta({ id: 's-2', projectId: 'pj-1', preview: 'draft text' })]
    expect(resolveProjectLastSession(previewOnly, 'pj-1')?.title).toBe('draft text')
    const neither = [meta({ id: 's-3', projectId: 'pj-1', lastFinalMessageId: 'm-1' })]
    expect(resolveProjectLastSession(neither, 'pj-1')?.title).toBe(DEFAULT_TITLE())
  })

  it("POO-430 Fix-B: an EMPTY-string name no longer rides alone — the preview (or the default title) speaks", () => {
    // The old `name ?? preview` chain let name='' (blank, not nullish) blank
    // the title: the card rendered a bare 「上次」. The shared rule's truthy
    // check falls through to the preview.
    const emptyNameWithPreview = [meta({ id: 's-1', projectId: 'pj-1', name: '', preview: 'first words' })]
    expect(resolveProjectLastSession(emptyNameWithPreview, 'pj-1')?.title).toBe('first words')
    const emptyNameNoPreview = [meta({ id: 's-2', projectId: 'pj-1', name: '', lastFinalMessageId: 'm-1' })]
    expect(resolveProjectLastSession(emptyNameNoPreview, 'pj-1')?.title).toBe(DEFAULT_TITLE())
    // The preview is sanitized/truncated by the shared rule (markup stripped).
    const markupPreview = [meta({ id: 's-3', projectId: 'pj-1', name: '', preview: '<edit_request>x</edit_request>  real   words' })]
    expect(resolveProjectLastSession(markupPreview, 'pj-1')?.title).toBe('real words')
  })

  it('timestamp prefers lastMessageAt, falls back to createdAt, then null', () => {
    const last = [meta({ id: 's-1', projectId: 'pj-1', preview: 'x', lastMessageAt: 7_000, createdAt: 1_000 })]
    expect(resolveProjectLastSession(last, 'pj-1')?.timestamp).toBe(7_000)
    const createdOnly = [meta({ id: 's-2', projectId: 'pj-1', preview: 'x', createdAt: 1_000 })]
    expect(resolveProjectLastSession(createdOnly, 'pj-1')?.timestamp).toBe(1_000)
    const neither = [meta({ id: 's-3', projectId: 'pj-1', lastFinalMessageId: 'm-1' })]
    expect(resolveProjectLastSession(neither, 'pj-1')).toEqual({ sessionId: 's-3', title: DEFAULT_TITLE(), timestamp: null })
  })

  it('projects with only empty sessions resolve to null (the start state, never a fabricated card)', () => {
    const metas = [
      meta({ id: 's-e1', projectId: 'pj-1' }),
      meta({ id: 's-e2', projectId: 'pj-1', hidden: true, preview: 'x' }),
    ]
    expect(resolveProjectLastSession(metas, 'pj-1')).toBeNull()
  })
})
