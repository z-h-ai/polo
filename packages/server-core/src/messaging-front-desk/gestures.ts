/**
 * POO-514 V6 — the RULE LAYER (规则层先行，不调模型).
 *
 * 高置信手势 (plan verbatim, 同义话按平时说话算):
 *   新开一个 / 换个话题 / 继续刚才那个 / 继续某件事(继续「X」) /
 *   最近聊了什么 / 这是某项目的(这是「X」项目的)
 * plus the project-name EXACT match (项目名精确匹配), the SLASH-COMMAND
 * passthrough verdict and the pending-ask NUMBER answer.
 *
 * Pure functions only — no model, no ports.
 */
import type { FrontDeskAskOption, FrontDeskProjectCard } from './types.ts'

export type FrontDeskGestureKind =
  | 'new-one'
  | 'new-topic'
  | 'continue-last'
  | 'continue-named'
  | 'list-recent'
  | 'switch-project'

export interface FrontDeskGestureMatch {
  kind: FrontDeskGestureKind
  /** switch-project / continue-named: the matched project (name match). */
  projectId?: string
  /** continue-named: the matched title fragment. */
  titleFragment?: string
}

// 口语尾缀 (吧/呗/呢/啊) 与标点在精确手势上一律宽容 (同义话按平时说话算).
const TAIL = '\\s*(?:[吧呗呢啊哈]|的)?\\s*[。.!！?？]*\\s*$'

const GESTURE_PATTERNS: Array<{ kind: FrontDeskGestureKind; pattern: RegExp }> = [
  { kind: 'new-one', pattern: new RegExp(`^\\s*(新开一个|开个新的|新建一个|新开对话|新开一个会话)${TAIL}`) },
  { kind: 'new-topic', pattern: new RegExp(`^\\s*(换个话题|换一个话题|换个新话题)${TAIL}`) },
  { kind: 'continue-last', pattern: new RegExp(`^\\s*(继续刚才那个|接着刚才那个|继续刚才的|回到刚才那个)${TAIL}`) },
  { kind: 'continue-named', pattern: /^\s*继续\s*[「"『]?([^」"』]{1,60}?)」?["』]?\s*(?:的这件事|这件事|的事)?\s*[。.!！?？]*\s*$/ },
  // POO-516 修复轮（P1-10 B4）: the list gesture is ANCHORED — it used to be
  // a bare substring match, so 「帮我整理一下上周和客户聊过什么的要点，发给
  // 我」 (an ordinary request mentioning 聊过什么) was swallowed as a list
  // request. The gesture is the standalone question only.
  { kind: 'list-recent', pattern: new RegExp(`^\\s*(最近聊了什么|最近聊过什么|最近都聊了啥|最近聊过哪些|聊过什么)${TAIL}`) },
]

/** 这是「X」项目的 / 这是X项目的 / 这是X的 — the correction gesture. */
const SWITCH_PROJECT_PATTERN = /^\s*这是\s*[「"『]?([^」"』]{1,80}?)」?["』]?\s*(?:项目)?(?:的这件事|的)?\s*[。.!！?？]*\s*$/

/**
 * R3 P2: whether the text is the EXPLICIT correction PHRASE (这是X项目的).
 * A BARE project name is NOT — it is an ordinary message meaning "now the
 * dashboard" and routes through the front desk like any other text; only the
 * phrase carries the correction intent.
 */
export function isSwitchProjectPhrase(text: string): boolean {
  return SWITCH_PROJECT_PATTERN.test(text)
}

/** Slash commands (/new /bind /status …) belong to the LEGACY chain. */
export function isSlashCommand(text: string): boolean {
  return /^\s*\/\S+/.test(text)
}

/**
 * POO-665 U1: the host's merge-exempt predicate — the text carries a FRONT
 * DESK GESTURE (「新开一个」+「帮我写个周报」 in one merge batch would lose
 * the gesture, so gestures must bypass the window). Matches the gesture
 * patterns or the correction phrase WITHOUT needing project cards (a
 * project-name-only match needs the card list and is NOT exempt — an
 * ordinary message that happens to name a project waits like any text).
 */
export function isFrontDeskGesturePhrase(text: string): boolean {
  for (const { pattern } of GESTURE_PATTERNS) {
    if (pattern.test(text)) return true
  }
  return SWITCH_PROJECT_PATTERN.test(text)
}

function normalize(value: string): string {
  return value.trim().toLowerCase()
}

/**
 * The high-confidence gesture match, or null when the text is an ordinary
 * message. 同义话按平时说话算 — the patterns above are the colloquial set.
 * Project-name gestures resolve the id EXACTLY (项目名精确匹配 — the full
 * name, case/whitespace-normalized); a non-exact name is NOT a gesture and
 * falls to the judge.
 */
export function matchGesture(
  text: string,
  projects: readonly FrontDeskProjectCard[],
): FrontDeskGestureMatch | null {
  for (const { kind, pattern } of GESTURE_PATTERNS) {
    const hit = text.match(pattern)
    if (!hit) continue
    if (kind === 'continue-named') {
      return { kind, titleFragment: hit[1]?.trim() }
    }
    return { kind }
  }
  const switchHit = text.match(SWITCH_PROJECT_PATTERN)
  if (switchHit) {
    const wanted = normalize(switchHit[1] ?? '')
    const project = projects.find(card => normalize(card.name) === wanted)
    return project ? { kind: 'switch-project', projectId: project.projectId } : null
  }
  // 项目名精确匹配: the WHOLE message is exactly one visible project's name.
  const exact = normalize(text)
  const project = projects.find(card => normalize(card.name) === exact)
  return project ? { kind: 'switch-project', projectId: project.projectId } : null
}

/** A bare number reply (1–9) against the ask's option list. */
export function matchNumberReply(
  text: string,
  options: readonly FrontDeskAskOption[],
): FrontDeskAskOption | null {
  const hit = text.trim().match(/^([1-9])\s*[。.!！?？]?$/)
  if (!hit) return null
  const index = Number(hit[1]) - 1
  return options[index] ?? null
}

/**
 * POO-516 修复轮（P1-10 B1）: the ask footer promises 「也可以直接说项目名」
 * — a bare project-name answer to a PENDING ASK resolves to that project's
 * first option (continue when one exists, else new). Without this the bare
 * name fell through to the 项目名精确匹配 correction gesture, which killed
 * the UNRELATED focus session and lost the deferred original request.
 */
export function matchProjectNameReply(
  text: string,
  options: readonly FrontDeskAskOption[],
  cards: readonly FrontDeskProjectCard[],
): FrontDeskAskOption | null {
  const exact = normalize(text)
  const phraseHit = typeof text === 'string' ? text.match(SWITCH_PROJECT_PATTERN) : null
  if (!exact && !phraseHit) return null
  // R2 B6: the correction PHRASE (「这是X项目的」) is an ask ANSWER too — it
  // SELECTS the project; it is not a correction of some unrelated session.
  const wanted = phraseHit ? normalize(phraseHit[1] ?? '') : exact
  const card = cards.find(candidate => normalize(candidate.name) === wanted)
  if (!card) return null
  return options.find(option => option.projectId === card.projectId) ?? null
}
