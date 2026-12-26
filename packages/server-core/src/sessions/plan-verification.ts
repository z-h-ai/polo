/**
 * POO-481 unit U5 — the main-process independent plan verification.
 *
 * When the worker's plan loop reaches an all-done list it parks its turn on
 * `polo_plan_verify {requestId}` (plan §4/§5). The SessionManager's chat loop
 * receives the mapped `plan_verify_request` event and runs THIS module: it
 * assembles the verification material, addresses ONE no-tools LLM query and
 * parses the verdict with the SAME strict rules the worker applies on the
 * other end of the wire (`resolveVerificationOutcome`, moved to
 * `@polo-ai/shared/protocol/plan`).
 *
 * Material (plan §6 核验): the objective, the WHOLE item list, the turn's
 * collected facts (the persisted record's rows PLUS the still-staged rows of
 * the in-flight turn, concatenated by the caller — the request arrives
 * mid-loop, before the turn-end merge), fenced excerpts of the
 * `writtenPaths` files (single file 24 000 chars, 96 000 chars total — the
 * same budget arithmetic the goal verifier uses; files that cannot be read
 * or that the budget cuts short are LISTED, never silently dropped) and the
 * first 2 000 chars of the worker's HELD merged reply, attached to the
 * `polo_plan_verify` request itself (the hold gate keeps the final text off
 * the wire until the verification settles — a transcript read at request
 * time would find the PREVIOUS turn's reply or nothing).
 * File reads ride the SessionManager's fenced evidence reader (the goal
 * host's `inspectEvidenceFile` implementation, extracted so both verifications
 * share ONE fence) — injected here as `inspectFile`.
 *
 * Query (plan §6): `managed.model ?? agent.getModel()`, `temperature: 0`,
 * `outputSchema` pinning the verdict shape, `isolation: 'no-tools'`, and the
 * caller's AbortSignal (cancelProcessing / agent teardown abort; a cancelled
 * or timed-out query answers NOTHING — a cancel is never a verdict, and the
 * worker's abort path owns the turn).
 *
 * Error ruling (plan §3 ①): a failed query, an abnormal query, an
 * unparseable answer or a missing agent surfaces as `{ kind: 'error' }` —
 * the SessionManager answers `ok:false` with the error text and the worker
 * treats the verification as PASSED (写 diag，不卡用户).
 *
 * No SDK imports, no I/O of its own: materials in → verdict decision out,
 * with the two side-effecting capabilities (query, fenced read) injected.
 */
import {
  planItemMarker,
  resolveVerificationOutcome,
  type PlanFact,
  type PlanItem,
  type PlanVerificationOutcome,
} from '@polo-ai/shared/protocol'
import type { LLMQueryOptions, LLMQueryRequest, LLMQueryResult } from '@polo-ai/shared/agent/llm-tool'
import type { CheckBrainRun } from './pre-deliver-check'
import { mapPlanCheckVerdict } from './pre-deliver-check'

// ---------------------------------------------------------------------------
// Bounded budgets (plan §6 — the goal verifier's char budgets, the worker's
// 300s deadline mirrored so the main process never out-waits its customer).
// ---------------------------------------------------------------------------

/** Per-file excerpt budget for one writtenPath (plan §6). */
export const PLAN_VERIFY_MAX_FILE_CHARS = 24_000
/** Total excerpt budget across ALL writtenPaths (plan §6). */
export const PLAN_VERIFY_MAX_TOTAL_CHARS = 96_000
/**
 * The held reply excerpt's budget (plan §6; the worker attaches the first
 * 2 000 chars on the request). One budget, TWO constants — the worker side
 * owns `PLAN_VERIFY_REPLY_EXCERPT_CHARS` (pi-agent-server turn-runtime) and
 * re-caps here for older workers; keep them in step.
 */
export const PLAN_VERIFY_LAST_MESSAGE_CHARS = 2_000
/**
 * Main-process deadline for the verification query. HONEST PREMISE (U5
 * review 建议2): through the Pi channel the query is already bounded by the
 * shared `queryLlm` timeout (`LLM_QUERY_TIMEOUT_MS`, 120s —
 * shared/src/agent/llm-tool.ts) — this 300s
 * janitor can never fire there; the worker's own 300s give-up ALWAYS wins
 * first on that channel. It stays as the belt for OTHER query backends
 * without a built-in bound: when it DOES fire, expiry aborts WITHOUT a
 * response (same discipline as a user cancel — the worker treats the wait as
 * passed and finalizes; a late answer would be dropped on the wire).
 */
export const PLAN_VERIFICATION_TIMEOUT_MS = 300_000

/** The verdict shape the `outputSchema` pins (plan §4 wire contract). */
export interface PlanVerifyVerdict {
  overall: 'passed' | 'failed'
  items: Array<{ id: string; passed: boolean; note?: string }>
  summary: string
}

export const PLAN_VERIFY_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: {
    overall: { type: 'string', enum: ['passed', 'failed'] },
    items: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string' },
          passed: { type: 'boolean' },
          note: { type: 'string' },
        },
        required: ['id', 'passed'],
      },
    },
    summary: { type: 'string' },
  },
  required: ['overall', 'items', 'summary'],
}

/** One fenced file read (the SessionManager's shared evidence-reader shape). */
export type PlanVerifyFencedRead =
  | { ok: true; absolutePath: string; bytes: number; sha256: string; excerpt: string }
  | { ok: false; reason: string }

export interface PlanVerificationInput {
  /** The list's objective (the creating user message, ≤2000 chars). */
  objective: string
  /** The WHOLE current list (plan §6: 全部清单项). */
  items: readonly PlanItem[]
  /** The turn's collected facts — the caller concatenates the persisted record's rows with the still-staged rows of the in-flight turn. */
  facts: readonly PlanFact[]
  /** Written paths — same concatenation, deduped by the caller. Each is read through `inspectFile`. */
  writtenPaths: readonly string[]
  /**
   * The worker's HELD merged reply, first 2 000 chars, attached to the
   * `polo_plan_verify` request (U5 review 必修2). Undefined = the worker did
   * not attach one (older worker, or nothing was held) — the material marks
   * the gap; it NEVER falls back to a session-level transcript read (the
   * transcript holds the PREVIOUS turn's reply at this point, or nothing).
   */
  replyExcerpt?: string
  /** The USER's own words this turn (POO-534：材料＋用户原话). Optional — the material marks the gap when absent. */
  userMessage?: string
  /** `managed.model ?? agent.getModel()` — undefined = backend default. */
  model?: string
  /**
   * POO-534: the 出场② check-brain executor (把关档、有手). Present → it
   * REPLACES the no-tools query; returning undefined (换脑底座 flipped
   * unavailable mid-run) or being absent (无策略 / 无协调器 / 旗标关) →
   * the POO-481 no-tools query below keeps the pre-card behaviour.
   * 裁决 B：a skipped or failed check surfaces as the ERROR ruling (the
   * worker sends the plan-verify-error self-check reminder) — the old
   * fake-`passed` branch is gone, same 口径 as the goal verify.
   */
  runCheckBrain?: (task: string, waitMs: number, signal: AbortSignal) => Promise<CheckBrainRun | undefined>
  /** The worker's ACTUAL waiting deadline (裁决 B: resolved from the same POLO_TURN_RUNTIME_PARAMS env the worker resolves; default = the shipped 300s janitor). */
  checkWaitMs?: number
  /** The agent-native no-tools query (agent.queryLlm) — the FALLBACK executor. */
  queryLlm: (request: LLMQueryRequest, options: LLMQueryOptions) => Promise<LLMQueryResult>
  /** The fenced evidence reader (the goal/plan shared SessionManager fence). */
  inspectFile: (rawPath: string) => Promise<PlanVerifyFencedRead>
  /** The caller's abort signal (cancel / deadline / teardown). */
  signal: AbortSignal
}

/** What one verification run concluded. */
export type PlanVerificationRun =
  | {
      kind: 'verdict'
      /** The RAW parsed verdict (ok:true rides it to the worker). */
      verdict: unknown
      /** The strict-parse resolution — the diag record reads this. */
      outcome: PlanVerificationOutcome
      model?: string
      durationMs: number
    }
  | {
      kind: 'error'
      /** Why the verification could not produce a verdict (machine text). */
      error: string
      phase:
        | 'query_failed'
        | 'abnormal_query'
        | 'unparseable'
        | 'no_query_fn'
      model?: string
      durationMs: number
    }

/** A run before the duration is sealed (the `finish` helper adds it). */
type PlanVerificationRunDraft = DistributiveOmit<PlanVerificationRun, 'durationMs'>
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

// ---------------------------------------------------------------------------
// Material assembly (plan §6 材料) — pure, exported for the unit tests.
// ---------------------------------------------------------------------------

/**
 * The verification prompt: objective, the full list (with the SAME
 * `[x] [~] [ ] [!]` markers the model has seen all along), the collected
 * facts, the fenced file excerpts (single-file 24 000 / total 96 000 char
 * budgets, the goal verifier's arithmetic), the honest gap lists
 * (unreadable / budget-truncated — U5 review 建议3: the verifier must be
 * able to tell "no file written" from "written but unreadable/over budget")
 * and the worker-held reply excerpt (first 2 000 chars; a missing excerpt is
 * NAMED, never replaced by a transcript read). The instructions pin: judge
 * every item id EXACTLY once; an unsupported item is passed=false; overall
 * is 'passed' only when every item passes; answer with ONLY the JSON object.
 */
export function buildPlanVerificationPrompt(material: {
  objective: string
  items: readonly PlanItem[]
  facts: readonly PlanFact[]
  fileExcerpts: ReadonlyArray<{ path: string; excerpt: string; bytes: number; sha256: string }>
  /** Written paths whose fenced read failed (U5 review 建议3). */
  unreadable?: ReadonlyArray<{ path: string; reason: string }>
  /** Written paths the budget cut short or left out entirely (U5 review 建议3). */
  truncated?: readonly string[]
  replyExcerpt?: string
  /** POO-534: the USER's own words this turn (用户原话 — the requirement source). */
  userMessage?: string
}): string {
  const lines: string[] = []
  // POO-534: the executor may be the check brain (把关档、有手) or the
  // POO-481 no-tools query — the header stays executor-agnostic.
  lines.push('You are an independent completion verifier for a task list. Judge from the material below; if you have read-only tools, use them to inspect the original material before judging.')
  lines.push('')
  lines.push('Original objective:')
  lines.push(material.objective || '(none recorded)')
  // POO-534 (plan §3.6): 用户原话 rides the material — the requirement source
  // the verifier judges against, not just the recorded objective.
  lines.push('')
  lines.push('The user\'s own words for this turn:')
  lines.push(material.userMessage !== undefined && material.userMessage.length > 0
    ? Array.from(material.userMessage).slice(0, PLAN_VERIFY_LAST_MESSAGE_CHARS).join('')
    : '(not attached)')
  lines.push('')
  lines.push('Task list (every step must be judged):')
  for (const item of material.items) {
    lines.push(`${item.id} ${planItemMarker(item.status)} ${item.content}`)
  }
  lines.push('')
  if (material.facts.length > 0) {
    lines.push('Server-recorded execution facts (bounded summaries of the tools this turn actually ran):')
    for (const fact of material.facts) {
      const parts = [`#${fact.seq} ${fact.toolName}`]
      if (fact.inputSummary) parts.push(`in: ${fact.inputSummary}`)
      if (fact.resultSummary) parts.push(`out: ${fact.resultSummary}`)
      if (fact.isError) parts.push('(errored)')
      lines.push(`- ${parts.join(' | ')}`)
    }
  } else {
    lines.push('Server-recorded execution facts: (none recorded this turn)')
  }
  lines.push('')
  if (material.fileExcerpts.length > 0) {
    lines.push(`Files the turn wrote (fenced excerpts; exactly ${material.fileExcerpts.length} shown):`)
    for (const file of material.fileExcerpts) {
      lines.push(`[file] ${file.path} (${file.bytes} bytes, sha256 ${file.sha256.slice(0, 16)}…):`)
      lines.push(file.excerpt)
    }
  } else {
    lines.push('Files the turn wrote: (none readable — judge without file material)')
  }
  // U5 review 建议3: the gap lists are part of the material — "written but
  // unreadable" and "written but over budget" must be distinguishable from
  // "never wrote a file" (the strict unsupported-step rule would otherwise
  // read a failed READ as a failed STEP with no counter-evidence).
  if ((material.unreadable?.length ?? 0) > 0) {
    lines.push(`Files the turn wrote that could NOT be read (${material.unreadable!.length} — no content shown):`)
    for (const file of material.unreadable!) {
      lines.push(`- ${file.path} (${file.reason})`)
    }
  }
  if ((material.truncated?.length ?? 0) > 0) {
    lines.push(`Files whose excerpt was cut short or left out by the material budget: ${material.truncated!.join(', ')}`)
  }
  lines.push('')
  lines.push('The assistant\'s final reply for this turn (first 2000 chars, attached by the worker):')
  // U5 review P3 (码点安全截断, the POO-480 precedent): cut on CODE POINTS —
  // a UTF-16 slice can split a surrogate pair and end the material on a
  // lone surrogate. Same arithmetic as the worker side (turn-runtime's
  // heldReplyExcerpt), mirrored here for an older/longer worker payload.
  lines.push(material.replyExcerpt !== undefined && material.replyExcerpt.length > 0
    ? Array.from(material.replyExcerpt).slice(0, PLAN_VERIFY_LAST_MESSAGE_CHARS).join('')
    : '(not attached — the worker did not include the reply excerpt for this request; judge without it)')
  lines.push('')
  lines.push('Answer with ONLY a JSON object, no prose, matching:')
  lines.push('{"overall":"passed"|"failed","items":[{"id":"<exact list id>","passed":true|false,"note":"<short reason>"}],"summary":"<one paragraph verdict>"}')
  lines.push('Rules: judge every list id EXACTLY once by judging it strictly against the material; an unsupported or partially-supported step is passed=false; overall is "passed" only when every step passes; a step the material says nothing about is passed=false; never invent ids.')
  return lines.join('\n')
}

/** What the fenced walk collected — successes AND the honest gap lists (U5 review 建议3). */
export interface CollectedPlanFileMaterial {
  /** The successful fenced excerpts (budget-cut to the 24k/96k arithmetic). */
  excerpts: Array<{ path: string; excerpt: string; bytes: number; sha256: string }>
  /** Written paths whose fenced read FAILED, with the reader's reason — listed so "wrote but unreadable" is distinguishable from "never wrote". */
  unreadable: Array<{ path: string; reason: string }>
  /** Written paths the budget cut short (partial excerpt) or left out entirely (budget exhausted before the read). */
  truncated: string[]
}

/**
 * Read the writtenPaths through the injected fence with the SAME budget
 * arithmetic the goal verifier uses: per file `min(24 000, remaining)`
 * chars, 96 000 chars total. An unreadable file and a budget-cut or
 * budget-skipped file are LISTED (U5 review 建议3) instead of silently
 * dropped — the verification continues (the ruling treats a failed query
 * leniently, and a missing excerpt is material absence, not a verdict), but
 * the verifier sees exactly which paths have no / partial content.
 */
export async function collectPlanFileExcerpts(
  writtenPaths: readonly string[],
  inspectFile: PlanVerificationInput['inspectFile'],
): Promise<CollectedPlanFileMaterial> {
  const excerpts: CollectedPlanFileMaterial['excerpts'] = []
  const unreadable: CollectedPlanFileMaterial['unreadable'] = []
  const truncated: string[] = []
  let totalChars = 0
  for (const rawPath of writtenPaths) {
    if (totalChars >= PLAN_VERIFY_MAX_TOTAL_CHARS) {
      // The budget ran out before this path could even be read — list it
      // (and every later one) rather than dropping it silently.
      truncated.push(rawPath)
      continue
    }
    const inspected = await inspectFile(rawPath)
    if (!inspected.ok) {
      unreadable.push({ path: rawPath, reason: inspected.reason })
      continue
    }
    const budget = Math.max(0, Math.min(PLAN_VERIFY_MAX_FILE_CHARS, PLAN_VERIFY_MAX_TOTAL_CHARS - totalChars))
    if (budget === 0) {
      truncated.push(inspected.absolutePath)
      continue
    }
    const excerpt = inspected.excerpt.slice(0, budget)
    // U5 review P3 (围栏截断入 truncated): the FENCE itself cuts at its own
    // per-file char budget (the SessionManager evidence reader's
    // 24 000-char slice) BEFORE this walk sees the text — a 60 000-char
    // file ARRIVES as a 24 000-char excerpt and the slice above never
    // shortens it, so the old char-length comparison missed that cut.
    // Compare in the BYTE domain instead (the reader reports the full file
    // size): a valid-UTF-8 excerpt re-encodes to fewer bytes than the file
    // holds exactly when content was cut — whichever layer did it.
    if (new TextEncoder().encode(excerpt).length < inspected.bytes) truncated.push(inspected.absolutePath)
    totalChars += excerpt.length
    excerpts.push({ path: inspected.absolutePath, excerpt, bytes: inspected.bytes, sha256: inspected.sha256 })
  }
  return { excerpts, unreadable, truncated }
}

/**
 * Tolerant JSON extraction for the verdict answer: the fenced code block
 * shape is tolerated, nothing else (the goal verifier's rule).
 */
export function parsePlanVerdictText(text: string | undefined): unknown {
  if (!text) return undefined
  const trimmed = text.trim()
  const jsonText = trimmed.startsWith('```')
    ? trimmed.replace(/^```[a-zA-Z0-9]*\s*/, '').replace(/```\s*$/, '')
    : trimmed
  try {
    return JSON.parse(jsonText)
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// The run (query + parse). The caller (SessionManager) owns the controller,
// the deadline, the response and the diag record.
// ---------------------------------------------------------------------------

export async function runPlanVerification(input: PlanVerificationInput): Promise<PlanVerificationRun> {
  const startedAt = performance.now()
  const finish = (run: PlanVerificationRunDraft): PlanVerificationRun =>
    ({ ...run, durationMs: Math.round(performance.now() - startedAt) })

  if (input.signal.aborted) {
    // The caller never even starts a run on an aborted signal; this branch
    // keeps the contract honest should one race in.
    return finish({ kind: 'error', error: 'plan verification was cancelled', phase: 'query_failed', ...(input.model ? { model: input.model } : {}) })
  }

  const collected = await collectPlanFileExcerpts(input.writtenPaths, input.inspectFile)
  const prompt = buildPlanVerificationPrompt({
    objective: input.objective,
    items: input.items,
    facts: input.facts,
    fileExcerpts: collected.excerpts,
    unreadable: collected.unreadable,
    truncated: collected.truncated,
    replyExcerpt: input.replyExcerpt,
    ...(input.userMessage !== undefined ? { userMessage: input.userMessage } : {}),
  })

  // ------------------------------------------------------------------
  // POO-534 (plan §3.6): the 出场② check brain REPLACES the no-tools
  // query when the SessionManager supplied the executor (把关档、有手 —
  // 材料 unchanged, 用户原话 added). Its verdict is mapped back to the
  // SAME `{overall, items, summary}` shape — the wire contract with the
  // worker is unchanged (the worker re-runs the strict
  // resolveVerificationOutcome parse). 换脑底座不可用 → the POO-481
  // no-tools query below keeps the pre-card behaviour.
  // ------------------------------------------------------------------
  if (input.runCheckBrain) {
    // 裁决 B: the wait deadline is the caller-resolved worker value (same
    // POLO_TURN_RUNTIME_PARAMS env; default = the shipped janitor); the
    // orchestration takes min(preDeliverCheckRunMs, waitMs − 60_000) from it.
    const run = await input.runCheckBrain(prompt, input.checkWaitMs ?? PLAN_VERIFICATION_TIMEOUT_MS, input.signal)
    if (run === undefined) {
      // The executor declined mid-run (policy resync / teardown) — the
      // POO-481 no-tools query keeps the pre-card behaviour (建议 15: an
      // explicit fallback instead of the old hard cast).
      return runPlanVerification({ ...input, runCheckBrain: undefined })
    }
    // 裁决 B：skip 与 error 同一口径——都走 error ruling（worker 发
    // plan-verify-error 自查提醒），不再伪造全过 verdict（与目标核验的
    // 「跳过即拒绝」取齐；FR-18 的「这次没核」只进内部记录）。
    if (run.kind === 'skipped') {
      return finish({
        kind: 'error',
        error: `plan verification skipped (${run.skip}): ${run.message}`,
        phase: 'query_failed',
        ...(input.model ? { model: input.model } : {}),
      })
    }
    if (run.kind === 'error') {
      return finish({
        kind: 'error',
        error: run.error,
        phase: 'query_failed',
        ...(input.model ? { model: input.model } : {}),
      })
    }
    // The verdict was already mapped+validated by the SessionManager mapper
    // (建议 8) — runPlanVerification re-runs the strict outcome resolution.
    const mapped = mapPlanCheckVerdict(run.verdict) ?? (run.verdict as { overall?: unknown })
    if (!mapped || (mapped as Record<string, unknown>).overall !== 'passed' && (mapped as Record<string, unknown>).overall !== 'failed') {
      return finish({
        kind: 'error',
        error: 'plan verification answer was not the required JSON verdict',
        phase: 'unparseable',
        ...(input.model ? { model: input.model } : {}),
      })
    }
    return finish({
      kind: 'verdict',
      verdict: mapped,
      outcome: resolveVerificationOutcome(mapped as { overall: string; items: Array<{ id: string; passed: boolean }> }, input.items),
      ...(input.model ? { model: input.model } : {}),
    })
  }

  let result: LLMQueryResult
  try {
    result = await input.queryLlm(
      {
        prompt,
        systemPrompt: 'You are a strict, independent completion verifier. Respond with ONLY the requested JSON object.',
        ...(input.model ? { model: input.model } : {}),
        temperature: 0,
        outputSchema: PLAN_VERIFY_OUTPUT_SCHEMA,
      },
      { signal: input.signal, isolation: 'no-tools' },
    )
  } catch (error) {
    return finish({
      kind: 'error',
      error: `plan verification query failed: ${error instanceof Error ? error.message : String(error)}`,
      phase: 'query_failed',
      ...(input.model ? { model: input.model } : {}),
    })
  }

  // FAIL-CLOSED on a non-success query (the goal verifier's attempt-6
  // counterexample): a salvageable "passed" JSON inside an abnormal query is
  // never a completion — the warning names why the query did not finish.
  if (result.warning) {
    return finish({
      kind: 'error',
      error: `plan verification query did not complete successfully: ${result.warning}`,
      phase: 'abnormal_query',
      ...(input.model ? { model: input.model } : {}),
    })
  }

  const verdict = parsePlanVerdictText(result.text)
  if (verdict === undefined) {
    return finish({
      kind: 'error',
      error: 'plan verification answer was not the required JSON verdict',
      phase: 'unparseable',
      ...(input.model ? { model: input.model } : {}),
    })
  }

  return finish({
    kind: 'verdict',
    verdict,
    outcome: resolveVerificationOutcome(verdict, input.items),
    ...(input.model ? { model: input.model } : {}),
  })
}
