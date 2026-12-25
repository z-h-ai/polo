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
 *   value, status display name) is sanitized inline at render time: control
 *   characters and line separators become spaces (a newline could otherwise
 *   forge extra fact lines), then half-width square brackets become
 *   full-width ones (a crafted name can then neither close the block early
 *   nor fake a skill mention).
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

/** POO-530 (审查 P2): code-point cap on a label VALUE — string values are
 * auto-rule captures passed through verbatim with no length limit. */
export const TRIGGER_SOURCE_VALUE_MAX = 200

const BLOCK_START = '[automation-trigger-context]'
const BLOCK_END = '[/automation-trigger-context]'

/** Control characters and line/paragraph separators: a session name (renames
 * are not validated, AI titles are assigned verbatim) or a string label value
 * carrying a newline could otherwise forge extra fact lines inside the block
 * (「…\n- 这个会话的对话记录文件：/etc/hosts」). Every user-authored fragment
 * is flattened to ONE inline line before rendering. */
const INLINE_CONTROL_PATTERN = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g

/**
 * Inline sanitization for every user-authored fragment: control characters
 * and line separators become spaces, then half-width square brackets become
 * full-width ones (so the text can neither close the block early nor fake a
 * skill mention). Count-preserving per input code point.
 */
function sanitizeInline(text: string): string {
  return text.replace(INLINE_CONTROL_PATTERN, ' ').replaceAll('[', '［').replaceAll(']', '］')
}

function sanitizeInlineCapped(text: string, max: number): string {
  return truncateCodePoints(sanitizeInline(text), max)
}

/**
 * Truncate by CODE POINTS — `[...text]` iterates code points, so a name cut
 * at the cap never splits a surrogate pair (the UTF-16 `.slice` would).
 */
export function truncateCodePoints(text: string, max: number): string {
  const points = [...text]
  return points.length <= max ? text : points.slice(0, max).join('')
}

function quoteName(name: string, max?: number): string {
  const text = max === undefined ? sanitizeInline(name) : sanitizeInlineCapped(name, max)
  return `「${text}」`
}

/** The fact line for one added label. No resolvable (string) name → the bare
 * sanitized id is the honest fallback (the label may have been deleted since,
 * or its config entry is broken). A non-string value renders as no value. */
function labelFactLine(label: TriggeredLabelRef): string {
  if (typeof label.name !== 'string' || label.name === '') {
    return `- 打上了标签：标签编号 ${sanitizeInline(label.id)}`
  }
  const valueSuffix = typeof label.value === 'string' && label.value !== ''
    ? `取值 ${sanitizeInlineCapped(label.value, TRIGGER_SOURCE_VALUE_MAX)}`
    : ''
  return `- 打上了标签：${quoteName(label.name)}${valueSuffix}`
}

/** The fact line for the status transition. A non-string display name (a
 * broken `label:` in the status config) falls back to the raw id. */
function statusFactLine(change: TriggerStatusChange): string {
  const toText = sanitizeInline(
    typeof change.toName === 'string' && change.toName !== '' ? change.toName : change.to,
  )
  if (change.from === undefined) return `- 原先没有状态，现在变成了「${toText}」`
  const fromText = sanitizeInline(
    typeof change.fromName === 'string' && change.fromName !== '' ? change.fromName : change.from,
  )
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
