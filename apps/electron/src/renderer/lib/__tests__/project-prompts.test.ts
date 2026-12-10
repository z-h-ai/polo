import { describe, expect, it } from 'bun:test'
import {
  collectProjectPromptDraftIssues,
  expandPromptInvocation,
  formatPromptInvocation,
  normalizePromptName,
} from '../project-prompts'

const PROMPTS = [
  { name: '整理本周周报', body: '请整理本周会话与文件成周报。重点：$ARGUMENTS' },
  { name: 'release-checklist', body: 'Run the release checklist.' },
  { name: 'no_placeholder', body: 'Fixed body without a slot.' },
]

describe('expandPromptInvocation — CMD-03 全表', () => {
  it('expands `/名称 参数` and fills $ARGUMENTS', () => {
    expect(expandPromptInvocation('/整理本周周报 重点写风险', PROMPTS)).toBe(
      '请整理本周会话与文件成周报。重点：重点写风险',
    )
  })

  it('replaces $ARGUMENTS with empty when there are no arguments', () => {
    expect(expandPromptInvocation('/整理本周周报', PROMPTS)).toBe('请整理本周会话与文件成周报。重点：')
    // A single trailing blank after the name is the separator, not an argument.
    expect(expandPromptInvocation('/整理本周周报 ', PROMPTS)).toBe('请整理本周会话与文件成周报。重点：')
  })

  it('matches Latin case-insensitively and ignores surrounding blanks in the typed name', () => {
    // The body has no $ARGUMENTS, so the argument joins after a blank line (plan default).
    expect(expandPromptInvocation('/Release-Checklist now', PROMPTS)).toBe(
      'Run the release checklist.\n\nnow',
    )
    expect(expandPromptInvocation('/RELEASE-CHECKLIST', PROMPTS)).toBe('Run the release checklist.')
  })

  it('returns the message verbatim when the name does not match', () => {
    const unmatched = '/整理下周周报 重点写风险'
    expect(expandPromptInvocation(unmatched, PROMPTS)).toBe(unmatched)
  })

  it('does not expand `/xxx` in the middle or at the end of a message', () => {
    expect(expandPromptInvocation('看看 /整理本周周报 怎么用', PROMPTS)).toBe('看看 /整理本周周报 怎么用')
    expect(expandPromptInvocation('稍后我再用 /整理本周周报', PROMPTS)).toBe('稍后我再用 /整理本周周报')
  })

  it('does not expand a bare slash or an empty name', () => {
    expect(expandPromptInvocation('/', PROMPTS)).toBe('/')
    expect(expandPromptInvocation('/ 重点写风险', PROMPTS)).toBe('/ 重点写风险')
  })

  it('appends arguments after the body (blank line) when the body has no $ARGUMENTS', () => {
    expect(expandPromptInvocation('/no_placeholder 补充说明', PROMPTS)).toBe(
      'Fixed body without a slot.\n\n补充说明',
    )
    expect(expandPromptInvocation('/no_placeholder', PROMPTS)).toBe('Fixed body without a slot.')
  })

  it('does not expand built-in command names (they are not project prompts)', () => {
    expect(expandPromptInvocation('/compact 总结一下', PROMPTS)).toBe('/compact 总结一下')
    expect(expandPromptInvocation('/goal 结束', PROMPTS)).toBe('/goal 结束')
  })

  it('replaces every $ARGUMENTS occurrence with the same verbatim argument', () => {
    const prompts = [{ name: 'twice', body: 'A=$ARGUMENTS B=$ARGUMENTS' }]
    expect(expandPromptInvocation('/twice x y', prompts)).toBe('A=x y B=x y')
  })

  it('keeps `$` sequences in the arguments verbatim (P1-1: the replacement is data, not a pattern)', () => {
    const prompts = [{ name: 'math', body: 'Formula: $ARGUMENTS' }]
    // `$$` in the arguments must survive as two dollars, not collapse to one.
    expect(expandPromptInvocation('/math $$E=mc^2$$', prompts)).toBe('Formula: $$E=mc^2$$')
  })

  it('never lets `$&`-style arguments reintroduce the placeholder (P1-1)', () => {
    const prompts = [{ name: 'math', body: 'Formula: $ARGUMENTS' }]
    const expanded = expandPromptInvocation('/math value $& here', prompts)
    expect(expanded).toBe('Formula: value $& here')
    expect(expanded).not.toContain('ARGUMENTS')
  })

  it('returns non-slash messages verbatim', () => {
    expect(expandPromptInvocation('普通消息', PROMPTS)).toBe('普通消息')
    expect(expandPromptInvocation('', PROMPTS)).toBe('')
  })

  it('treats whitespace-only arguments as no arguments', () => {
    expect(expandPromptInvocation('/no_placeholder   ', PROMPTS)).toBe('Fixed body without a slot.')
  })

  it('folds names like the server with toLowerCase — Übung/übung hit (P3-13)', () => {
    const prompts = [{ name: 'übung', body: 'Drill: $ARGUMENTS' }]
    expect(normalizePromptName('Übung')).toBe('übung')
    expect(expandPromptInvocation('/Übung aufwärmen', prompts)).toBe('Drill: aufwärmen')
  })
})

describe('name helpers', () => {
  it('normalizePromptName trims and lowercases Latin letters only', () => {
    expect(normalizePromptName('  Release-Checklist  ')).toBe('release-checklist')
    expect(normalizePromptName('整理本周周报')).toBe('整理本周周报')
  })

  it('formatPromptInvocation yields `/名称 ` with a trailing separator', () => {
    expect(formatPromptInvocation('整理本周周报')).toBe('/整理本周周报 ')
    expect(formatPromptInvocation(' release-checklist ')).toBe('/release-checklist ')
  })
})

describe('collectProjectPromptDraftIssues — CMD-08 预检', () => {
  const valid = { name: '整理本周周报', description: '把本周会话整理成周报', body: '整理 $ARGUMENTS' }

  it('accepts a valid draft', () => {
    expect(collectProjectPromptDraftIssues({ ...valid, existingNames: ['其他'] })).toEqual([])
  })

  it('flags blank, over-long, invalid-character and reserved names', () => {
    expect(collectProjectPromptDraftIssues({ ...valid, name: '   ' })).toEqual(['name_blank'])
    expect(
      collectProjectPromptDraftIssues({ ...valid, name: '好'.repeat(65) }),
    ).toEqual(['name_too_long'])
    expect(collectProjectPromptDraftIssues({ ...valid, name: '含 空白' })).toEqual(['name_invalid_characters'])
    expect(collectProjectPromptDraftIssues({ ...valid, name: '含/斜杠' })).toEqual(['name_invalid_characters'])
    expect(collectProjectPromptDraftIssues({ ...valid, name: 'Compact' })).toEqual(['name_reserved'])
  })

  it('flags case-insensitive conflicts with existing names but not the ignored (own) name', () => {
    expect(
      collectProjectPromptDraftIssues({ ...valid, existingNames: ['整理本周周报'] }),
    ).toEqual(['name_conflicts_with_existing'])
    expect(
      collectProjectPromptDraftIssues({
        ...valid,
        name: 'RELEASE-CHECKLIST',
        existingNames: ['release-checklist'],
      }),
    ).toEqual(['name_conflicts_with_existing'])
    expect(
      collectProjectPromptDraftIssues({
        ...valid,
        name: '整理本周周报',
        existingNames: ['整理本周周报'],
        ignoreExistingName: '整理本周周报',
      }),
    ).toEqual([])
  })

  it('flags description problems', () => {
    expect(collectProjectPromptDraftIssues({ ...valid, description: '' })).toEqual(['description_blank'])
    expect(
      collectProjectPromptDraftIssues({ ...valid, description: '长'.repeat(501) }),
    ).toEqual(['description_too_long'])
  })

  it('flags body problems: blank, NUL byte, over the 100KB UTF-8 ceiling', () => {
    expect(collectProjectPromptDraftIssues({ ...valid, body: '' })).toEqual(['body_blank'])
    expect(collectProjectPromptDraftIssues({ ...valid, body: 'a\u0000b' })).toEqual(['body_contains_nul'])
    const big = 'x'.repeat(100 * 1024 + 1)
    expect(collectProjectPromptDraftIssues({ ...valid, body: big })).toEqual(['body_too_large'])
    // Exactly at the ceiling is fine ('周报' adds 6 UTF-8 bytes, so pad 6 fewer x's);
    // one more byte trips it.
    expect(collectProjectPromptDraftIssues({ ...valid, body: 'x'.repeat(100 * 1024 - 6) + '周报' })).toEqual([])
    expect(collectProjectPromptDraftIssues({ ...valid, body: `${'x'.repeat(100 * 1024 - 6)}周报!` })).toEqual([
      'body_too_large',
    ])
  })

  it('a whitespace-only body passes the contract-shaped pre-check (P3-14: the wire is min(1))', () => {
    expect(collectProjectPromptDraftIssues({ ...valid, body: '  \n ' })).toEqual([])
  })

  it('collects several issues at once, name first', () => {
    expect(
      collectProjectPromptDraftIssues({ name: '', description: '', body: '' }),
    ).toEqual(['name_blank', 'description_blank', 'body_blank'])
  })
})
