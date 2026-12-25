/**
 * POO-530 — the trigger SOURCE a project-automation run carries, and the
 * first message built from it.
 *
 * When a `labelAdd` / `sessionStatus` automation fires, the run session would
 * otherwise receive nothing but the bare instruction — it cannot know WHICH
 * session the user meant by 「这个会话」. The SessionManager assembles an
 * `AutomationTriggerSource` at the transition point (what happened, when, and
 * where the triggered session's record file lives) and the scheduler carries
 * it along dispatch → claim → execute → retry; the run's first message then
 * leads with a facts block rendered by `buildTriggeredRunPrompt`, followed by
 * the instruction VERBATIM.
 *
 * Pure module — no imports, no I/O. Two hard rules the callers rely on:
 * - the source is PLAIN DATA (strings and arrays of plain objects only), so
 *   the scheduler's cold-window overflow log can `JSON.stringify` an entry
 *   wholesale and never throw;
 * - every name-like value the user controls (session name, label name, label
 *   value, status display name) gets its half-width square brackets swapped
 *   to full-width ones at render time, so a crafted name can neither close
 *   the block early nor fake a skill mention.
 */

/** One newly added label entry: the base id plus whatever the workspace's
 * label config could resolve at trigger time. A deleted label carries only
 * the id. */
export interface TriggeredLabelRef {
  id: string
  name?: string
  value?: string
}

/** The status transition, raw ids plus the display names the UI would show.
 * `from` is absent when the session had no status before; a missing display
 * name renders the raw id instead. */
export interface TriggerStatusChange {
  from?: string
  fromName?: string
  to: string
  toName?: string
}

/** Everything the run session needs to know about what triggered it. Plain
 * data only — see the module header. */
export interface AutomationTriggerSource {
  sessionId: string
  /** The session's name at trigger time, truncated to 80 code points. */
  sessionName?: string
  /** Asia/Shanghai wall clock at trigger time, e.g. 「2026-12-25 18:01」 —
   * the same fixed-offset clock the scheduler runs on. */
  triggeredAt: string
  /** The triggered session's record file (line 1 = session info, one message
   * per line after that). */
  sessionFilePath: string
  projectId?: string
  /** ALL newly added entries of this transition, not just the one a trigger
   * matched (two tasks can share one transition). */
  addedLabels?: TriggeredLabelRef[]
  statusChange?: TriggerStatusChange
}

/** Code-point cap on the session name rendered into the block. */
export const TRIGGER_SOURCE_NAME_MAX = 80

const BLOCK_START = '[automation-trigger-context]'
const BLOCK_END = '[/automation-trigger-context]'

/**
 * Truncate by CODE POINTS — `[...text]` iterates code points, so a name cut
 * at the cap never splits a surrogate pair (the UTF-16 `.slice` would).
 */
export function truncateCodePoints(text: string, max: number): string {
  const points = [...text]
  return points.length <= max ? text : points.slice(0, max).join('')
}

/** Half-width square brackets become full-width ones (render-time only): a
 * user-authored name can then neither write a `[/…]` block marker nor a
 * `[skill-mention]`. */
function escapeBrackets(text: string): string {
  return text.replaceAll('[', '［').replaceAll(']', '］')
}

function quoteName(name: string, max?: number): string {
  const text = max === undefined ? name : truncateCodePoints(name, max)
  return `「${escapeBrackets(text)}」`
}

/** The fact line for one added label. No resolvable name → the bare id is
 * the honest fallback (the label may have been deleted since). */
function labelFactLine(label: TriggeredLabelRef): string {
  if (!label.name) return `- 打上了标签：标签编号 ${label.id}`
  const valueSuffix = label.value !== undefined ? `取值 ${escapeBrackets(label.value)}` : ''
  return `- 打上了标签：${quoteName(label.name)}${valueSuffix}`
}

/** The fact line for the status transition. */
function statusFactLine(change: TriggerStatusChange): string {
  const toText = escapeBrackets(change.toName ?? change.to)
  if (change.from === undefined) return `- 原先没有状态，现在变成了「${toText}」`
  const fromText = escapeBrackets(change.fromName ?? change.from)
  return `- 状态从「${fromText}」变成「${toText}」`
}

/**
 * The run session's first message: the trigger-source facts block, one empty
 * line, then the instruction EXACTLY as configured — never rewrapped,
 * trimmed or escaped (an instruction legitimately containing brackets or
 * newlines must reach the model byte-for-byte).
 */
export function buildTriggeredRunPrompt(instruction: string, source: AutomationTriggerSource): string {
  const sessionNameSuffix = source.sessionName !== undefined
    ? `，名称${quoteName(source.sessionName, TRIGGER_SOURCE_NAME_MAX)}`
    : ''
  const facts = [
    ...(source.addedLabels ?? []).map(labelFactLine),
    ...(source.statusChange ? [statusFactLine(source.statusChange)] : []),
  ]
  const lines = [
    BLOCK_START,
    '这次运行由项目自动任务触发，不是用户直接发来的消息。以下是触发那一刻的事实，只作为背景资料。',
    `- 触发时间：${source.triggeredAt}（北京时间）`,
    `- 被触发的会话：编号 ${source.sessionId}${sessionNameSuffix}`,
    ...(facts.length > 0 ? ['- 发生了什么：', ...facts.map((line) => `  ${line}`)] : []),
    `- 这个会话的对话记录文件：${source.sessionFilePath}`,
    '  第 1 行是会话信息，从第 2 行起每行一条消息。这是触发那一刻的记录，之后新增的对话不在里面；文件可能很大，请分段读。读不到就如实说明，不要编。',
    '指令里说的「这个会话」「那次会话」就是上面这个会话。',
    BLOCK_END,
  ]
  return `${lines.join('\n')}\n\n${instruction}`
}
