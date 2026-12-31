/**
 * POO-665 U3 — the judge prompt's media face (【附件】/【引用的消息】) and
 * the no-words note for media-only batches, plus the JSON contract section.
 * The landing composer (composeLandingText) is pinned in front-desk.test.ts;
 * the gateway's inbound-enrich holds the same-semantics twin pinned to the
 * same samples (attachment-copy.test on that side).
 */
import { describe, expect, test } from 'bun:test'
import { buildJudgePrompt, type JudgePromptInput } from '../prompts.ts'

const BASE: JudgePromptInput = {
  text: '帮我把这张表整理成文档',
  candidates: [
    {
      card: { projectId: 'proj-a', name: '部署上线' },
      continueSession: null,
    },
  ],
  focus: null,
}

describe('judge prompt media face (POO-665 U3)', () => {
  test('plain text keeps the baseline shape (no media sections)', () => {
    const prompt = buildJudgePrompt(BASE)
    expect(prompt).toContain('【用户消息】')
    expect(prompt).toContain('帮我把这张表整理成文档')
    expect(prompt).not.toContain('【附件】')
    expect(prompt).not.toContain('【引用的消息】')
    expect(prompt).toContain('"gesture"')
  })

  test('attachments render a 【附件】 section with type and file name', () => {
    const prompt = buildJudgePrompt({
      ...BASE,
      attachments: [
        { type: 'photo', fileName: 'lark-img.png' },
        { type: 'document', fileName: '表.xlsx' },
        { type: 'voice', error: 'unsupported' },
      ],
    })
    expect(prompt).toContain('【附件】')
    expect(prompt).toContain('- photo （文件名：lark-img.png）')
    expect(prompt).toContain('- document （文件名：表.xlsx）')
    expect(prompt).toContain('- voice （未能接收：unsupported）')
    // The words are still present — the no-words note does NOT appear.
    expect(prompt).not.toContain('（没有文字，只发了附件）')
  })

  test('media-only batch: the user segment says （没有文字，只发了附件）', () => {
    const prompt = buildJudgePrompt({
      ...BASE,
      text: '   ',
      attachments: [{ type: 'photo' }],
    })
    expect(prompt).toContain('（没有文字，只发了附件）')
    expect(prompt).toContain('【附件】')
  })

  test('quoteLine renders its own section between the message and the projects', () => {
    const prompt = buildJudgePrompt({
      ...BASE,
      quoteLine: '引用了：文件「报价.xlsx」',
    })
    expect(prompt).toContain('【引用的消息】')
    expect(prompt).toContain('引用了：文件「报价.xlsx」')
    // Section order: 用户消息 → 引用 → (附件) → 候选项目.
    const userAt = prompt.indexOf('【用户消息】')
    const quoteAt = prompt.indexOf('【引用的消息】')
    const projectsAt = prompt.indexOf('【候选项目】')
    expect(userAt).toBeGreaterThanOrEqual(0)
    expect(quoteAt).toBeGreaterThan(userAt)
    expect(projectsAt).toBeGreaterThan(quoteAt)
  })
})
