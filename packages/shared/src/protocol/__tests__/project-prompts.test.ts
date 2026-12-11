import { describe, expect, it } from 'bun:test'
import {
  PROJECT_PROMPT_DESCRIPTION_MAX_CHARS,
  deriveProjectPromptDescription,
} from '../project-prompts'

/**
 * POO-324: the description is derived from the body's first non-blank line —
 * the single entry point every write path (renderer dialogs, draft card, and
 * the server-core facade) must ride so history regenerates consistently on
 * the next save. The result must satisfy the generated contract's
 * `nonBlank(500)` description rule.
 */
describe('deriveProjectPromptDescription — POO-324', () => {
  it('takes the FIRST non-blank line, trimmed', () => {
    expect(deriveProjectPromptDescription('整理本周会话\n第二条\n第三条')).toBe('整理本周会话')
    expect(deriveProjectPromptDescription('  首行带缩进  \n第二条')).toBe('首行带缩进')
  })

  it('skips leading blank lines', () => {
    expect(deriveProjectPromptDescription('\n\n  \n真正的首行\n后续')).toBe('真正的首行')
  })

  it('splits on CRLF and lone CR too', () => {
    expect(deriveProjectPromptDescription('首行\r\n第二行')).toBe('首行')
    expect(deriveProjectPromptDescription('首行\r第二行')).toBe('首行')
  })

  it('truncates by CODE POINTS (extension-B characters count once)', () => {
    const line = '好'.repeat(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS + 10)
    expect(deriveProjectPromptDescription(line)).toBe('好'.repeat(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS))
    // 33 surrogate-pair characters are 33 code points but 66 UTF-16 units.
    const surrogate = '\u{1F600}'.repeat(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS + 5)
    expect([...deriveProjectPromptDescription(surrogate)]).toHaveLength(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS)
    expect(deriveProjectPromptDescription(surrogate)).not.toContain('\uFFFD')
  })

  it('returns the line verbatim when exactly at the cap', () => {
    const line = 'x'.repeat(PROJECT_PROMPT_DESCRIPTION_MAX_CHARS)
    expect(deriveProjectPromptDescription(line)).toBe(line)
  })

  it('a body of only blank lines yields the empty string', () => {
    expect(deriveProjectPromptDescription('')).toBe('')
    expect(deriveProjectPromptDescription('   \n \r\n\t')).toBe('')
    expect(deriveProjectPromptDescription('\n\n\n')).toBe('')
  })
})
