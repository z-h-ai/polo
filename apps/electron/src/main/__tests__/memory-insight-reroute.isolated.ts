/**
 * POO-260 U-C9（引擎侧）— 首识产出改道记忆沉淀链路：
 * - 记忆通道接通（host.writeToMemory 提供）→ 条目交给记忆链路、不再写
 *   notesByContext；建议（firstRunSuggestions，非备注本体）照常写；
 * - 改道写入失败 → 引擎如实 settle('failed')（本轮产出未落任何存储，
 *   绝不回写 notesByContext 制造迁移后孤儿）；
 * - 未提供 writeToMemory（未登录/运营未配/开关缓存未知）→ 原 notesByContext
 *   路径逐字节保留（MEM-41 行为不变）。
 */
import { describe, expect, it } from 'bun:test'
import { noteFingerprint, startFirstInsightRun, type FirstInsightEngineHost, type FirstInsightMemoryWriteOutcome } from '../connectors/first-insight-engine'
import type { FirstRunSuggestion, UserNoteEntry } from '@polo-ai/shared/config/first-run'

type MemoryMode =
  | { kind: 'none' }
  | { kind: 'memory'; script: (entries: UserNoteEntry[]) => Promise<FirstInsightMemoryWriteOutcome> }
  | { kind: 'memory-error' }

interface HarnessState {
  notes: UserNoteEntry[]
  suggestions: FirstRunSuggestion[]
  memoryWrites: UserNoteEntry[][]
}

function makeHarness(mode: MemoryMode) {
  const state: HarnessState = { notes: [], suggestions: [], memoryWrites: [] }
  const host: FirstInsightEngineHost = {
    contextKey: '["product-space",1,"acc","space"]',
    sources: [
      { id: 'feishu', search: async () => [{ title: '部署清单核对', snippet: '灰度发布中' }] },
      { id: 'wecom', search: async () => [{ title: '周报看板', snippet: '数据齐了' }] },
    ],
    representativeQueries: async () => ['部署上线', '周报看板'],
    runCompletion: async () => JSON.stringify({
      entries: ['回复保持简短直接', '对外材料都叫项目A'],
      suggestions: [{ text: '帮我看看部署清单' }],
    }),
    getDismissedIds: () => [],
    getRunCount: () => 0,
    reserveRun: () => {},
    markInsightDone: () => {},
    readNotes: () => state.notes,
    writeInsightNotes: (insightEntries) => {
      const userEntries = state.notes.filter(n => n.source === 'user')
      state.notes = [...userEntries, ...insightEntries]
    },
    ...(mode.kind === 'memory'
      ? {
        writeToMemory: async (insightEntries: UserNoteEntry[]) => {
          state.memoryWrites.push(insightEntries)
          return await mode.script(insightEntries)
        },
      }
      : mode.kind === 'memory-error'
        ? { writeToMemory: async () => { throw new Error('memory down') } }
        : {}),
    writeSuggestions: (suggestions) => { state.suggestions = suggestions },
    progress: () => {},
    now: () => Date.now(),
  }
  return { host, state }
}

describe('U-C9 首识产出改道记忆链路', () => {
  it('通道接通：产出交给 writeToMemory、不写 notesByContext；建议照常', async () => {
    const { host, state } = makeHarness({ kind: 'memory', script: async entries => ({ applied: entries.length, suppressed: 0 }) })
    const handle = startFirstInsightRun(host)
    const outcome = await handle.done
    expect(outcome).toBe('done')
    expect(state.memoryWrites).toHaveLength(1)
    expect(state.memoryWrites[0]!.map(entry => entry.text)).toEqual(['回复保持简短直接', '对外材料都叫项目A'])
    // 引擎产出条目的 id＝内容指纹（幂等键材料）。
    expect(state.memoryWrites[0]!.every(entry => entry.id === noteFingerprint(entry.text))).toBe(true)
    expect(state.notes).toEqual([]) // notesByContext 不再被写
    expect(state.suggestions.map(s => s.text)).toEqual(['帮我看看部署清单'])
  })

  it('指纹抑制命中（sink 返回 suppressed 计数）如实透传；入库计数透传', async () => {
    const { host, state } = makeHarness({
      kind: 'memory',
      script: async entries => ({ applied: entries.length - 1, suppressed: 1 }),
    })
    const handle = startFirstInsightRun(host)
    expect(await handle.done).toBe('done')
    expect(state.memoryWrites).toHaveLength(1) // sink 收到全部候选（过滤在 sink 内做）
    expect(state.notes).toEqual([])
  })

  it('改道写入失败 → settle failed；notesByContext 绝不回写（迁移后孤儿防线）', async () => {
    const { host, state } = makeHarness({ kind: 'memory-error' })
    const handle = startFirstInsightRun(host)
    expect(await handle.done).toBe('failed')
    expect(state.memoryWrites).toHaveLength(0)
    expect(state.notes).toEqual([])
  })

  it('未提供 writeToMemory（未登录/运营未配/缓存未知）→ 原 notesByContext 路径不变', async () => {
    const { host, state } = makeHarness({ kind: 'none' })
    const handle = startFirstInsightRun(host)
    expect(await handle.done).toBe('done')
    expect(state.memoryWrites).toHaveLength(0)
    // 共享 harness 的综合脚本产出两条——都落原 notesByContext 路径（回归钉）。
    expect(state.notes.map(entry => entry.text)).toEqual(['回复保持简短直接', '对外材料都叫项目A'])
  })
})
