/**
 * Tests for findSkillMentionMarkers — positional scan of `[skill:...]` markers
 * (POO-293). Unlike parseMentions it must NOT filter by an available-slugs
 * list: manually typed markers for disabled / unknown skills still need their
 * exact position so the UI can synthesize a badge from the server snapshot.
 */
import { describe, it, expect } from 'bun:test'
import { findSkillMentionMarkers, parseMentions } from '../index.ts'

describe('findSkillMentionMarkers', () => {
  it('returns positions for a single marker', () => {
    const text = '请按 [skill:commit] 执行'
    const markers = findSkillMentionMarkers(text)
    expect(markers).toHaveLength(1)
    expect(markers[0]!.slug).toBe('commit')
    expect(markers[0]!.rawText).toBe('[skill:commit]')
    expect(markers[0]!.start).toBe(text.indexOf('[skill:commit]'))
    expect(markers[0]!.end).toBe(markers[0]!.start + '[skill:commit]'.length)
  })

  it('resolves the slug of a plugin-prefixed marker', () => {
    const markers = findSkillMentionMarkers('use [skill:My Workspace:commit] now')
    expect(markers).toHaveLength(1)
    expect(markers[0]!.slug).toBe('commit')
    expect(markers[0]!.rawText).toBe('[skill:My Workspace:commit]')
  })

  it('returns markers in text order with correct positions', () => {
    const text = '[skill:a] mid [skill:b] end'
    const markers = findSkillMentionMarkers(text)
    expect(markers.map(m => m.slug)).toEqual(['a', 'b'])
    expect(markers[0]!.start).toBe(0)
    expect(markers[1]!.start).toBe(text.indexOf('[skill:b]'))
    expect(markers[1]!.end).toBe(markers[1]!.start + '[skill:b]'.length)
  })

  it('keeps markers for slugs missing from any available list', () => {
    const markers = findSkillMentionMarkers('[skill:disabled-skill] and [skill:ghost]')
    expect(markers.map(m => m.slug)).toEqual(['disabled-skill', 'ghost'])
  })

  it('returns an empty array when there are no skill markers', () => {
    expect(findSkillMentionMarkers('plain text [source:linear] [file:a.ts]')).toEqual([])
  })

  it('uses the same marker grammar as parseMentions', () => {
    const text = '[skill:ws one:alpha] [skill:beta] [skill:gamma-delta] plain'
    const slugs = ['alpha', 'beta', 'gamma-delta']
    const parsed = parseMentions(text, slugs, [])
    const markers = findSkillMentionMarkers(text)
    // parseMentions dedupes by slug; the positional scan must find the same
    // set for the available slugs and nothing else.
    expect([...new Set(markers.map(m => m.slug))].sort()).toEqual([...parsed.skills].sort())
    expect(markers.map(m => m.slug)).toEqual(['alpha', 'beta', 'gamma-delta'])
  })
})
