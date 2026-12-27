/**
 * POO-514 V6 — the judge: quick (mini, thinking off, 8s, threshold 0.75) →
 * escalate (default model default tier, 25s) → still insufficient = ask.
 *
 * 快判失败（超时/无连接/报错）直接 ask 不升级.
 *
 * Every model answer goes through SERVER-SIDE VALIDATION: the projectId must
 * be in the candidate set, the sessionId must belong to that project — an
 * invalid id demotes the result to low confidence (不合法按低把握).
 */
import { type ThinkingLevel } from '@polo-ai/shared/agent/thinking-levels'
import { buildJudgePrompt, type JudgePromptInput } from './prompts.ts'
import type { FrontDeskCompletePort, JudgeCandidates, JudgeResult } from './types.ts'

/** 快判/升级预算 (plan verbatim). */
export const FRONT_DESK_QUICK_TIMEOUT_MS = 8_000
export const FRONT_DESK_ESCALATED_TIMEOUT_MS = 25_000
/** The confidence below which the result counts as insufficient. */
export const FRONT_DESK_CONFIDENCE_THRESHOLD = 0.75
/**
 * POO-516 修复轮（P1-4）: the escalated tier's thinking level. The V6 header
 * already promised 「default model default tier」 — in reality BOTH tiers ran
 * the mini model with thinking off (runMiniCompletion hardwired both). The
 * 25s window pairs with 'high': deep enough to disambiguate, shallow enough
 * to answer inside the budget (NOT 'max' — that saturates past 25s).
 */
export const FRONT_DESK_ESCALATED_THINKING_LEVEL: ThinkingLevel = 'high'

/** R2 B5 (ROUTE-10): per-call detail — tier, duration, verdict, failure reason. */
export interface JudgeCallDetail {
  tier: 'quick' | 'escalated'
  ms: number
  ok: boolean
  reason?: 'timeout' | 'error'
}

export type JudgeVerdict =
  | { outcome: 'routed'; result: JudgeResult; calls: Array<'quick' | 'escalated'>; callDetails: JudgeCallDetail[] }
  | { outcome: 'insufficient'; result: JudgeResult | null; calls: Array<'quick' | 'escalated'>; callDetails: JudgeCallDetail[] }
  | { outcome: 'failed'; reason: 'timeout' | 'no_connection' | 'error'; calls: Array<'quick' | 'escalated'>; callDetails: JudgeCallDetail[] }

function parseJudgeJson(raw: string): JudgeResult | null {
  const jsonText = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const candidate = parsed as Record<string, unknown>
  const confidence = typeof candidate['confidence'] === 'number'
    && Number.isFinite(candidate['confidence'])
    ? Math.min(1, Math.max(0, candidate['confidence']))
    : 0
  return {
    gesture: typeof candidate['gesture'] === 'string' ? candidate['gesture'] : 'none',
    ...(typeof candidate['projectId'] === 'string' ? { projectId: candidate['projectId'] } : {}),
    ...(candidate['mode'] === 'new' || candidate['mode'] === 'continue' ? { mode: candidate['mode'] } : {}),
    ...(typeof candidate['sessionId'] === 'string' ? { sessionId: candidate['sessionId'] } : {}),
    ...(candidate['sameThread'] === true ? { sameThread: true } : {}),
    confidence,
  }
}

/**
 * SERVER-SIDE VALIDATION: an id outside the candidate set (or a session
 * that does not belong to the chosen project) demotes the result to low
 * confidence — 不合法按低把握.
 */
export function validateJudgeResult(result: JudgeResult, candidates: JudgeCandidates): JudgeResult {
  const validated: JudgeResult = { ...result }
  if (validated.projectId !== undefined && !candidates.projectIds.has(validated.projectId)) {
    validated.projectId = undefined
    validated.confidence = Math.min(validated.confidence, FRONT_DESK_CONFIDENCE_THRESHOLD - 0.01)
  }
  if (validated.sessionId !== undefined) {
    const owner = candidates.sessionProjects.get(validated.sessionId)
    if (!owner) {
      validated.sessionId = undefined
      validated.confidence = Math.min(validated.confidence, FRONT_DESK_CONFIDENCE_THRESHOLD - 0.01)
    } else {
      if (validated.projectId !== undefined && owner !== validated.projectId) {
        // The session belongs to ANOTHER project — trust the session's owner.
        validated.projectId = owner
        validated.confidence = Math.min(validated.confidence, FRONT_DESK_CONFIDENCE_THRESHOLD - 0.01)
      }
      // POO-516 修复轮（P1-10 B8）: a VALID session id IS a continue verdict
      // — the model just omitted the mode field. Ignoring the session and
      // falling back to a NEW session in the default project silently
      // abandoned the thread the user was asking about.
      if (validated.mode === undefined) {
        validated.mode = 'continue'
      }
    }
  }
  return validated
}

async function completeWithTimeout(
  complete: FrontDeskCompletePort,
  prompt: string,
  tier: 'quick' | 'escalated',
  timeoutMs: number,
): Promise<{ ok: true; raw: string; ms: number } | { ok: false; reason: 'timeout' | 'error'; ms: number }> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const startedAtMs = Date.now()
  try {
    const raw = await Promise.race([
      complete.complete({ prompt, tier }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('judge timeout')), timeoutMs)
      }),
    ])
    return typeof raw === 'string' && raw.trim()
      ? { ok: true, raw, ms: Date.now() - startedAtMs }
      : { ok: false, reason: 'error', ms: Date.now() - startedAtMs }
  } catch (err) {
    // POO-516 修复轮（P1-10 B7）: the tier budget expiring is a TIMEOUT, not
    // an error — the decision log used to mislabel it forever.
    return {
      ok: false,
      reason: err instanceof Error && err.message === 'judge timeout' ? 'timeout' : 'error',
      ms: Date.now() - startedAtMs,
    }
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** R2 B5 (ROUTE-10): the detail entry for one tier call. */
function callDetail(tier: 'quick' | 'escalated', call: { ok: boolean; reason?: 'timeout' | 'error'; ms: number }): JudgeCallDetail {
  return {
    tier,
    ms: call.ms,
    ok: call.ok,
    ...(!call.ok && call.reason !== undefined ? { reason: call.reason } : {}),
  }
}

/**
 * The two-tier judge. `noConnection` short-circuits BOTH tiers straight to
 * ask (快判失败直接问不升级 — a missing connection can never recover within
 * the same message).
 */
export async function runJudge(input: {
  complete: FrontDeskCompletePort
  promptInput: JudgePromptInput
  candidates: JudgeCandidates
  /** false = the runtime has no usable connection at all. */
  hasConnection?: boolean
}): Promise<JudgeVerdict> {
  const calls: Array<'quick' | 'escalated'> = []
  const callDetails: JudgeCallDetail[] = []
  if (input.hasConnection === false) {
    return { outcome: 'failed', reason: 'no_connection', calls, callDetails }
  }
  const prompt = buildJudgePrompt(input.promptInput)

  calls.push('quick')
  const quick = await completeWithTimeout(input.complete, prompt, 'quick', FRONT_DESK_QUICK_TIMEOUT_MS)
  callDetails.push(callDetail('quick', quick))
  if (!quick.ok) {
    // 快判失败（超时/报错）→ 直接 ask，不升级.
    return { outcome: 'failed', reason: quick.reason, calls, callDetails }
  }
  const quickParsed = parseJudgeJson(quick.raw)
  if (!quickParsed) {
    return { outcome: 'failed', reason: 'error', calls, callDetails }
  }
  const quickValidated = validateJudgeResult(quickParsed, input.candidates)
  if (quickValidated.confidence >= FRONT_DESK_CONFIDENCE_THRESHOLD) {
    return { outcome: 'routed', result: quickValidated, calls, callDetails }
  }

  // 升级: default model, default tier, 25s.
  calls.push('escalated')
  const escalated = await completeWithTimeout(input.complete, prompt, 'escalated', FRONT_DESK_ESCALATED_TIMEOUT_MS)
  callDetails.push(callDetail('escalated', escalated))
  if (!escalated.ok) {
    return { outcome: 'insufficient', result: quickValidated, calls, callDetails }
  }
  const escalatedParsed = parseJudgeJson(escalated.raw)
  if (!escalatedParsed) {
    return { outcome: 'insufficient', result: quickValidated, calls, callDetails }
  }
  const escalatedValidated = validateJudgeResult(escalatedParsed, input.candidates)
  if (escalatedValidated.confidence >= FRONT_DESK_CONFIDENCE_THRESHOLD) {
    return { outcome: 'routed', result: escalatedValidated, calls, callDetails }
  }
  return { outcome: 'insufficient', result: escalatedValidated, calls, callDetails }
}
