import { describe, expect, it } from 'bun:test'
import { PLAN_VERIFY_LAST_MESSAGE_CHARS, PLAN_VERIFY_MAX_FILE_CHARS, PLAN_VERIFY_MAX_TOTAL_CHARS } from './plan-verification.ts'
import {
  buildPlanVerificationPrompt,
  collectPlanFileExcerpts,
  parsePlanVerdictText,
  runPlanVerification,
  type PlanVerificationInput,
  type PlanVerifyFencedRead,
} from './plan-verification.ts'
import type { LLMQueryOptions, LLMQueryRequest, LLMQueryResult } from '@polo-ai/shared/agent/llm-tool'
import type { PlanFact, PlanItem } from '@polo-ai/shared/protocol'

// POO-481 U5 — the main-process independent plan verification's pure faces:
//  - material assembly: objective + the FULL list (shared planItemMarker
//    rendering) + facts + fenced file excerpts + the last assistant text;
//  - the fenced budgets: single file 24 000 chars, 96 000 chars total, the
//    last assistant message 2 000 chars (plan §6);
//  - the query contract: temperature 0, the outputSchema pin, isolation
//    'no-tools', the caller's signal and model passthrough;
//  - the strict parse: the verdict resolves through the SHARED
//    resolveVerificationOutcome (moved to @polo-ai/shared/protocol/plan) —
//    passed / failed-with-failed-items / structural error;
//  - the error ruling surface: query failure, abnormal query (warning) and
//    unparseable answers come back as kind:'error' (the SessionManager
//    answers ok:false; the worker treats it as passed per plan §3 ①).

function item(id: string, content: string, status: PlanItem['status']): PlanItem {
  return { id, content, status, credited: status === 'completed' }
}

function fact(seq: number, toolName: string, inputSummary: string, resultSummary?: string, isError?: boolean): PlanFact {
  return { seq, toolName, inputSummary, ...(resultSummary !== undefined ? { resultSummary } : {}), ...(isError ? { isError: true } : {}) }
}

function baseInput(overrides: Partial<PlanVerificationInput> = {}): PlanVerificationInput {
  const items = [item('t1', 'Write the shell', 'completed'), item('t2', 'Write the pages', 'completed')]
  return {
    objective: 'Build the report app',
    items,
    facts: [],
    writtenPaths: [],
    lastAssistantText: 'All steps are done.',
    model: 'fake-model',
    queryLlm: async () => {
      throw new Error('no query scripted')
    },
    inspectFile: async () => ({ ok: false as const, reason: 'no file scripted' }),
    signal: new AbortController().signal,
    ...overrides,
  }
}

function scriptedQuery(text: string, calls: Array<{ request: unknown; options: unknown }> = []) {
  return async (request: LLMQueryRequest, options: LLMQueryOptions): Promise<LLMQueryResult> => {
    calls.push({ request, options })
    return { text }
  }
}

describe('POO-481 U5 — plan verification material assembly (plan §6 材料)', () => {
  it('the prompt carries the objective, the full list with the shared markers, facts, files and the last assistant text', () => {
    const prompt = buildPlanVerificationPrompt({
      objective: 'Build the report app',
      items: [
        item('t1', 'Write the shell', 'completed'),
        item('t2', 'Write the pages', 'in_progress'),
        item('t3', 'Polish styles', 'pending'),
        item('t4', 'Ask the user', 'awaiting_confirmation'),
      ],
      facts: [fact(1, 'Write', 'file /ws/src/app.ts', 'ok'), fact(2, 'Bash', 'run command: npm test', '3 passed', true)],
      fileExcerpts: [{ path: '/ws/src/app.ts', excerpt: 'export const app = 1', bytes: 20, sha256: 'a'.repeat(64) }],
      lastAssistantText: 'Finished the pages.',
    })
    expect(prompt).toContain('Build the report app')
    expect(prompt).toContain('t1 [x] Write the shell')
    expect(prompt).toContain('t2 [~] Write the pages')
    expect(prompt).toContain('t3 [ ] Polish styles')
    expect(prompt).toContain('t4 [!] Ask the user')
    expect(prompt).toContain('#1 Write | in: file /ws/src/app.ts | out: ok')
    expect(prompt).toContain('#2 Bash | in: run command: npm test | out: 3 passed | (errored)')
    expect(prompt).toContain('[file] /ws/src/app.ts (20 bytes, sha256 aaaaaaaaaaaaaaaa…):')
    expect(prompt).toContain('export const app = 1')
    expect(prompt).toContain('Finished the pages.')
    // The verdict contract is pinned in prose too (the schema rides the query).
    expect(prompt).toContain('"overall":"passed"|"failed"')
    expect(prompt).toContain('EXACTLY once')
  })

  it('empty sections degrade to explicit placeholders — never silently missing', () => {
    const prompt = buildPlanVerificationPrompt({
      objective: '',
      items: [item('t1', 'Only step', 'completed')],
      facts: [],
      fileExcerpts: [],
      lastAssistantText: '',
    })
    expect(prompt).toContain('(none recorded)')
    expect(prompt).toContain('(none recorded this turn)')
    expect(prompt).toContain('(none readable — judge without file material)')
    expect(prompt).toContain('(empty)')
  })

  it('the last assistant text is sliced to 2000 chars', () => {
    const long = 'x'.repeat(5000)
    const prompt = buildPlanVerificationPrompt({
      objective: 'o',
      items: [item('t1', 's', 'completed')],
      facts: [],
      fileExcerpts: [],
      lastAssistantText: long,
    })
    expect(prompt).toContain('x'.repeat(PLAN_VERIFY_LAST_MESSAGE_CHARS))
    expect(prompt).not.toContain('x'.repeat(PLAN_VERIFY_LAST_MESSAGE_CHARS + 1))
  })
})

describe('POO-481 U5 — fenced excerpt budgets (24 000 / 96 000, plan §6)', () => {
  function readerOf(files: Record<string, string>): PlanVerificationInput['inspectFile'] {
    return async rawPath => {
      const content = files[rawPath]
      if (content === undefined) return { ok: false as const, reason: 'not found' }
      return { ok: true as const, absolutePath: rawPath, bytes: content.length, sha256: 'f'.repeat(64), excerpt: content }
    }
  }

  it('one file is truncated to 24 000 chars', async () => {
    const big = 'a'.repeat(PLAN_VERIFY_MAX_FILE_CHARS + 6_000)
    const excerpts = await collectPlanFileExcerpts(['/ws/big.md'], readerOf({ '/ws/big.md': big }))
    expect(excerpts).toHaveLength(1)
    expect(excerpts[0]!.excerpt).toHaveLength(PLAN_VERIFY_MAX_FILE_CHARS)
    expect(excerpts[0]!.excerpt).toBe(big.slice(0, PLAN_VERIFY_MAX_FILE_CHARS))
  })

  it('the total is capped at 96 000 chars across files — per-file the 24k budget, the exhausted remainder stops the walk', async () => {
    const file = 'b'.repeat(30_000)
    const excerpts = await collectPlanFileExcerpts(['/1', '/2', '/3', '/4', '/5'], readerOf({
      '/1': file, '/2': file, '/3': file, '/4': file, '/5': file,
    }))
    // Each file is min(24k, remaining): four full 24k excerpts exhaust the
    // 96k total; the fifth gets a zero budget and the walk stops.
    expect(excerpts.map(excerpt => excerpt.path)).toEqual(['/1', '/2', '/3', '/4'])
    expect(excerpts.map(excerpt => excerpt.excerpt.length)).toEqual([24_000, 24_000, 24_000, 24_000])
    expect(excerpts.reduce((sum, excerpt) => sum + excerpt.excerpt.length, 0)).toBe(PLAN_VERIFY_MAX_TOTAL_CHARS)
  })

  it('an unreadable file is skipped — the rest still ride', async () => {
    const excerpts = await collectPlanFileExcerpts(['/missing', '/present'], readerOf({ '/present': 'content' }))
    expect(excerpts.map(excerpt => excerpt.path)).toEqual(['/present'])
    expect(excerpts[0]!.excerpt).toBe('content')
  })

  it('the assembled run prompt carries the truncated excerpts (single-file budget through runPlanVerification)', async () => {
    const big = 'c'.repeat(PLAN_VERIFY_MAX_FILE_CHARS + 1_000)
    const queries: Array<{ request: unknown; options: unknown }> = []
    const run = await runPlanVerification(baseInput({
      writtenPaths: ['/ws/big.md'],
      inspectFile: readerOf({ '/ws/big.md': big }),
      queryLlm: scriptedQuery('{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"ok"}', queries),
    }))
    expect(run.kind).toBe('verdict')
    const request = queries[0]!.request as { prompt: string }
    expect(request.prompt).toContain('c'.repeat(PLAN_VERIFY_MAX_FILE_CHARS))
    expect(request.prompt).not.toContain('c'.repeat(PLAN_VERIFY_MAX_FILE_CHARS + 1))
  })
})

describe('POO-481 U5 — the query contract (plan §6 查询)', () => {
  it('temperature 0, the verdict outputSchema, isolation no-tools, the caller signal and the model ride the query', async () => {
    const controller = new AbortController()
    const queries: Array<{ request: unknown; options: unknown }> = []
    await runPlanVerification(baseInput({
      model: 'glm-4.7',
      signal: controller.signal,
      queryLlm: scriptedQuery('{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"ok"}', queries),
    }))
    expect(queries).toHaveLength(1)
    const request = queries[0]!.request as { temperature?: number; outputSchema?: Record<string, unknown>; model?: string; systemPrompt?: string }
    const options = queries[0]!.options as { signal?: AbortSignal; isolation?: string }
    expect(request.temperature).toBe(0)
    expect(request.model).toBe('glm-4.7')
    expect(request.systemPrompt).toContain('ONLY')
    expect((request.outputSchema?.properties as Record<string, unknown>).overall).toEqual({ type: 'string', enum: ['passed', 'failed'] })
    expect(options.isolation).toBe('no-tools')
    expect(options.signal).toBe(controller.signal)
  })

  it('an undefined model addresses the backend default (no model field)', async () => {
    const queries: Array<{ request: unknown; options: unknown }> = []
    await runPlanVerification(baseInput({
      model: undefined,
      queryLlm: scriptedQuery('{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"ok"}', queries),
    }))
    expect((queries[0]!.request as { model?: string }).model).toBeUndefined()
  })
})

describe('POO-481 U5 — strict parse through the SHARED resolveVerificationOutcome', () => {
  it('a fully passed verdict resolves passed', async () => {
    const run = await runPlanVerification(baseInput({
      queryLlm: scriptedQuery('{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"all done"}'),
    }))
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({ kind: 'passed' })
    expect(run.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('a fenced JSON code block is tolerated', async () => {
    const run = await runPlanVerification(baseInput({
      queryLlm: scriptedQuery('```json\n{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"ok"}\n```'),
    }))
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({ kind: 'passed' })
  })

  it('a failed verdict carries the failed item (id, content, note) through the shared parser', async () => {
    const run = await runPlanVerification(baseInput({
      queryLlm: scriptedQuery('{"overall":"failed","items":[{"id":"t1","passed":true},{"id":"t2","passed":false,"note":"pages missing"}],"summary":"one left"}'),
    }))
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({
      kind: 'failed',
      failedIds: ['t2'],
      failed: [{ id: 't2', content: 'Write the pages', note: 'pages missing' }],
    })
  })

  it('a structurally invalid verdict (duplicate id) is an ERROR outcome, not a pass', async () => {
    const run = await runPlanVerification(baseInput({
      queryLlm: scriptedQuery('{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"dup"}'),
    }))
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({ kind: 'error' })
  })

  it('parsePlanVerdictText rejects prose — the run surfaces unparseable', async () => {
    expect(parsePlanVerdictText('I think everything is done.')).toBeUndefined()
    expect(parsePlanVerdictText(undefined)).toBeUndefined()
    const run = await runPlanVerification(baseInput({
      queryLlm: scriptedQuery('I think everything is done.'),
    }))
    expect(run).toMatchObject({ kind: 'error', phase: 'unparseable' })
  })

  it('a warning on the result fail-closes the verdict (abnormal query — the goal verifier rule)', async () => {
    const run = await runPlanVerification(baseInput({
      queryLlm: async () => ({ text: '{"overall":"passed","items":[],"summary":"salvaged"}', warning: 'stopped at max turns' }),
    }))
    expect(run).toMatchObject({ kind: 'error', phase: 'abnormal_query' })
  })

  it('a rejecting query surfaces query_failed with the error text', async () => {
    const run = await runPlanVerification(baseInput({
      queryLlm: async () => { throw new Error('model offline') },
    }))
    expect(run.kind).toBe('error')
    if (run.kind !== 'error') return
    expect(run.phase).toBe('query_failed')
    expect(run.error).toContain('model offline')
    expect(run.durationMs).toBeGreaterThanOrEqual(0)
  })

  it('an aborted signal surfaces the error surface too (the caller discards it unanswered)', async () => {
    const controller = new AbortController()
    controller.abort()
    const run = await runPlanVerification(baseInput({ signal: controller.signal }))
    expect(run.kind).toBe('error')
    if (run.kind !== 'error') return
    expect(run.error).toContain('cancelled')
  })
})
