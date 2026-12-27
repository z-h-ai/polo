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

/** 选项问句的首行. */
export const ASK_HEADER = '这件事放到哪儿？回个数字就行：'

/** 一个编号选项. */
export function askOptionNew(projectName: string): string {
  return `在「${projectName}」新开一个`
}

export function askOptionContinue(projectName: string, sessionTitle: string): string {
  return `接着「${projectName} › ${sessionTitle}」`
}

/** 问句的末行. */
export const ASK_FOOTER = '也可以直接说项目名。'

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

/** Assemble the numbered ask body: header + numbered options + footer. */
export function buildAskBody(options: string[]): string {
  return [ASK_HEADER, ...options.map((option, index) => `${index + 1}. ${option}`), ASK_FOOTER].join('\n')
}

/** Assemble the numbered recent list body (no footer). */
export function buildListBody(options: string[]): string {
  if (options.length === 0) return LIST_EMPTY
  return [LIST_HEADER, ...options.map((option, index) => `${index + 1}. ${option}`)].join('\n')
}
