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
//    rendering) + facts (the caller's record+staged concatenation) + fenced
//    file excerpts (with the honest unreadable / truncated gap lists) + the
//    worker-held reply excerpt (a missing excerpt is NAMED — never a
//    transcript fallback, U5 review 必修2);
//  - the fenced budgets: single file 24 000 chars, 96 000 chars total, the
//    reply excerpt 2 000 chars (plan §6);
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
    replyExcerpt: 'All steps are done.',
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
  it('the prompt carries the objective, the full list with the shared markers, facts, files and the worker-held reply excerpt', () => {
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
      replyExcerpt: 'Finished the pages.',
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
      replyExcerpt: '',
    })
    expect(prompt).toContain('(none recorded)')
    expect(prompt).toContain('(none recorded this turn)')
    expect(prompt).toContain('(none readable — judge without file material)')
  })

  it('U5 review 必修2: a missing replyExcerpt is NAMED in the material — never a fabricated or transcript-read reply', () => {
    const prompt = buildPlanVerificationPrompt({
      objective: 'o',
      items: [item('t1', 's', 'completed')],
      facts: [],
      fileExcerpts: [],
      // undefined = the worker (old wire shape) attached nothing.
      replyExcerpt: undefined,
    })
    expect(prompt).toContain('(not attached — the worker did not include the reply excerpt for this request; judge without it)')
  })

  it('the reply excerpt is sliced to 2000 chars', () => {
    const long = 'x'.repeat(5000)
    const prompt = buildPlanVerificationPrompt({
      objective: 'o',
      items: [item('t1', 's', 'completed')],
      facts: [],
      fileExcerpts: [],
      replyExcerpt: long,
    })
    expect(prompt).toContain('x'.repeat(PLAN_VERIFY_LAST_MESSAGE_CHARS))
    expect(prompt).not.toContain('x'.repeat(PLAN_VERIFY_LAST_MESSAGE_CHARS + 1))
  })

  it('U5 review P3: the reply excerpt cut is CODE POINT safe — a surrogate pair straddling the budget is not split', () => {
    // 1999 a's + three emoji = 2001 code points (2003 UTF-16 units). The
    // material keeps 1999 a's + exactly ONE whole emoji (2 000 code
    // points); the old UTF-16 slice(0, 2000) ended on a lone high
    // surrogate — the half glyph the old prompt actually contained.
    const text = 'a'.repeat(1999) + '😀😀😀'
    const prompt = buildPlanVerificationPrompt({
      objective: 'o',
      items: [item('t1', 's', 'completed')],
      facts: [],
      fileExcerpts: [],
      replyExcerpt: text,
    })
    expect(prompt).toContain('a'.repeat(1999) + '😀')
    expect(prompt).not.toContain('a'.repeat(1999) + '😀😀')
  })

  it('U5 review 建议3: unreadable and truncated paths are LISTED — "wrote but unreadable" is distinguishable from "never wrote"', () => {
    const prompt = buildPlanVerificationPrompt({
      objective: 'o',
      items: [item('t1', 's', 'completed')],
      facts: [],
      fileExcerpts: [{ path: '/ws/shown.ts', excerpt: 'content', bytes: 7, sha256: 'b'.repeat(64) }],
      unreadable: [
        { path: '/ws/gone.ts', reason: 'no such file or directory' },
        { path: '/ws/blocked.ts', reason: 'path outside the allowed directories' },
      ],
      truncated: ['/ws/big.md'],
    })
    expect(prompt).toContain('could NOT be read (2 — no content shown):')
    expect(prompt).toContain('- /ws/gone.ts (no such file or directory)')
    expect(prompt).toContain('- /ws/blocked.ts (path outside the allowed directories)')
    expect(prompt).toContain('cut short or left out by the material budget: /ws/big.md')
    // The successfully-read file still rides with its excerpt.
    expect(prompt).toContain('[file] /ws/shown.ts (7 bytes, sha256 bbbbbbbbbbbbbbbb…):')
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

  it('one file is truncated to 24 000 chars — and the cut is LISTED in `truncated`', async () => {
    const big = 'a'.repeat(PLAN_VERIFY_MAX_FILE_CHARS + 6_000)
    const collected = await collectPlanFileExcerpts(['/ws/big.md'], readerOf({ '/ws/big.md': big }))
    expect(collected.excerpts).toHaveLength(1)
    expect(collected.excerpts[0]!.excerpt).toHaveLength(PLAN_VERIFY_MAX_FILE_CHARS)
    expect(collected.excerpts[0]!.excerpt).toBe(big.slice(0, PLAN_VERIFY_MAX_FILE_CHARS))
    // U5 review 建议3: the budget cut is honest, not silent.
    expect(collected.truncated).toEqual(['/ws/big.md'])
    expect(collected.unreadable).toEqual([])
  })

  it('the total is capped at 96 000 chars across files — per-file the 24k budget, the exhausted remainder is listed as truncated', async () => {
    const file = 'b'.repeat(30_000)
    const collected = await collectPlanFileExcerpts(['/1', '/2', '/3', '/4', '/5'], readerOf({
      '/1': file, '/2': file, '/3': file, '/4': file, '/5': file,
    }))
    // Each file is min(24k, remaining): four full 24k excerpts exhaust the
    // 96k total; the fifth gets a zero budget and the walk stops — but the
    // skipped paths stay LISTED (U5 review 建议3), never silently dropped.
    expect(collected.excerpts.map(excerpt => excerpt.path)).toEqual(['/1', '/2', '/3', '/4'])
    expect(collected.excerpts.map(excerpt => excerpt.excerpt.length)).toEqual([24_000, 24_000, 24_000, 24_000])
    expect(collected.excerpts.reduce((sum, excerpt) => sum + excerpt.excerpt.length, 0)).toBe(PLAN_VERIFY_MAX_TOTAL_CHARS)
    // Every 30k file lost 6k to the per-file budget AND /5 was skipped — all
    // five are listed, not just the skipped one.
    expect(collected.truncated).toEqual(['/1', '/2', '/3', '/4', '/5'])
    expect(collected.unreadable).toEqual([])
  })

  it('an unreadable file is skipped — the rest still ride, and the failure is LISTED with its reason', async () => {
    const collected = await collectPlanFileExcerpts(['/missing', '/present'], readerOf({ '/present': 'content' }))
    expect(collected.excerpts.map(excerpt => excerpt.path)).toEqual(['/present'])
    expect(collected.excerpts[0]!.excerpt).toBe('content')
    // U5 review 建议3: the unreadable path + the reader's reason ride the
    // material instead of vanishing (a failed READ is not a failed STEP).
    expect(collected.unreadable).toEqual([{ path: '/missing', reason: 'not found' }])
    expect(collected.truncated).toEqual([])
  })

  it('U5 review P3: a FENCE-cut excerpt (the reader pre-truncated at its own budget) is still LISTED as truncated', async () => {
    // The SessionManager evidence fence reads at most its own per-file char
    // budget — a 60 000-char file ARRIVES as a 24 000-char excerpt with
    // `bytes` still reporting the full file size. The walk's own
    // slice(0, budget) never shortens that excerpt, so the old char-length
    // comparison missed the cut; the byte-domain comparison (excerpt bytes
    // < file bytes) catches it no matter which layer cut.
    const full = 'a'.repeat(60_000)
    const fence: PlanVerificationInput['inspectFile'] = async rawPath => ({
      ok: true as const,
      absolutePath: rawPath,
      bytes: full.length,
      sha256: 'f'.repeat(64),
      excerpt: full.slice(0, PLAN_VERIFY_MAX_FILE_CHARS),
    })
    const collected = await collectPlanFileExcerpts(['/ws/fence-cut.md'], fence)
    expect(collected.excerpts).toHaveLength(1)
    expect(collected.excerpts[0]!.excerpt).toHaveLength(PLAN_VERIFY_MAX_FILE_CHARS)
    expect(collected.truncated).toEqual(['/ws/fence-cut.md'])
    expect(collected.unreadable).toEqual([])
  })

  it('U5 review P3: a fully shown MULTIBYTE file is NOT falsely listed as truncated (byte-domain comparison stays exact)', async () => {
    // bytes must be the FILE's byte size (what the fence reports) — for
    // valid UTF-8 a fully shown excerpt re-encodes to exactly that many
    // bytes, so no cut reads as no cut even beyond the BMP.
    const text = '😀'.repeat(100) // 400 bytes UTF-8, 100 chars
    const reader: PlanVerificationInput['inspectFile'] = async rawPath => ({
      ok: true as const,
      absolutePath: rawPath,
      bytes: Buffer.byteLength(text, 'utf8'),
      sha256: 'f'.repeat(64),
      excerpt: text,
    })
    const collected = await collectPlanFileExcerpts(['/ws/emoji.md'], reader)
    expect(collected.excerpts).toHaveLength(1)
    expect(collected.truncated).toEqual([])
    expect(collected.unreadable).toEqual([])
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

// ---------------------------------------------------------------------------
// POO-534 (plan §3.6) — the 出场② check-brain executor REPLACES the no-tools
// query when the SessionManager supplies `runCheckBrain`. 材料不变 (the SAME
// assembly, ＋用户原话); the verdict maps back to the `{overall, items,
// summary}` shape so the worker's wire contract is untouched. 裁决 B（二轮）：
// skip 与 error 同一口径 — 都走 error ruling（worker 发 plan-verify-error
// 自查提醒），不再伪造全过 verdict；executor 返回 undefined → 回退 queryLlm。
// ---------------------------------------------------------------------------

describe('POO-534 — the check-brain executor (查询换成核对脑子)', () => {
  const BRAIN_VERDICT_ENVELOPE = JSON.stringify({
    status: 'completed',
    progress: { done: 1, total: 1 },
    conclusion: { overall: 'failed', items: [{ id: 't1', passed: true }, { id: 't2', passed: false, note: 'pages missing' }], summary: 'one left' },
    evidence: [{ source: 'app.ts', quote: 'export const app = 1' }],
    uncertain: [],
  })

  it('the brain replaces the queryLlm: the SAME material rides the task (verdict included), and queryLlm is never called', async () => {
    const tasks: string[] = []
    let queryCalls = 0
    const run = await runPlanVerification(baseInput({
      userMessage: '把周报写好',
      runCheckBrain: async (task) => {
        tasks.push(task)
        return { kind: 'verdict', verdict: JSON.parse(BRAIN_VERDICT_ENVELOPE).conclusion as Record<string, unknown>, status: 'completed', durationMs: 5 }
      },
      queryLlm: async () => {
        queryCalls += 1
        throw new Error('queryLlm must not run when the check brain is wired')
      },
    }))
    expect(queryCalls).toBe(0)
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    // 材料不变：目标、清单、事实、文件摘录、回复摘录全部在任务提示词里。
    expect(tasks).toHaveLength(1)
    expect(tasks[0]).toContain('Build the report app')
    expect(tasks[0]).toContain('t1 [x] Write the shell')
    expect(tasks[0]).toContain('t2 [x] Write the pages')
    expect(tasks[0]).toContain('All steps are done.')
    // ＋用户原话 (POO-534)。
    expect(tasks[0]).toContain('把周报写好')
    // 结论映射回现有 verdict 形状 — the strict parse runs on the mapped shape.
    expect(run.verdict).toEqual({ overall: 'failed', items: [{ id: 't1', passed: true }, { id: 't2', passed: false, note: 'pages missing' }], summary: 'one left' })
    expect(run.outcome).toEqual({
      kind: 'failed',
      failedIds: ['t2'],
      failed: [{ id: 't2', content: 'Write the pages', note: 'pages missing' }],
    })
  })

  it('the verdict handed over by the orchestration (already extracted from the brain\'s conclusion envelope) maps straight through', async () => {
    const run = await runPlanVerification(baseInput({
      runCheckBrain: async () => ({
        kind: 'verdict',
        verdict: { overall: 'passed', items: [{ id: 't1', passed: true }, { id: 't2', passed: true }], summary: 'ok' },
        status: 'completed',
        durationMs: 5,
      }),
    }))
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({ kind: 'passed' })
  })

  it('a verdict without the plan shape (missing items) resolves the strict-structure ERROR outcome (the SessionManager mapper rejects it upstream; this layer records the honest outcome)', async () => {
    const run = await runPlanVerification(baseInput({
      runCheckBrain: async () => ({ kind: 'verdict', verdict: { overall: 'passed' } as Record<string, unknown>, status: 'completed', durationMs: 5 }),
    }))
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({ kind: 'error' })
  })

  it('裁决 B: a skipped check (no_time; POO-553 撤花费闸后 skip 只剩这一种) surfaces the ERROR ruling — the worker sends the plan-verify-error self-check reminder (no faked passed)', async () => {
    const run = await runPlanVerification(baseInput({
      runCheckBrain: async () => ({ kind: 'skipped', skip: 'no_time', message: 'check brain window is not positive (waitMs=0)', durationMs: 0 }),
    }))
    expect(run).toMatchObject({ kind: 'error', phase: 'query_failed' })
    if (run.kind !== 'error') return
    expect(run.error).toContain('skipped (no_time)')
  })

  it('裁决 B: an executor that returns undefined (底座中途不可用) falls back to the no-tools query', async () => {
    const queries: Array<{ request: unknown; options: unknown }> = []
    let brainCalls = 0
    const run = await runPlanVerification(baseInput({
      runCheckBrain: async () => {
        brainCalls += 1
        return undefined
      },
      queryLlm: scriptedQuery('{"overall":"passed","items":[{"id":"t1","passed":true},{"id":"t2","passed":true}],"summary":"ok"}', queries),
    }))
    expect(brainCalls).toBe(1)
    expect(queries).toHaveLength(1)
    expect(run.kind).toBe('verdict')
    if (run.kind !== 'verdict') return
    expect(run.outcome).toEqual({ kind: 'passed' })
  })

  it('裁决 B: checkWaitMs (the caller-resolved worker planVerifyTimeoutMs) rides the executor call — not the hardcoded janitor', async () => {
    const waits: number[] = []
    await runPlanVerification(baseInput({
      checkWaitMs: 120_000,
      runCheckBrain: async (_task, waitMs) => {
        waits.push(waitMs)
        return { kind: 'skipped', skip: 'no_time', message: 'window not positive', durationMs: 0 }
      },
    }))
    expect(waits).toEqual([120_000])
  })

  it('a brain failure (timeout / dispatch error) surfaces as the error ruling (worker sends the self-check reminder)', async () => {
    const run = await runPlanVerification(baseInput({
      runCheckBrain: async () => ({ kind: 'error', error: 'check brain timed out after 240000 ms', status: 'timed_out', durationMs: 240_000 }),
    }))
    expect(run).toMatchObject({ kind: 'error', phase: 'query_failed' })
    if (run.kind !== 'error') return
    expect(run.error).toContain('timed out')
  })
})
