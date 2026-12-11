import { describe, expect, it } from 'bun:test'
import {
  buildProjectPromptWriteInput,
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
  // POO-324: the description is no longer a draft field — there is nothing
  // left to pre-check for it.
  const valid = { name: '整理本周周报', body: '整理 $ARGUMENTS' }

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

  // POO-324 (review): the pre-check has NO description field left — sweep
  // every body shape (valid, blank, NUL, over-ceiling) and assert the
  // returned issues never carry a description-prefixed reason.
  it('never reports description issues for any body shape (POO-324: derived from the body)', () => {
    const bodies = ['整理 $ARGUMENTS', '', '  \n ', 'a\u0000b', 'x'.repeat(100 * 1024 + 1)]
    for (const body of bodies) {
      const issues = collectProjectPromptDraftIssues({ ...valid, body })
      expect(issues.every(issue => !issue.startsWith('description_'))).toBe(true)
    }
  })

  it('flags body problems: blank (empty OR whitespace-only), NUL byte, over the 100KB UTF-8 ceiling', () => {
    expect(collectProjectPromptDraftIssues({ ...valid, body: '' })).toEqual(['body_blank'])
    // POO-324: a whitespace-only body has no derivable description — it is blank.
    expect(collectProjectPromptDraftIssues({ ...valid, body: '  \n ' })).toEqual(['body_blank'])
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

  it('collects several issues at once, name first', () => {
    expect(
      collectProjectPromptDraftIssues({ name: '', body: '   ' }),
    ).toEqual(['name_blank', 'body_blank'])
  })
})

describe('buildProjectPromptWriteInput — POO-324 写入构造', () => {
  it('trims the name, keeps the body verbatim, derives the description from the first non-blank line', () => {
    expect(
      buildProjectPromptWriteInput({ name: '  发布周报  ', body: '  第一步：整理会话  \n\n第二步：发送  ' }),
    ).toEqual({ name: '发布周报', description: '第一步：整理会话', body: '  第一步：整理会话  \n\n第二步：发送  ' })
  })

  it('the derived description satisfies the contract bound (trimmed, ≤500 code points)', () => {
    const input = buildProjectPromptWriteInput({ name: 'n', body: `${'长'.repeat(600)}\n第二行` })
    expect(input.description).toBe('长'.repeat(500))
  })
})
