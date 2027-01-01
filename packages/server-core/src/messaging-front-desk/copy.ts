/**
 * POO-514 V6 — the front desk's FIXED platform-side copy.
 *
 * 裁决 4: 服务端固定回复只做 zh-Hans — these literals NEVER ride the seven
 * locales; they are sent verbatim to the platform (not i18n keys).
 */

/** 来源行: `{项目名} › {会话标题}`. */
export function sourceLineText(projectName: string, sessionTitle: string): string {
  return `${projectName} › ${sessionTitle}`
}

/** 一个编号选项（最近聊了什么 的列表仍用「接着…」行）. */
export function askOptionContinue(projectName: string, sessionTitle: string): string {
  return `接着「${projectName} › ${sessionTitle}」`
}

/** 列表的首行（最近聊了什么）. */
export const LIST_HEADER = '最近聊过这些，回数字就能接着聊：'

/** 列表为空. */
export const LIST_EMPTY = '最近还没有聊过的会话。'

/** 纠正的确认（发给用户）. */
export function correctedAck(projectName: string): string {
  return `好，转到「${projectName}」去做。`
}

/** 原会话里的迁移通知. */
export function movedNotice(projectName: string, newTitle: string): string {
  return `已转到 ${projectName} › ${newTitle}`
}

/** 解除钉住的确认（钉住手势经前台时的话术兜底；解除动作本身在网关层）. */
export const UNPIN_ACK = '好，这个聊天软件不再固定在刚才那个会话上。'

/**
 * POO-516 修复轮（P1-10 B3）: the LIST pick's confirmation. A list ask
 * carries no deferred original text — the pick only moves the conversation
 * focus, so without an ack the user gets silence.
 */
export function continuePickAck(sessionTitle: string): string {
  return sessionTitle ? `好，接着「${sessionTitle}」聊。` : '好，就聊这个。'
}

/** Assemble the numbered recent list body (no footer). */
export function buildListBody(options: string[]): string {
  if (options.length === 0) return LIST_EMPTY
  return [LIST_HEADER, ...options.map((option, index) => `${index + 1}. ${option}`)].join('\n')
}

/**
 * POO-665 — the landing-text composer (the gateway's inbound-enrich holds a
 * same-semantics twin; the dependency direction forbids a runtime import).
 * `[quoteLine, text, ...attachmentNotes].filter(非空).join('\n')` — the
 * quote-forward line first, the user's own words, the model notes last.
 * Both implementations are pinned to the SAME samples (attachment-copy.test
 * on the gateway side; prompts.test here).
 */
export function composeLandingText(input: {
  text?: string
  quoteLine?: string
  attachmentNotes?: string[]
}): string {
  return [input.quoteLine, input.text, ...(input.attachmentNotes ?? [])]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join('\n')
}
