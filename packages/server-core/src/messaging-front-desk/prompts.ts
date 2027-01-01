/**
 * POO-514 V6 — the judge's strict-JSON prompts.
 *
 * 输入 = 当前消息 / 手势信息（none 时为空）/ 项目名片（名称+用途+最近焦点）/
 * 每项目焦点会话+话题摘要 / 最近列表. 输出 = 严格 JSON (JudgeResult) — the
 * model must answer with JSON ONLY; the server validates every id.
 *
 * POO-665: a merged batch may carry media (【附件】) and a quote-forward line
 * (【引用的消息】) — the judge sees them so a media-only message still
 * lands somewhere sensible (拿不出判断 → 兜底链).
 */
import type { FrontDeskProjectCard, FrontDeskSessionSummary } from './types.ts'

export interface JudgePromptInput {
  text: string
  /** POO-665: the batch's media (type/name/error only — never file ids). */
  attachments?: Array<{ type: string; fileName?: string; error?: string }>
  /** POO-665: the rendered quote-forward line. */
  quoteLine?: string
  /** Per project: the session a plain message would continue in. */
  candidates: Array<{
    card: FrontDeskProjectCard
    continueSession: FrontDeskSessionSummary | null
  }>
  /** The current focus session (「继续刚才那个」的语义锚点), if any. */
  focus: { sessionId: string; projectId: string | null; title?: string } | null
}

const JSON_CONTRACT = [
  '只输出一个 JSON 对象，不要输出任何其他文字，不要用代码块包裹。',
  '字段：',
  '- "gesture": "new-one"（在某个项目新开一个会话）| "new-topic"（在当前项目换个话题新开）| "continue-last"（继续刚才那个会话）| "continue"（继续某个已有会话）| "switch-project"（转到某个项目去聊）| "none"（没有明确意图）',
  '- "projectId": 涉及的项目 id（从下面给出的项目里选；不确定就省略）',
  '- "mode": "new"（新开会话）或 "continue"（接着某个会话说）',
  '- "sessionId": mode 为 continue 时接着的会话 id（只能从给出的会话里选；不确定就省略）',
  '- "sameThread": true 表示这句话接着当前会话的语境',
  '- "confidence": 0 到 1 的数字，表示判断把握',
].join('\n')

function describeProject(
  card: FrontDeskProjectCard,
  continueSession: FrontDeskSessionSummary | null,
): string {
  const parts = [`- 项目名：${card.name}`, `  项目id：${card.projectId}`]
  if (card.purpose) parts.push(`  用途：${card.purpose}`)
  if (continueSession) {
    parts.push(`  最近焦点会话：${continueSession.title}（会话id：${continueSession.sessionId}）`)
    if (continueSession.topicSummary) {
      parts.push(`  该会话话题摘要：${continueSession.topicSummary}`)
    }
  } else {
    parts.push('  （该项目还没有进行中的会话）')
  }
  return parts.join('\n')
}

export function buildJudgePrompt(input: JudgePromptInput): string {
  const hasAttachments = (input.attachments?.length ?? 0) > 0
  const lines: string[] = [
    '你是 Polo 的消息前台调度器。用户从聊天软件发来一句话，你要判断它应该落到哪个项目的哪个会话。',
    '',
    '【用户消息】',
    // POO-665: a media-only message has no words — say so instead of an
    // empty user segment (the judge still decides from the attachments).
    input.text.trim() === '' && hasAttachments ? '（没有文字，只发了附件）' : input.text,
    '',
  ]
  if (input.quoteLine) {
    lines.push('【引用的消息】', input.quoteLine, '')
  }
  if (hasAttachments) {
    lines.push('【附件】')
    for (const attachment of input.attachments!) {
      const parts = [`- ${attachment.type}`, ...(attachment.fileName ? [`（文件名：${attachment.fileName}）`] : [])]
      if (attachment.error) parts.push(`（未能接收：${attachment.error}）`)
      lines.push(parts.join(' '))
    }
    lines.push('')
  }
  if (input.focus) {
    lines.push('【当前焦点会话】', `- ${input.focus.title ?? ''}（会话id：${input.focus.sessionId}，项目id：${input.focus.projectId ?? '无'}）`, '')
  }
  lines.push('【候选项目】')
  if (input.candidates.length === 0) {
    lines.push('（没有可选项目）')
  } else {
    for (const { card, continueSession } of input.candidates) {
      lines.push(describeProject(card, continueSession))
    }
  }
  lines.push('', JSON_CONTRACT)
  return lines.join('\n')
}
