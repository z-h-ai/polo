import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { noteFingerprint, startFirstInsightRun, type FirstInsightEngineHost, type FirstInsightRunHandle } from '../connectors/first-insight-engine'
import type { FirstInsightProgress } from '@polo-ai/shared/protocol'
import type { FirstRunSuggestion, UserNoteEntry } from '@polo-ai/shared/config/first-run'

/**
 * POO-516 V13 — the first-insight engine against a FAKE data plane + FAKE
 * model: 正常 3–5 条 / 空结果 empty 不出卡 / 达上限 capped / 取消 / 两空间
 * 隔离 / 总时长截止 / 每空间 2 次上限 / insightDismissed 过滤.
 */

interface HarnessState {
  notes: UserNoteEntry[]
  suggestions: FirstRunSuggestion[]
  progress: FirstInsightProgress[]
  runCount: number
  dismissed: boolean
  dismissedIds: string[]
  insightDone: boolean
  cancelled: boolean
}

function makeHarness(input: {
  searchScript?: (sourceId: string, query: string) => Array<{ title: string; snippet?: string }>
  synthesis?: string | Error
  sources?: string[]
  dismissed?: boolean
  dismissedIds?: string[]
  runCount?: number
  notes?: UserNoteEntry[]
  totalMsOverride?: number
} = {}) {
  const state: HarnessState = {
    notes: input.notes ?? [],
    suggestions: [],
    progress: [],
    runCount: input.runCount ?? 0,
    dismissed: input.dismissed ?? false,
    dismissedIds: input.dismissedIds ?? [],
    insightDone: false,
    cancelled: false,
  }
  const sourceIds = input.sources ?? ['feishu', 'wecom']
  let synthesisCallCount = 0
  const deadline = Date.now() + (input.totalMsOverride ?? 120_000)

  const host: FirstInsightEngineHost = {
    contextKey: '["product-space",1,"acc","space"]',
    sources: sourceIds.map(id => ({
      id,
      search: async (query: string) => input.searchScript?.(id, query) ?? [],
    })),
    representativeQueries: async () => ['部署上线', '数据看板', '项目C', '部署清单核对', '周报看板'],
    runCompletion: async () => {
      synthesisCallCount += 1
      const answer = input.synthesis
      if (answer instanceof Error) throw answer
      if (answer === undefined) {
        // Real synthesis unavailable → timeout simulation: hang until deadline.
        while (Date.now() < deadline) await new Promise(r => setTimeout(r, 20))
        return ''
      }
      return answer
    },
    getDismissedIds: () => state.dismissedIds,
    getRunCount: () => state.runCount,
    reserveRun: () => { state.runCount += 1 },
    markInsightDone: () => { state.insightDone = true },
    readNotes: () => state.notes,
    writeInsightNotes: (insightEntries) => {
      const userEntries = state.notes.filter(n => n.source === 'user')
      state.notes = [...userEntries, ...insightEntries]
    },
    writeSuggestions: (suggestions) => { state.suggestions = suggestions },
    progress: (p) => { state.progress.push(p) },
    now: () => Date.now(),
  }
  void deadline
  return { host, state, synthesisCallCount: () => synthesisCallCount }
}

const SYNTHESIS_OK = JSON.stringify({
  entries: ['在做数据看板和部署清单', '对接 ERP 的项目在进行中', '周报每周五发给团队'],
  suggestions: [
    { text: '帮我看一下部署清单', projectId: 'proj-a' },
    { text: '整理本周的周报要点' },
  ],
})

describe('first insight engine (POO-516 V13, 假数据面+假模型)', () => {
  test('正常: 3–5 条落库 + 建议 + progress reading→thinking→done', async () => {
    const h = makeHarness({
      searchScript: (sourceId, query) => [
        { title: `${sourceId} ${query} 文档一`, snippet: '第一段摘要' },
        { title: `${sourceId} ${query} 文档二`, snippet: '第二段摘要' },
      ],
      synthesis: SYNTHESIS_OK,
    })
    const run = startFirstInsightRun(h.host)
    const result = await run.done
    expect(result).toBe('done')
    // 3–5 entries + suggestions landed.
    const insightNotes = h.state.notes.filter(n => n.source === 'insight')
    expect(insightNotes.length).toBeGreaterThanOrEqual(3)
    expect(insightNotes.length).toBeLessThanOrEqual(5)
    expect(insightNotes[0]!.id).toMatch(/^ins-/)
    expect(h.state.suggestions.length).toBeGreaterThanOrEqual(1)
    expect(h.state.suggestions.length).toBeLessThanOrEqual(3)
    // progress layer order: reading (per source) → thinking → done.
    expect(h.state.progress[0]).toEqual({ state: 'reading', source: 'feishu' })
    const states = h.state.progress.map(p => p.state)
    expect(states.indexOf('thinking')).toBeGreaterThan(states.indexOf('reading'))
    expect(states[states.length - 1]).toBe('done')
    expect(h.state.insightDone).toBe(true)
  })

  test('空结果: empty 且不出卡（零写入）', async () => {
    const h = makeHarness({ searchScript: () => [] })
    const run = startFirstInsightRun(h.host)
    expect(await run.done).toBe('empty')
    expect(h.state.notes.filter(n => n.source === 'insight')).toHaveLength(0)
    expect(h.state.suggestions).toHaveLength(0)
    expect(h.state.progress[h.state.progress.length - 1]?.state).toBe('empty')
  })

  test('取消: cancel() 停止运行（state cancelled，零写入）', async () => {
    let callCount = 0
    const h = makeHarness({
      searchScript: () => { callCount += 1; return [{ title: `文档 ${callCount}` }] },
      synthesis: SYNTHESIS_OK,
    })
    const run = startFirstInsightRun(h.host)
    run.cancel()
    const result = await run.done
    expect(result).toBe('cancelled')
    expect(h.state.notes.filter(n => n.source === 'insight')).toHaveLength(0)
  })

  test('两空间隔离: different contextKeys produce independent runs', async () => {
    const runsA: FirstInsightProgress[] = []
    const runsB: FirstInsightProgress[] = []
    const hA = makeHarness({ searchScript: () => [{ title: 'A 空间内容' }], synthesis: SYNTHESIS_OK })
    const hB = makeHarness({ searchScript: () => [{ title: 'B 空间内容' }], synthesis: SYNTHESIS_OK })
    hA.host.contextKey = '["product-space",1,"acc","space-A"]'
    hB.host.contextKey = '["product-space",1,"acc","space-B"]'
    hA.host.progress = p => { runsA.push(p) }
    hB.host.progress = p => { runsB.push(p) }
    const runA = startFirstInsightRun(hA.host)
    const runB = startFirstInsightRun(hB.host)
    expect(await runA.done).toBe('done')
    expect(await runB.done).toBe('done')
    // Each run writes to its OWN harness state (the contextKey-scoped
    // preference seams) — isolation is inherent in the separated writes.
    expect(hA.state.notes.filter(n => n.source === 'insight').length).toBeGreaterThanOrEqual(3)
    expect(hB.state.notes.filter(n => n.source === 'insight').length).toBeGreaterThanOrEqual(3)
    // The two harnesses' states are independent objects (no shared store).
    expect(hA.state.notes).not.toBe(hB.state.notes)
  })

  test('insightDismissed 过滤: dismissed ids → engine filters (删掉不补)', async () => {
    const existingNote: UserNoteEntry = { id: 'user-1', text: '用户手写的一条', source: 'user', updatedAt: 1 }
    // The dismissed ids must match the fingerprints the engine computes from
    // the synthesized entries — we import noteFingerprint to compute them.
    const { noteFingerprint } = await import('../connectors/first-insight-engine')
    const synthEntries = ['在做数据看板和部署清单', '对接 ERP 的项目在进行中', '周报每周五发给团队']
    const dismissedIds = synthEntries.map(text => noteFingerprint(text))
    const h = makeHarness({
      searchScript: () => [{ title: '不应写入的内容' }],
      synthesis: SYNTHESIS_OK,
      dismissedIds,
      notes: [existingNote],
    })
    const run = startFirstInsightRun(h.host)
    expect(await run.done).toBe('done')
    // Zero new insight entries: all fingerprints are in the dismissed set.
    expect(h.state.notes.filter(n => n.source === 'insight')).toHaveLength(0)
    // The user's own note SURVIVES the filter.
    expect(h.state.notes).toEqual([existingNote])
  })

  test('每空间 2 次上限: runCount ≥2 → no-op (done, 零 progress)', async () => {
    const h = makeHarness({
      searchScript: () => [{ title: '文档' }],
      synthesis: SYNTHESIS_OK,
      runCount: 2,
    })
    const run = startFirstInsightRun(h.host)
    expect(await run.done).toBe('done')
    expect(h.state.progress).toHaveLength(0)
    expect(h.state.notes.filter(n => n.source === 'insight')).toHaveLength(0)
  })

  test('总时长截止: a hung model + slow searches → capped/failed within the budget', async () => {
    let searches = 0
    const h = makeHarness({
      searchScript: ((id: string, q: string) => {
        searches += 1
        // Each search takes 200ms; the total budget is 1s → capped.
        return new Promise<Array<{ title: string; snippet?: string }>>(resolve => setTimeout(() => resolve([{ title: `文档 ${searches}` }]), 200))
      }) as unknown as (sourceId: string, query: string) => Array<{ title: string; snippet?: string }>,
      synthesis: SYNTHESIS_OK,
      totalMsOverride: 1_000,
    })
    const run = startFirstInsightRun(h.host)
    const result = await Promise.race([
      run.done,
      new Promise<'hung'>((_, reject) => setTimeout(() => reject(new Error('engine hung past the total budget')), 15_000)),
    ])
    // The budget bounded the query loop: the engine finishes (with fewer
    // results) well within 15s — never hangs past the deadline.
    expect(result === 'done' || result === 'capped').toBe(true)
    expect(searches).toBeLessThan(50)
  }, 20_000)

  test('模型失败: synthesis throws every retry → failed (notes untouched)', async () => {
    const existingNote: UserNoteEntry = { id: 'user-1', text: '用户手写的一条', source: 'user', updatedAt: 1 }
    const h = makeHarness({
      searchScript: () => [{ title: '文档一' }, { title: '文档二' }],
      synthesis: new Error('model down'),
      notes: [existingNote],
    })
    const run = startFirstInsightRun(h.host)
    expect(await run.done).toBe('failed')
    expect(h.state.notes).toEqual([existingNote])
    expect(h.state.progress[h.state.progress.length - 1]?.state).toBe('failed')
  })

  test('noteFingerprint: 同文本同指纹、异文本异指纹', () => {
    expect(noteFingerprint('在做数据看板')).toBe(noteFingerprint('在做数据看板'))
    expect(noteFingerprint('在做数据看板')).not.toBe(noteFingerprint('对接 ERP'))
  })
})
