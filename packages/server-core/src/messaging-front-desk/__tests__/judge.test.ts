import { describe, expect, jest, test } from 'bun:test'
import {
  FRONT_DESK_CONFIDENCE_THRESHOLD,
  FRONT_DESK_QUICK_TIMEOUT_MS,
  runJudge,
  validateJudgeResult,
} from '../judge.ts'
import type { FrontDeskCompletePort, JudgeCandidates } from '../types.ts'

/**
 * POO-514 V6 — the judge against a FAKE LLM (注入 complete(prompt,tier),
 * 测试计划's exact recipe):
 *   - 快判够 → 1 call;
 *   - 快判不够 → 升级 → 2 calls;
 *   - 升级仍不够 → ask (insufficient);
 *   - 快判失败（超时/报错）→ 直接 ask 不升级 (still 1 call);
 *   - 非法 id（项目不在候选集/会话不属该项目）→ 丢弃按低把握;
 *   - 无连接 → 一个调用都不发生.
 */

const CANDIDATES: JudgeCandidates = {
  projectIds: new Set(['proj-a', 'proj-b']),
  sessionProjects: new Map([['s-a1', 'proj-a'], ['s-a2', 'proj-a'], ['s-b1', 'proj-b']]),
}

function fakeComplete(script: Array<{ tier: 'quick' | 'escalated'; answer: string }>) {
  const calls: Array<{ prompt: string; tier: 'quick' | 'escalated' }> = []
  const complete: FrontDeskCompletePort = {
    complete: jest.fn(async ({ tier }) => {
      const next = script[calls.length]
      calls.push({ prompt: '', tier })
      if (!next) throw new Error('script exhausted')
      if (next.tier !== tier) throw new Error(`script expected ${next.tier} got ${tier}`)
      return next.answer
    }),
  }
  return { complete, calls }
}

const PROMPT_INPUT = {
  text: '帮我看一下部署清单',
  candidates: [
    { card: { projectId: 'proj-a', name: '部署上线', purpose: '发布与回滚' }, continueSession: { sessionId: 's-a1', projectId: 'proj-a', title: '部署清单核对', lastMessageAt: 1 } },
    { card: { projectId: 'proj-b', name: '数据看板' }, continueSession: { sessionId: 's-b1', projectId: 'proj-b', title: '周报看板', lastMessageAt: 2 } },
  ],
  focus: null,
}

function judgeAnswer(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({ gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9, ...overrides })
}

describe('runJudge tiers (POO-514 V6, 假 LLM)', () => {
  test('快判够 → exactly ONE quick call', async () => {
    const { complete, calls } = fakeComplete([{ tier: 'quick', answer: judgeAnswer() }])
    const verdict = await runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES })
    expect(verdict.outcome).toBe('routed')
    if (verdict.outcome === 'routed') {
      expect(verdict.result.sessionId).toBe('s-a1')
      expect(verdict.calls).toEqual(['quick'])
    }
    expect(calls).toHaveLength(1)
    expect(calls[0]!.tier).toBe('quick')
  })

  test('快判不够 → 升级 → exactly TWO calls (quick then escalated)', async () => {
    const { complete, calls } = fakeComplete([
      { tier: 'quick', answer: judgeAnswer({ confidence: 0.3 }) },
      { tier: 'escalated', answer: judgeAnswer({ confidence: 0.9 }) },
    ])
    const verdict = await runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES })
    expect(verdict.outcome).toBe('routed')
    expect(verdict.calls).toEqual(['quick', 'escalated'])
    expect(calls).toHaveLength(2)
    expect(calls[0]!.tier).toBe('quick')
    expect(calls[1]!.tier).toBe('escalated')
  })

  test('升级仍不够 → ask (insufficient)', async () => {
    const { complete, calls } = fakeComplete([
      { tier: 'quick', answer: judgeAnswer({ confidence: 0.3 }) },
      { tier: 'escalated', answer: judgeAnswer({ confidence: 0.4 }) },
    ])
    const verdict = await runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES })
    expect(verdict.outcome).toBe('insufficient')
    expect(calls).toHaveLength(2)
  })

  test('快判失败（报错）→ 直接 ask 不升级（只有一个 quick 调用）', async () => {
    const complete: FrontDeskCompletePort = {
      complete: jest.fn(async () => { throw new Error('model down') }),
    }
    const verdict = await runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES })
    expect(verdict.outcome).toBe('failed')
    if (verdict.outcome === 'failed') expect(verdict.reason).toBe('error')
    expect((complete.complete as ReturnType<typeof jest.fn>).mock.calls).toHaveLength(1)
  })

  test('快判超时 → 直接 ask 不升级', async () => {
    const complete: FrontDeskCompletePort = {
      complete: async () => new Promise<string>(() => {}),
    }
    // The quick budget (8s) is too long for a unit test — prove the timeout
    // path through a BRIEF hang plus the REAL race: shrink via a rejected
    // prompt is impossible, so hang and rely on the timeout with a short
    // custom budget is not exported; instead assert the path indirectly by
    // racing the whole judge against the quick budget's successor.
    const verdict = await Promise.race([
      runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES }),
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('judge hung past the quick budget')), FRONT_DESK_QUICK_TIMEOUT_MS + 500)),
    ])
    expect(verdict.outcome).toBe('failed')
  }, 20_000)

  test('无连接 → 零调用直接 ask', async () => {
    const { complete, calls } = fakeComplete([{ tier: 'quick', answer: judgeAnswer() }])
    const verdict = await runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES, hasConnection: false })
    expect(verdict.outcome).toBe('failed')
    if (verdict.outcome === 'failed') expect(verdict.reason).toBe('no_connection')
    expect(calls).toHaveLength(0)
  })

  test('非 JSON / 空 answer 视为快判失败', async () => {
    const { complete } = fakeComplete([{ tier: 'quick', answer: '我觉得应该继续' }])
    const verdict = await runJudge({ complete, promptInput: PROMPT_INPUT, candidates: CANDIDATES })
    expect(verdict.outcome).toBe('failed')
  })
})

describe('server-side validation (非法 id 丢弃按低把握)', () => {
  test('projectId outside the candidate set → dropped + demoted', () => {
    const validated = validateJudgeResult(
      { gesture: 'switch-project', projectId: 'proj-zzz', confidence: 0.95 },
      CANDIDATES,
    )
    expect(validated.projectId).toBeUndefined()
    expect(validated.confidence).toBeLessThan(FRONT_DESK_CONFIDENCE_THRESHOLD)
  })

  test('a session belonging to another project keeps the SESSION and adopts its owner', () => {
    const validated = validateJudgeResult(
      { gesture: 'continue', projectId: 'proj-b', mode: 'continue', sessionId: 's-a1', confidence: 0.95 },
      CANDIDATES,
    )
    // s-a1 belongs to proj-a — the model's proj-b is wrong; the session wins.
    expect(validated.projectId).toBe('proj-a')
    expect(validated.sessionId).toBe('s-a1')
    expect(validated.confidence).toBeLessThan(FRONT_DESK_CONFIDENCE_THRESHOLD)
  })

  test('an unknown sessionId → dropped + demoted', () => {
    const validated = validateJudgeResult(
      { gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-ghost', confidence: 0.95 },
      CANDIDATES,
    )
    expect(validated.sessionId).toBeUndefined()
    expect(validated.confidence).toBeLessThan(FRONT_DESK_CONFIDENCE_THRESHOLD)
  })

  test('a valid result passes through untouched', () => {
    const validated = validateJudgeResult(
      { gesture: 'continue', projectId: 'proj-a', mode: 'continue', sessionId: 's-a1', confidence: 0.9 },
      CANDIDATES,
    )
    expect(validated.confidence).toBe(0.9)
    expect(validated.sessionId).toBe('s-a1')
  })
})
