/**
 * POO-516 V13 — the first-insight engine (首次认识).
 *
 * 流程 (plan §单元划分 V13 + SETUP-02/03/04/07/10):
 *   ① 取代表性查询词（最近 3 项目名 + 最近 2 会话标题，兜底空间名）;
 *   ② 对每个 data:true 已连来源 ≤FIRST_INSIGHT_QUERIES_PER_SOURCE 次查询、
 *      每次取回 ≤FIRST_INSIGHT_ITEMS_PER_SOURCE 条标题+snippet（截 300 字）;
 *   ③ 归纳 ≤FIRST_INSIGHT_MAX_SYNTHESIS_CALLS 次（输入 12000 字截断、mini）
 *      产出 3–5 条条目 + ≤3 条建议（可点开始的首条消息）;
 *   ④ 写 notesByContext（insightDismissed → 整个写入静默跳过）+
 *      firstRunSuggestions（≤FIRST_INSIGHT_MAX_SUGGESTIONS）;
 *   ⑤ 每空间最多 FIRST_INSIGHT_MAX_RUNS_PER_SPACE 次（setupEntry.insightRunCount）。
 * 全程 progress 推送（reading[per source]/thinking/done/capped/empty/failed）;
 * 取消口（返回的 cancel()）; 总时长 FIRST_INSIGHT_MAX_TOTAL_MS 硬截止。
 *
 * Budget exhaustion mid-run → the partial entries still land (SETUP-10:
 * 达到上限即停) and the terminal state is 'capped'. Zero hits → 'empty'
 * (不出卡). Synthesis failure → 'failed' (notes untouched — 失败保留旧值).
 */

import {
  FIRST_INSIGHT_ITEMS_PER_SOURCE,
  FIRST_INSIGHT_MAX_RUNS_PER_SPACE,
  FIRST_INSIGHT_SNIPPET_MAX_CHARS,
  FIRST_INSIGHT_MAX_SUGGESTIONS,
  FIRST_INSIGHT_MAX_SYNTHESIS_CALLS,
  FIRST_INSIGHT_MAX_SYNTHESIS_INPUT_CHARS,
  FIRST_INSIGHT_MAX_TOTAL_MS,
  FIRST_INSIGHT_QUERIES_PER_SOURCE,
} from '@polo-ai/shared/config/first-insight-limits'
import type { FirstInsightProgress } from '@polo-ai/shared/protocol'
import type {
  FirstRunSuggestion,
  UserNoteEntry,
} from '@polo-ai/shared/config/first-run'

/** One connected data plane the engine may query. */
export interface FirstInsightSource {
  id: string
  search: (query: string) => Promise<Array<{ title: string; snippet?: string }>>
}

export interface FirstInsightEngineHost {
  /** The versioned context key (createProductSpaceContextKey). */
  contextKey: string
  /** Connected data planes only (the caller filters by connected). */
  sources: FirstInsightSource[]
  /** 最近 3 项目名 + 最近 2 会话标题，兜底空间名. */
  representativeQueries: () => Promise<string[]>
  /**
   * POO-516 修复轮（P1-6）: the candidate projects the synthesis may bind a
   * suggestion to — REAL ids from the space's visible projects. The prompt
   * lists them verbatim; any model-returned projectId outside the set is
   * stripped at parse (an invented id would flow straight into
   * createSession({projectId}) and blow up as PROJECT_CONTEXT_REQUIRED /
   * a foreign-project session).
   */
  candidateProjects?: () => Array<{ projectId: string; name: string }> | Promise<Array<{ projectId: string; name: string }>>
  /** The mini completion (runHeadlessCompletion-backed, V15). */
  runCompletion: (prompt: string) => Promise<string>
  /** POO-516 V14 (删除 ledger): the deleted insight fingerprint set — the
   * engine filters new entries whose id is in this set (删掉不补). */
  getDismissedIds: () => string[]
  getRunCount: () => number
  reserveRun: () => void
  markInsightDone: () => void
  /** The CURRENT notes list (the merge base for the insight write). */
  readNotes: () => UserNoteEntry[]
  /**
   * Replace the INSIGHT-sourced entries with `insightEntries` while keeping
   * every source:'user' entry (SETUP-08: the user's own notes survive).
   */
  writeInsightNotes: (insightEntries: UserNoteEntry[]) => void
  /**
   * POO-260 U-C9：记忆通道接通时的写入改道。提供时引擎把条目交给记忆链路
   * （批量应用、sourceKind='insight'、指纹抑制命中不入库——sink 内做）而
   * 不写 notesByContext；未提供（未登录/运营未配/开关缓存未知）→ 走原
   * notesByContext 路径（未登录窗口行为不变，MEM-41）。
   */
  writeToMemory?: (insightEntries: UserNoteEntry[]) => Promise<FirstInsightMemoryWriteOutcome>
  writeSuggestions: (suggestions: FirstRunSuggestion[]) => void
  progress: (p: FirstInsightProgress) => void
  now?: () => number
}

export interface FirstInsightRunHandle {
  cancel(): void
  done: Promise<'done' | 'capped' | 'empty' | 'failed' | 'cancelled'>
}

/**
 * POO-260 U-C9 — 记忆通道接通时的写入改道（D10/D9：首识引擎转为记忆沉淀的
 * 一个来源）。装配处（first-run.ts）在「已登录＋运营开＋该空间开关缓存为开」
 * 时提供此接缝；引擎只管把条目交出去，写入细节（抑制过滤＋批量应用）在
 * server-core 的 insight-reroute（逻辑不在装配处）。
 */
export interface FirstInsightMemoryWriteOutcome {
  /** 经批量应用入库的条数（含服务端 unchanged 幂等命中）。 */
  applied: number
  /** 指纹/文本抑制命中未入库的条数。 */
  suppressed: number
}

/** The entry/suggestion fingerprint (canonical text → stable hex id). */
export function noteFingerprint(text: string): string {
  const normalized = text.normalize('NFC').trim()
  const bytes = new TextEncoder().encode(normalized)
  let h1 = 0x811c9dc5
  for (let i = 0; i < bytes.length; i++) {
    h1 ^= bytes[i]!
    h1 = Math.imul(h1, 0x01000193) >>> 0
  }
  let h2 = (0x811c9dc5 ^ 0xa3c9a135) >>> 0
  for (let i = bytes.length - 1; i >= 0; i--) {
    h2 ^= bytes[i]!
    h2 = Math.imul(h2, 0x01000193) >>> 0
  }
  return `ins-${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`
}

interface RawHit {
  sourceId: string
  title: string
  snippet?: string
}

interface SynthesisResult {
  entries: string[]
  suggestions: Array<{ text: string; projectId?: string }>
}

/**
 * POO-516 修复轮（P1-6）: `candidateIds` — the ONLY projectIds a suggestion
 * may keep. An id the model invented (it was never shown real ids) is
 * STRIPPED here: the suggestion survives unbound (the front desk routes it)
 * instead of flowing into createSession with a foreign project id.
 */
function parseSynthesis(raw: string, candidateIds?: ReadonlySet<string>): SynthesisResult | null {
  const jsonText = raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
  let parsed: unknown
  try {
    parsed = JSON.parse(jsonText)
  } catch {
    return null
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
  const candidate = parsed as Record<string, unknown>
  const entries = Array.isArray(candidate['entries'])
    ? candidate['entries'].filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
    : []
  const suggestions = Array.isArray(candidate['suggestions'])
    ? candidate['suggestions']
        .filter((s): s is Record<string, unknown> => s && typeof s === 'object' && typeof (s as Record<string, unknown>).text === 'string' && ((s as Record<string, unknown>).text as string).trim().length > 0)
        .map(s => {
          const projectId = typeof s['projectId'] === 'string' ? s['projectId'] : undefined
          const allowed = projectId !== undefined && candidateIds?.has(projectId) === true
          return {
            text: s['text'] as string,
            ...(projectId !== undefined && allowed ? { projectId } : {}),
          }
        })
    : []
  if (entries.length === 0) return null
  return {
    entries: entries.slice(0, 5),
    suggestions: suggestions.slice(0, FIRST_INSIGHT_MAX_SUGGESTIONS),
  }
}

function buildSynthesisPrompt(hits: RawHit[], candidateProjects?: Array<{ projectId: string; name: string }>): string {
  const transcript = hits
    .map(hit => {
      const snippet = hit.snippet ? ` — ${hit.snippet.slice(0, FIRST_INSIGHT_SNIPPET_MAX_CHARS)}` : ''
      return `[${hit.sourceId}] ${hit.title}${snippet}`
    })
    .join('\n')
    .slice(0, FIRST_INSIGHT_MAX_SYNTHESIS_INPUT_CHARS)
  // POO-516 修复轮（P1-6）: the prompt carries the REAL candidate ids —
  // 「从候选项目里选」 was a lie before (the model invented ids it had never
  // seen and the parse accepted them verbatim).
  const projectBlock = candidateProjects && candidateProjects.length > 0
    ? [
        '候选项目（projectId 只能逐字从这里选，禁止编造）：',
        ...candidateProjects.map(p => `- projectId=${p.projectId} 名称=${p.name}`),
      ].join('\n')
    : '本空间没有可选项目：所有建议一律不带 projectId 字段。'
  return [
    '你是 Polo 的首次认识引擎。下面是用户连接的软件里最近的内容标题与片段。',
    '请归纳出对这个空间的 3–5 条初步了解（每条一句具体的观察，不要泛泛而谈），',
    '以及最多 3 条可以直接发给 Polo 开始工作的建议消息。',
    '每条建议附带一个 projectId（从候选项目里选）。',
    projectBlock,
    '只输出一个 JSON 对象，不要用代码块包裹：',
    '{"entries": ["…"], "suggestions": [{"text": "…", "projectId": "…"}]}',
    '',
    transcript,
  ].join('\n')
}

export function startFirstInsightRun(host: FirstInsightEngineHost): FirstInsightRunHandle {
  const now = host.now ?? Date.now
  let cancelled = false
  let settle: (state: 'done' | 'capped' | 'empty' | 'failed' | 'cancelled') => void = () => {}
  const done = new Promise<'done' | 'capped' | 'empty' | 'failed' | 'cancelled'>((resolve) => {
    settle = resolve
  })

  function cancel(): void {
    cancelled = true
  }

  const deadline = now() + FIRST_INSIGHT_MAX_TOTAL_MS
  const timeLeft = (): number => deadline - now()
  const expired = (): boolean => cancelled || timeLeft() <= 0

  void (async () => {
    try {
      // ⑤ 每空间最多跑 2 次 (SETUP-07 限额).
      if (host.getRunCount() >= FIRST_INSIGHT_MAX_RUNS_PER_SPACE) {
        settle('done')
        return
      }
      // R2 P2 (空跑不烧额度): the run is RESERVED only after the search phase
      // actually produced ≥1 hit — an EMPTY run (nothing connected / nothing
      // found) and a FAILED run (synthesis never landed) no longer consume
      // the per-space quota (「以后连上再补」can no longer be exhausted by
      // runs that never read anything).

      // ① 代表性查询词.
      const queries = (await host.representativeQueries()).filter(q => q.trim())
      if (queries.length === 0 || host.sources.length === 0) {
        host.progress({ state: 'empty' })
        settle('empty')
        return
      }

      // ② 每来源 ≤3 查询、≤8 条.
      const hits: RawHit[] = []
      let capped = false
      for (const source of host.sources) {
        if (expired()) { capped = true; break }
        host.progress({ state: 'reading', source: source.id })
        let queriesUsed = 0
        for (const query of queries) {
          // The per-source query limit is NORMAL (≤3 by design) — reaching
          // it just moves to the next source, never a capped state.
          if (queriesUsed >= FIRST_INSIGHT_QUERIES_PER_SOURCE) break
          if (expired()) { capped = true; break }
          queriesUsed += 1
          try {
            const results = await source.search(query)
            for (const result of results.slice(0, FIRST_INSIGHT_ITEMS_PER_SOURCE)) {
              if (!result.title?.trim()) continue
              hits.push({
                sourceId: source.id,
                title: result.title.trim(),
                ...(result.snippet?.trim() ? { snippet: result.snippet.trim() } : {}),
              })
            }
          } catch {
            // One source's search failure never kills the run.
          }
          if (timeLeft() <= 0) { capped = true; break }
        }
        if (capped) break
      }

      if (cancelled) { settle('cancelled'); return }
      if (hits.length === 0) {
        host.progress({ state: 'empty' })
        settle('empty')
        return
      }
      // ≥1 hit actually read → the run earns its slot in the quota.
      host.reserveRun()

      // ③ 归纳 (≤4 calls, ≤12000 chars, mini). P1-6: the candidate project
      // ids ride the prompt AND gate the parse — no invented projectIds.
      host.progress({ state: 'thinking' })
      const candidateProjects = (await host.candidateProjects?.()) ?? []
      const candidateIds = new Set(candidateProjects.map(p => p.projectId))
      let synthesis: SynthesisResult | null = null
      let synthesisCalls = 0
      while (synthesis === null && synthesisCalls < FIRST_INSIGHT_MAX_SYNTHESIS_CALLS && !expired()) {
        synthesisCalls += 1
        try {
          // POO-516 修复轮（P2 120s 硬截止）: the model call is RACED against
          // the run deadline — a hung completion used to blow the 120s budget
          // unchecked (expired() only guards BETWEEN calls).
          const remaining = timeLeft()
          const raw = await Promise.race([
            host.runCompletion(buildSynthesisPrompt(hits, candidateProjects)),
            new Promise<never>((_, reject) => {
              setTimeout(() => reject(new Error('first-insight deadline')), Math.max(remaining, 1))
            }),
          ])
          synthesis = parseSynthesis(raw, candidateIds)
        } catch {
          // Retry within the call budget; a deadline race lands here and the
          // loop condition ends the run.
        }
      }
      if (cancelled) { settle('cancelled'); return }
      if (!synthesis) {
        host.progress({ state: 'failed' })
        settle('failed')
        return
      }
      if (expired() || synthesisCalls >= FIRST_INSIGHT_MAX_SYNTHESIS_CALLS) capped = capped || timeLeft() <= 0

      // ④ 写 notesByContext + firstRunSuggestions (insightDismissed filter).
      const stamp = now()
      const insightEntries: UserNoteEntry[] = synthesis.entries.map(text => ({
        id: noteFingerprint(text),
        text,
        source: 'insight' as const,
        updatedAt: stamp,
      }))
      const suggestions: FirstRunSuggestion[] = synthesis.suggestions.map(s => ({
        id: noteFingerprint(s.text),
        text: s.text,
        ...(s.projectId !== undefined ? { projectId: s.projectId } : {}),
      }))
      // POO-516 V14 (删除 ledger): filter out entries whose fingerprint is
      // in the dismissed set — 删掉不补. The user's own notes survive.
      const dismissed = new Set(host.getDismissedIds())
      const filtered = insightEntries.filter(entry => !dismissed.has(entry.id))
      if (filtered.length > 0) {
        if (host.writeToMemory) {
          // POO-260 U-C9：记忆通道接通 → 改道记忆沉淀链路（批量应用，指纹
          // 抑制命中不入库）；不再写 notesByContext（迁移后本机该存储清空/
          // 冻结，回写只会制造孤儿）。写入失败与综合失败同语义＝'failed'
          // （本轮产出未落任何存储，如实报失败；每空间限额照常被消费）。
          try {
            await host.writeToMemory(filtered)
          } catch {
            if (!cancelled) {
              host.progress({ state: 'failed' })
              settle('failed')
            }
            return
          }
        } else {
          host.writeInsightNotes(filtered)
        }
      }
      if (suggestions.length > 0) host.writeSuggestions(suggestions)
      host.markInsightDone()

      host.progress({ state: capped ? 'capped' : 'done' })
      settle(capped ? 'capped' : 'done')
    } catch {
      if (!cancelled) {
        host.progress({ state: 'failed' })
        settle('failed')
      }
    }
  })()

  return { cancel, done }
}
