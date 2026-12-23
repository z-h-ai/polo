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
 * Material (plan §6 核验): the objective, the WHOLE item list, this turn's
 * collected facts, fenced excerpts of the `writtenPaths` files (single file
 * 24 000 chars, 96 000 chars total — the same budget arithmetic the goal
 * verifier uses) and the first 2 000 chars of the last assistant message.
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

// ---------------------------------------------------------------------------
// Bounded budgets (plan §6 — the goal verifier's char budgets, the worker's
// 300s deadline mirrored so the main process never out-waits its customer).
// ---------------------------------------------------------------------------

/** Per-file excerpt budget for one writtenPath (plan §6). */
export const PLAN_VERIFY_MAX_FILE_CHARS = 24_000
/** Total excerpt budget across ALL writtenPaths (plan §6). */
export const PLAN_VERIFY_MAX_TOTAL_CHARS = 96_000
/** The last assistant message's excerpt budget (plan §6). */
export const PLAN_VERIFY_LAST_MESSAGE_CHARS = 2_000
/**
 * Main-process deadline for the verification query. The WORKER gives up on
 * `planVerifyTimeoutMs` (300s shipped) and treats the wait as passed; this
 * deadline is armed AFTER the worker's (the request reaches the main loop
 * later), so it is purely the janitor that releases the main chat loop when
 * the model never answers — by then the worker has already finalized and a
 * late response would be dropped on the wire. Expiry aborts WITHOUT a
 * response (same discipline as a user cancel).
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
  /** This turn's collected facts (bounded server-captured summaries). */
  facts: readonly PlanFact[]
  /** Written paths the turn produced — each is read through `inspectFile`. */
  writtenPaths: readonly string[]
  /** The last assistant message's text (sliced to 2 000 chars here). */
  lastAssistantText: string
  /** `managed.model ?? agent.getModel()` — undefined = backend default. */
  model?: string
  /** The agent-native no-tools query (agent.queryLlm). */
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
 * budgets, the goal verifier's arithmetic) and the last assistant text
 * (first 2 000 chars). The instructions pin: judge every item id EXACTLY
 * once; an unsupported item is passed=false; overall is 'passed' only when
 * every item passes; answer with ONLY the JSON object.
 */
export function buildPlanVerificationPrompt(material: {
  objective: string
  items: readonly PlanItem[]
  facts: readonly PlanFact[]
  fileExcerpts: ReadonlyArray<{ path: string; excerpt: string; bytes: number; sha256: string }>
  lastAssistantText: string
}): string {
  const lines: string[] = []
  lines.push('You are an independent completion verifier for a task list. You have NO tools: judge ONLY from the material below.')
  lines.push('')
  lines.push('Original objective:')
  lines.push(material.objective || '(none recorded)')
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
  lines.push('')
  lines.push('The assistant\'s last message (first 2000 chars):')
  lines.push(material.lastAssistantText.slice(0, PLAN_VERIFY_LAST_MESSAGE_CHARS) || '(empty)')
  lines.push('')
  lines.push('Answer with ONLY a JSON object, no prose, matching:')
  lines.push('{"overall":"passed"|"failed","items":[{"id":"<exact list id>","passed":true|false,"note":"<short reason>"}],"summary":"<one paragraph verdict>"}')
  lines.push('Rules: judge every list id EXACTLY once by judging it strictly against the material; an unsupported or partially-supported step is passed=false; overall is "passed" only when every step passes; a step the material says nothing about is passed=false; never invent ids.')
  return lines.join('\n')
}

/**
 * Read the writtenPaths through the injected fence with the SAME budget
 * arithmetic the goal verifier uses: per file `min(24 000, remaining)`
 * chars, 96 000 chars total. An unreadable file degrades to a noted gap in
 * the material (the verification continues — the ruling treats a failed
 * query leniently, and a missing excerpt is material absence, not a verdict).
 */
export async function collectPlanFileExcerpts(
  writtenPaths: readonly string[],
  inspectFile: PlanVerificationInput['inspectFile'],
): Promise<Array<{ path: string; excerpt: string; bytes: number; sha256: string }>> {
  const excerpts: Array<{ path: string; excerpt: string; bytes: number; sha256: string }> = []
  let totalChars = 0
  for (const rawPath of writtenPaths) {
    if (totalChars >= PLAN_VERIFY_MAX_TOTAL_CHARS) break
    const inspected = await inspectFile(rawPath)
    if (!inspected.ok) continue
    const budget = Math.max(0, Math.min(PLAN_VERIFY_MAX_FILE_CHARS, PLAN_VERIFY_MAX_TOTAL_CHARS - totalChars))
    if (budget === 0) break
    const excerpt = inspected.excerpt.slice(0, budget)
    totalChars += excerpt.length
    excerpts.push({ path: inspected.absolutePath, excerpt, bytes: inspected.bytes, sha256: inspected.sha256 })
  }
  return excerpts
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

  const excerpts = await collectPlanFileExcerpts(input.writtenPaths, input.inspectFile)
  const prompt = buildPlanVerificationPrompt({
    objective: input.objective,
    items: input.items,
    facts: input.facts,
    fileExcerpts: excerpts,
    lastAssistantText: input.lastAssistantText,
  })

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
