/**
 * POO-351 U1 — context budget report script tests.
 *
 * All fixtures are SYNTHETIC (temp directories, hand-written numbers). No real
 * conversation content is read or committed. Covers: per-request numbers,
 * turn-start identification and hit rate, session aggregate + miss totals,
 * first-request fixed-overhead reporting, non-reporting providers flagged as
 * unmeasurable, --compare two-group aggregation, and --capture character
 * composition parsed from a synthetic curl-style interceptor log.
 */
import { describe, it, expect, afterAll } from 'bun:test'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'

import {
  parseSessionRequests,
  analyzeRequests,
  analyzeSessionFile,
  analyzePathsIntoReport,
  resolveSessionFiles,
  groupTotals,
  formatReport,
  formatCompare,
  formatCapture,
  analyzeCaptureLog,
  parseArgs,
  parseCompactionEvents,
  formatSessionCompactionEvents,
} from '../context-budget/report.ts'

// ── Synthetic fixtures ─────────────────────────────────────────────────────

const tmpRoot = mkdtempSync(join(tmpdir(), 'polo-context-budget-test-'))

interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

const userEntry = () => ({ type: 'message', message: { role: 'user', content: 'synthetic user turn' } })
const toolEntry = (role: 'toolResult', content = 'synthetic tool result') => ({
  type: 'message',
  message: { role, content },
})
const assistantEntry = (usage: Usage, extra: Record<string, unknown> = {}) => ({
  type: 'message',
  message: {
    role: 'assistant',
    content: 'synthetic assistant text',
    provider: 'custom-endpoint',
    api: 'openai-completions',
    model: 'synthetic-model',
    usage: { ...usage, totalTokens: usage.input + usage.output + usage.cacheRead + usage.cacheWrite, cost: { total: 0 } },
    ...extra,
  },
})

function writeSessionFile(relPath: string, entries: unknown[]): string {
  const full = join(tmpRoot, relPath)
  mkdirSync(join(full, '..'), { recursive: true })
  writeFileSync(full, entries.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf-8')
  return full
}

// Session A: 2 user turns, 4 requests (pi-ai normalized usage: `input` already
// excludes `cacheRead` and `cacheWrite`). Turn starts are requests 1 and 3.
const SESSION_A_REQUESTS = [
  { input: 18774, output: 139, cacheRead: 8832, cacheWrite: 0 }, // turn start: total=27606, miss=18774
  { input: 500, output: 100, cacheRead: 27500, cacheWrite: 0 }, // total=28000, miss=500 (cacheRead > input is normal!)
  { input: 2000, output: 200, cacheRead: 26000, cacheWrite: 0 }, // turn start: total=28000, miss=2000
  { input: 100, output: 80, cacheRead: 27500, cacheWrite: 400 }, // total=28000, miss=500 (input + cacheWrite)
]
const sessionAFile = writeSessionFile('ws/sessions/sess-a/.pi-sessions/a.jsonl', [
  userEntry(),
  assistantEntry(SESSION_A_REQUESTS[0]!),
  assistantEntry(SESSION_A_REQUESTS[1]!),
  userEntry(),
  toolEntry('toolResult'),
  assistantEntry(SESSION_A_REQUESTS[2]!),
  assistantEntry(SESSION_A_REQUESTS[3]!),
])

// Session B: provider never reports cache usage.
const sessionBFile = writeSessionFile(
  'ws/sessions/nested/project-sessions/prj/sessions/sess-b/.pi-sessions/b.jsonl',
  [userEntry(), assistantEntry({ input: 1234, output: 20, cacheRead: 0, cacheWrite: 0 })]
)

afterAll(() => {
  try {
    rmSync(tmpRoot, { recursive: true, force: true })
  } catch {
    // best-effort cleanup of the temp fixture tree
  }
})

// ── Parsing ────────────────────────────────────────────────────────────────

describe('parseSessionRequests', () => {
  it('extracts per-request numbers and marks turn starts (first assistant request after each user)', () => {
    const file = writeSessionFile('single/one.jsonl', [
      userEntry(),
      assistantEntry(SESSION_A_REQUESTS[0]!),
      assistantEntry(SESSION_A_REQUESTS[1]!),
      userEntry(),
      assistantEntry(SESSION_A_REQUESTS[2]!),
      assistantEntry(SESSION_A_REQUESTS[3]!),
    ])
    const requests = parseSessionRequests(readFileSync(file, 'utf-8'))
    expect(requests.length).toBe(4)
    expect(requests.map((r) => r.isTurnStart)).toEqual([true, false, true, false])
    expect(requests[0]).toMatchObject({ input: 18774, output: 139, cacheRead: 8832, totalInput: 27606, miss: 18774 })
    expect(requests[1]).toMatchObject({ input: 500, cacheRead: 27500, totalInput: 28000, miss: 500 })
    expect(requests[2]).toMatchObject({ input: 2000, cacheRead: 26000, totalInput: 28000, miss: 2000 })
    expect(requests[3]).toMatchObject({ input: 100, cacheRead: 27500, cacheWrite: 400, totalInput: 28000, miss: 500 })
  })

  it('treats a file that opens with an assistant request as a turn start, tolerates malformed lines', () => {
    const requests = parseSessionRequests(
      [
        'not json at all',
        JSON.stringify(assistantEntry({ input: 100, output: 5, cacheRead: 0, cacheWrite: 0 })),
        JSON.stringify({ type: 'message', message: { role: 'toolResult', content: 'x' } }),
      ].join('\n')
    )
    expect(requests.length).toBe(1)
    expect(requests[0]!.isTurnStart).toBe(true)
  })

  it('skips failed/aborted assistant records with all-zero usage (error and aborted stopReasons)', () => {
    const requests = parseSessionRequests(
      [
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { stopReason: 'error' })),
        JSON.stringify(assistantEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { stopReason: 'aborted' })),
        JSON.stringify(assistantEntry({ input: 18774, output: 139, cacheRead: 8832, cacheWrite: 0 })),
      ].join('\n')
    )
    // The two dead placeholder records are gone; only the real request remains.
    expect(requests.length).toBe(1)
    expect(requests[0]).toMatchObject({ input: 18774, totalInput: 27606, output: 139 })
  })

  it('the successful retry after a failed record keeps isTurnStart:true and firstRequest stays real', () => {
    const reqs = parseSessionRequests(
      [
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { stopReason: 'error' })),
        JSON.stringify(assistantEntry({ input: 18774, output: 139, cacheRead: 8832, cacheWrite: 0 })),
        JSON.stringify(assistantEntry({ input: 500, output: 100, cacheRead: 27500, cacheWrite: 0 })),
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { stopReason: 'aborted' })),
        JSON.stringify(assistantEntry({ input: 2000, output: 200, cacheRead: 26000, cacheWrite: 0 })),
      ].join('\n')
    )
    // Both surviving requests are turn starts: the zero-usage records never
    // cleared the awaiting marker.
    expect(reqs.map((r) => r.isTurnStart)).toEqual([true, false, true])
    const stats = analyzeRequests(reqs)
    expect(stats.requestCount).toBe(3)
    // firstRequest points at the real first success, never a zeroed record.
    expect(stats.firstRequest).toEqual({
      totalInput: 27606,
      input: 18774,
      cacheRead: 8832,
      cacheWrite: 0,
      miss: 18774,
    })
  })

  it('a mid-turn failed record does not resurrect the turn-start marker', () => {
    const reqs = parseSessionRequests(
      [
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 18774, output: 139, cacheRead: 8832, cacheWrite: 0 })),
        JSON.stringify(assistantEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, { stopReason: 'error' })),
        JSON.stringify(assistantEntry({ input: 500, output: 100, cacheRead: 27500, cacheWrite: 0 })),
      ].join('\n')
    )
    expect(reqs.map((r) => r.isTurnStart)).toEqual([true, false])
  })

  it('POO-480: sessions containing custom_message entries (worker turn reminders) parse without error and produce no phantom requests', () => {
    // The auto-continuation reminders persist as `custom_message` entries
    // (display:false) — NOT `message` entries. The parser must skip them
    // silently (report.ts: 非 message 条目跳过) without treating them as
    // user turns (which would wrongly flip the next assistant request into a
    // turn start) or failing the parse.
    const reminderEntry = {
      type: 'custom_message',
      customType: 'polo.turn-reminder',
      content: '<system-reminder>Your previous reply reached its output limit…</system-reminder>',
      display: false,
      details: { kind: 'continue' },
    }
    const reqs = parseSessionRequests(
      [
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 18774, output: 139, cacheRead: 8832, cacheWrite: 0 })),
        JSON.stringify(reminderEntry),
        JSON.stringify(assistantEntry({ input: 500, output: 100, cacheRead: 27500, cacheWrite: 0 })),
        JSON.stringify(reminderEntry),
      ].join('\n')
    )
    expect(reqs.length).toBe(2)
    // The reminders did not reset the turn-start marker: only the FIRST
    // request is a turn start.
    expect(reqs.map((r) => r.isTurnStart)).toEqual([true, false])
    // And the whole-file path stays green end to end.
    const file = writeSessionFile('reminders/.pi-sessions/with-reminders.jsonl', [
      userEntry(),
      assistantEntry({ input: 18774, output: 139, cacheRead: 8832, cacheWrite: 0 }),
      reminderEntry,
      assistantEntry({ input: 500, output: 100, cacheRead: 27500, cacheWrite: 0 }),
    ])
    const analysis = analyzeSessionFile(file)
    expect(analysis.requestCount).toBe(2)
    expect(() => formatReport(analyzePathsIntoReport([file]))).not.toThrow()
  })
})

// ── Analysis: session A ────────────────────────────────────────────────────

describe('analyzeRequests / analyzeSessionFile (session A)', () => {
  const analysis = analyzeSessionFile(sessionAFile)

  it('computes the per-request numbers (pi-ai normalized semantics)', () => {
    expect(analysis.requestCount).toBe(4)
    expect(analysis.requests.map((r) => r.totalInput)).toEqual([27606, 28000, 28000, 28000])
    expect(analysis.requests.map((r) => r.miss)).toEqual([18774, 500, 2000, 500])
  })

  it('aggregates the session: hit rate is ΣcacheRead/ΣtotalInput (always in [0,1]), miss is Σ(input+cacheWrite)', () => {
    expect(analysis.totals).toEqual({
      input: 21374, // 18774+500+2000+100
      totalInput: 111606, // 27606+28000+28000+28000
      output: 519, // 139+100+200+80
      cacheRead: 89832, // 8832+27500+26000+27500
      cacheWrite: 400,
      miss: 21774, // 18774+500+2000+500
    })
    expect(analysis.totals.miss + analysis.totals.cacheRead).toBe(analysis.totals.totalInput)
    expect(analysis.aggregateHitRate).toBeCloseTo(89832 / 111606, 12)
    expect(analysis.aggregateHitRate!).toBeLessThanOrEqual(1)
    expect(analysis.cacheReported).toBe(true)
  })

  it('identifies turn starts and their hit rate, max and total miss', () => {
    expect(analysis.turnStart).toEqual({
      count: 2,
      input: 20774, // 18774+2000
      totalInput: 55606, // 27606+28000
      cacheRead: 34832, // 8832+26000
      cacheWrite: 0,
      hitRate: 34832 / 55606,
      missMax: 18774,
      missSum: 20774, // 18774+2000
    })
  })

  it('reports the first request totalInput as the fixed-overhead estimate without inventing numbers', () => {
    expect(analysis.firstRequest).toEqual({
      totalInput: 27606,
      input: 18774,
      cacheRead: 8832,
      cacheWrite: 0,
      miss: 18774,
    })
    const text = formatReport(analyzePathsIntoReport([sessionAFile]))
    expect(text).toContain('首次请求的总输入，对话内容极少时可近似视为固定开销')
    expect(text).toContain('总输入 27606 (命中 8832, 未命中 18774)')
  })
})

// ── Non-reporting provider ─────────────────────────────────────────────────

describe('provider that never reports cache usage (session B)', () => {
  it('is flagged cacheReported:false instead of a 0% conclusion', () => {
    const analysis = analyzeSessionFile(sessionBFile)
    expect(analysis.cacheReported).toBe(false)
    expect(analysis.aggregateHitRate).toBe(0) // raw number stays in machine-readable output
    const text = formatReport(analyzePathsIntoReport([sessionBFile]))
    expect(text).toContain('服务商未上报缓存用量（无法测量）')
    expect(text).toContain('cacheRead=0 且 cacheWrite=0')
    // The text must not present "0.0%" as a hit-rate conclusion for this session.
    expect(text).not.toContain('命中率 0.0%')
    // The summary must show 无法测量 rather than a percentage.
    expect(text).toContain('聚合命中率: 服务商未上报缓存用量（无法测量）')
  })

  it('a session with cacheWrite>0 but cacheRead=0 still counts as reported and counts cacheWrite as miss', () => {
    const stats = analyzeRequests([
      { input: 100, output: 1, cacheRead: 0, cacheWrite: 50, totalInput: 150, miss: 150, isTurnStart: true },
    ])
    expect(stats.cacheReported).toBe(true)
    expect(stats.totals.miss).toBe(150)
    expect(stats.aggregateHitRate).toBe(0)
  })

  it('high cache-hit rows where cacheRead > input yield hitRate strictly in (0.5, 1]', () => {
    const reqs = parseSessionRequests(
      [
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 3166, output: 280, cacheRead: 27904, cacheWrite: 0 })),
        JSON.stringify(userEntry()),
        JSON.stringify(assistantEntry({ input: 1000, output: 200, cacheRead: 30000, cacheWrite: 0 })),
      ].join('\n')
    )
    const stats = analyzeRequests(reqs)
    expect(stats.totals.totalInput).toBe(3166 + 27904 + 1000 + 30000)
    expect(stats.totals.miss).toBe(4166)
    expect(stats.aggregateHitRate).toBeCloseTo((27904 + 30000) / (3166 + 27904 + 1000 + 30000), 12)
    expect(stats.aggregateHitRate!).toBeGreaterThan(0.9)
    expect(stats.aggregateHitRate!).toBeLessThanOrEqual(1)
  })
})

// ── Path resolution ────────────────────────────────────────────────────────

describe('resolveSessionFiles', () => {
  it('recursively finds .pi-sessions/*.jsonl under a workspace dir (incl. project-sessions nesting)', () => {
    const files = resolveSessionFiles([join(tmpRoot, 'ws')])
    expect(files.length).toBe(2)
    expect(files.some((f) => f.endsWith('sess-a/.pi-sessions/a.jsonl'))).toBe(true)
    expect(files.some((f) => f.endsWith('sess-b/.pi-sessions/b.jsonl'))).toBe(true)
  })

  it('accepts a session dir directly and a bare .jsonl file, and dedupes', () => {
    expect(resolveSessionFiles([join(tmpRoot, 'ws/sessions/sess-a')])).toEqual([sessionAFile])
    expect(resolveSessionFiles([sessionAFile, sessionAFile])).toEqual([sessionAFile])
  })

  it('accepts a .pi-sessions directory passed directly', () => {
    const piDir = join(tmpRoot, 'ws/sessions/sess-a/.pi-sessions')
    expect(resolveSessionFiles([piDir])).toEqual([sessionAFile])
  })

  it('normalizes and dedupes the same path across spellings (trailing slash, dot segments, dir+file mix)', () => {
    const piDir = join(tmpRoot, 'ws/sessions/sess-a/.pi-sessions')
    const files = resolveSessionFiles([
      piDir,
      `${piDir}/`,
      join(tmpRoot, 'ws/sessions/sess-a/../sess-a/.pi-sessions'),
      sessionAFile,
      join(tmpRoot, 'ws/sessions/sess-a', '.pi-sessions', 'a.jsonl'),
    ])
    expect(files).toEqual([sessionAFile])
  })

  it('skips symlinked directories during recursion (no loop, no duplicates)', () => {
    // A self-referencing loop: ws/loop → ws. Without symlink skipping the
    // recursion would never terminate; with it, the result is unchanged.
    const ws = join(tmpRoot, 'ws')
    const loop = join(ws, 'loop')
    try {
      symlinkSync(ws, loop, 'dir')
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
    }
    const files = resolveSessionFiles([ws])
    expect(files.length).toBe(2)
    expect(files.some((f) => f.endsWith('sess-a/.pi-sessions/a.jsonl'))).toBe(true)
    expect(files.some((f) => f.endsWith('sess-b/.pi-sessions/b.jsonl'))).toBe(true)
    // Nothing was collected twice through the loop link.
    expect(new Set(files).size).toBe(files.length)
  })

  it('ignores a non-directory .pi-sessions entry and keeps searching recursively', () => {
    // A FILE named .pi-sessions must not shadow the real recursive search.
    const plain = join(tmpRoot, 'plainws')
    mkdirSync(join(plain, 'nested'), { recursive: true })
    writeFileSync(join(plain, '.pi-sessions'), 'not a dir', 'utf-8')
    mkdirSync(join(plain, 'nested', '.pi-sessions'), { recursive: true })
    writeFileSync(join(plain, 'nested', '.pi-sessions', 'n.jsonl'), '', 'utf-8')
    const files = resolveSessionFiles([plain])
    expect(files).toEqual([join(plain, 'nested', '.pi-sessions', 'n.jsonl')])
  })

  it('rejects missing paths and non-jsonl files', () => {
    expect(() => resolveSessionFiles([join(tmpRoot, 'missing')])).toThrow()
    const notJsonl = join(tmpRoot, 'ws', 'not-a-session.txt')
    writeFileSync(notJsonl, 'x', 'utf-8')
    expect(() => resolveSessionFiles([notJsonl])).toThrow()
  })
})

// ── --compare two-group aggregation ────────────────────────────────────────

describe('--compare group aggregation', () => {
  const offFile = writeSessionFile('cmp/off/.pi-sessions/off.jsonl', [
    userEntry(),
    assistantEntry({ input: 5000, output: 50, cacheRead: 0, cacheWrite: 0 }),
    userEntry(),
    assistantEntry({ input: 6000, output: 60, cacheRead: 0, cacheWrite: 0 }),
  ])
  const onFile = writeSessionFile('cmp/on/.pi-sessions/on.jsonl', [
    userEntry(),
    assistantEntry({ input: 200, output: 50, cacheRead: 4800, cacheWrite: 0 }),
    userEntry(),
    assistantEntry({ input: 100, output: 60, cacheRead: 5900, cacheWrite: 0 }),
  ])

  it('aggregates each group and renders them side by side', () => {
    const off = groupTotals([analyzeSessionFile(offFile)])
    const on = groupTotals([analyzeSessionFile(onFile)])

    expect(off.aggregateHitRate).toBe(0)
    expect(off.turnStart).toEqual({
      count: 2,
      input: 11000,
      totalInput: 11000,
      cacheRead: 0,
      cacheWrite: 0,
      hitRate: 0,
      missMax: 6000,
      missSum: 11000,
    })
    expect(on.aggregateHitRate).toBeCloseTo(10700 / 11000, 12)
    expect(on.turnStart).toEqual({
      count: 2,
      input: 300,
      totalInput: 11000,
      cacheRead: 10700,
      cacheWrite: 0,
      hitRate: 10700 / 11000,
      missMax: 200,
      missSum: 300,
    })

    const text = formatCompare(off, on)
    expect(text).toContain('两态对比（关闭 vs 开启）')
    // The off fixture never reports cache usage → no hit-rate conclusion, just raw numbers.
    expect(text).toContain('无法测量            97.3%')
    expect(text).toContain('97.3%') // 10700/11000 on the on side
    expect(text).toContain('11000')
    expect(text).toContain('300')
  })

  it('multiple pairs fold into the same two groups', () => {
    const offA = analyzeSessionFile(offFile)
    const offB = analyzeSessionFile(sessionBFile) // also a "closed-state" sample
    const on = groupTotals([analyzeSessionFile(onFile), analyzeSessionFile(onFile)])
    const off = groupTotals([offA, offB])
    expect(off.sessionCount).toBe(2)
    expect(off.totals.input).toBe(11000 + 1234)
    expect(on.sessionCount).toBe(2)
  })

  it('arg parser accepts repeated --compare pairs', () => {
    const args = parseArgs(['--compare', 'a', 'b', '--compare', 'c', 'd', '--json'])
    expect(args.comparePairs).toEqual([
      { off: 'a', on: 'b' },
      { off: 'c', on: 'd' },
    ])
    expect(args.json).toBe(true)
  })

  it('arg parser rejects missing or dash-prefixed flag values', () => {
    expect(() => parseArgs(['--capture'])).toThrow(/--capture/)
    expect(() => parseArgs(['--capture', '-log.txt'])).toThrow(/--capture/)
    expect(() => parseArgs(['--compare', 'only-one'])).toThrow(/--compare/)
    expect(() => parseArgs(['--compare', '-a', 'b'])).toThrow(/--compare/)
    expect(() => parseArgs(['--compare', 'a', '-b'])).toThrow(/--compare/)
  })

  it('arg parser rejects mixing --compare with positional paths or --capture', () => {
    expect(() => parseArgs(['some/path', '--compare', 'a', 'b'])).toThrow(/混用/)
    expect(() => parseArgs(['--capture', 'log.txt', '--compare', 'a', 'b'])).toThrow(/混用/)
    // --help only sets the marker; it must stay usable in any combination.
    expect(parseArgs(['--help', '--compare', 'a', 'b']).paths).toEqual([''])
  })
})

// ── Group totals: reported / unreported / zero-request sessions ────────────

describe('groupTotals: reported/unreported/zero-request sessions', () => {
  // A session with user entries but zero assistant usage records.
  const emptyFile = writeSessionFile('empty/.pi-sessions/empty.jsonl', [
    userEntry(),
    toolEntry('toolResult'),
  ])
  // Same numbers as the --compare fixtures above, written as standalone files
  // so this describe owns its fixtures.
  const reportedSession = analyzeSessionFile(
    writeSessionFile('mix/reported/.pi-sessions/r.jsonl', [
      userEntry(),
      assistantEntry({ input: 200, output: 50, cacheRead: 4800, cacheWrite: 0 }),
      userEntry(),
      assistantEntry({ input: 100, output: 60, cacheRead: 5900, cacheWrite: 0 }),
    ])
  )
  const unreportedSession = analyzeSessionFile(
    writeSessionFile('mix/unreported/.pi-sessions/u.jsonl', [
      userEntry(),
      assistantEntry({ input: 5000, output: 50, cacheRead: 0, cacheWrite: 0 }),
      userEntry(),
      assistantEntry({ input: 6000, output: 60, cacheRead: 0, cacheWrite: 0 }),
    ])
  )

  it('counts reported/unreported sessions and never counts zero-request ones', () => {
    const zero = analyzeSessionFile(emptyFile)
    expect(zero.requestCount).toBe(0)
    expect(zero.cacheReported).toBe(false)

    const mixed = groupTotals([reportedSession, unreportedSession, zero])
    expect(mixed.sessionCount).toBe(3)
    expect(mixed.requestCount).toBe(4)
    expect(mixed.reportedSessionCount).toBe(1)
    expect(mixed.unreportedSessionCount).toBe(1)

    const onlyZero = groupTotals([zero, zero])
    expect(onlyZero.reportedSessionCount).toBe(0)
    expect(onlyZero.unreportedSessionCount).toBe(0)
  })

  it('mixed group: hit rates are computed over the reported subset only', () => {
    const mixed = groupTotals([reportedSession, unreportedSession])
    expect(mixed.cacheReported).toBe(true)
    // Reported subset only: 10700/11000 — NOT dragged down by the unreported
    // session's 0/11000 (which would give 10700/22000 ≈ 48.6%).
    expect(mixed.aggregateHitRate).toBeCloseTo(10700 / 11000, 12)
    expect(mixed.turnStart?.hitRate).toBeCloseTo(10700 / 11000, 12)
    // Raw totals still cover every session.
    expect(mixed.totals.totalInput).toBe(22000)
    expect(mixed.totals.cacheRead).toBe(10700)
  })

  it('mixed group: text output warns that only reported sessions are measured', () => {
    const mixed = groupTotals([reportedSession, unreportedSession])
    const text = formatReport({ sessions: [reportedSession, unreportedSession], totals: mixed })
    expect(text).toContain('组内有 1 个会话未上报缓存用量，命中率仅按已上报的 1 个会话统计')
    // And the rate shown is the subset rate, not the all-session rate.
    expect(text).toContain('97.3%')
    expect(text).not.toContain('48.6%')
  })

  it('all-unreported group keeps the 无法测量 wording and reports no subset warning', () => {
    const group = groupTotals([unreportedSession])
    expect(group.cacheReported).toBe(false)
    expect(group.aggregateHitRate).toBe(0) // raw number stays machine-readable
    expect(group.reportedSessionCount).toBe(0)
    expect(group.unreportedSessionCount).toBe(1)
    const text = formatReport({ sessions: [unreportedSession], totals: group })
    expect(text).toContain('聚合命中率: 服务商未上报缓存用量（无法测量）')
    expect(text).not.toContain('命中率仅按已上报的')
  })

  it('zero-request group shows 无请求 instead of the unreported-provider note', () => {
    const zero = analyzeSessionFile(emptyFile)
    const group = groupTotals([zero])
    const text = formatReport({ sessions: [zero], totals: group })
    expect(text).toContain('聚合命中率: 无请求')
    expect(text).not.toContain('服务商未上报缓存用量')

    const compareText = formatCompare(group, groupTotals([reportedSession]))
    expect(compareText.split('\n').some((l) => l.startsWith('  聚合命中率') && l.includes('n/a'))).toBe(true)
    // No "cannot measure" conclusion for the zero-request side…
    expect(compareText).not.toContain('服务商未上报缓存用量（无法测量）的组不给命中率结论')
    // …and no mixed-subset warning (there are no unreported sessions either).
    expect(compareText).not.toContain('命中率仅按已上报的')
  })
})

// ── --capture composition ──────────────────────────────────────────────────

const SKILL_BLOCK = '<native_skill_discovery>DISCOVERYBODY</native_skill_discovery>'

/** Wrap a request body into the curl-formatted interceptor.log line shape. */
function curlLine(body: Record<string, unknown>): string {
  const json = JSON.stringify(body).split(`'`).join(`'\\''`)
  return `-d '${json}' \\`
}

describe('--capture request-body composition', () => {
  const body1 = {
    messages: [
      { role: 'system', content: 'You are Polo AI. System prompt body.' },
      {
        role: 'user',
        content: [
          { type: 'text', text: 'hello user ' },
          { type: 'text', text: SKILL_BLOCK },
        ],
      },
      { role: 'assistant', content: 'assistant reply' },
    ],
    tools: [
      { name: 'tool_a', description: 'alpha tool' },
      { name: 'tool_b', description: 'beta tool' },
    ],
  }
  const body2 = {
    messages: [
      { role: 'system', content: 'Sys two' },
      { role: 'user', content: `user says it's TOPSECRETWORD here` },
    ],
    tools: [{ name: 'tool_c', description: `o'clock tool` }],
  }
  const logText = [
    '# interceptor synthetic fixture',
    curlLine(body1),
    '',
    curlLine(body2),
    'unrelated line',
  ].join('\n')

  const analysis = analyzeCaptureLog(logText)
  const toolChars =
    JSON.stringify(body1.tools[0]).length +
    JSON.stringify(body1.tools[1]).length +
    JSON.stringify(body2.tools[0]).length

  it('parses both request bodies and counts characters per category exactly', () => {
    expect(analysis.requestCount).toBe(2)
    expect(analysis.unparsedLines).toBe(0)
    expect(analysis.chars.tools).toBe(toolChars)
    // system: body1 system + body2 system
    expect(analysis.chars.system).toBe('You are Polo AI. System prompt body.'.length + 'Sys two'.length)
    // skill discovery blocks (tags included), counted once
    expect(analysis.chars.skillDiscovery).toBe(SKILL_BLOCK.length)
    // history: everything else (skill blocks removed from the message text)
    expect(analysis.chars.history).toBe(
      'hello user '.length +
        'assistant reply'.length +
        `user says it's TOPSECRETWORD here`.length
    )
    expect(analysis.chars.total).toBe(
      analysis.chars.tools + analysis.chars.system + analysis.chars.skillDiscovery + analysis.chars.history
    )
  })

  it('percentages sum to ~100 and the formatted output leaks no content', () => {
    const sum =
      analysis.percent.tools + analysis.percent.system + analysis.percent.skillDiscovery + analysis.percent.history
    expect(sum).toBeCloseTo(100, 6)
    const text = formatCapture(analysis)
    expect(text).toContain('工具定义')
    expect(text).toContain('系统提示词')
    expect(text).toContain('技能目录/发现块')
    expect(text).toContain('历史')
    expect(text).toContain(String(analysis.chars.total))
    // Content from the log bodies must never appear in the output.
    expect(text).not.toContain('TOPSECRETWORD')
    expect(text).not.toContain('DISCOVERYBODY')
    expect(text).not.toContain('Polo AI. System prompt body')
  })

  it('recognizes Anthropic array-style system blocks and <skill_catalog> blocks', () => {
    const catalogBlock = '<skill_catalog>alpha: one-liner</skill_catalog>'
    const anthropicBody = {
      system: [
        { type: 'text', text: 'System block text.' },
        { type: 'text', text: catalogBlock },
      ],
      messages: [{ role: 'user', content: 'hi' }],
      tools: [{ name: 'load_tools' }],
    }
    const result = analyzeCaptureLog(curlLine(anthropicBody))
    expect(result.chars.system).toBe('System block text.'.length)
    expect(result.chars.skillDiscovery).toBe(catalogBlock.length)
    expect(result.chars.history).toBe('hi'.length)
  })

  it('tolerates torn lines and counts them as unparsed', () => {
    const torn = `-d '{{"tools": [} \\` // deliberately invalid JSON
    const result = analyzeCaptureLog(`${curlLine(body1)}\n${torn}`)
    expect(result.requestCount).toBe(1)
    expect(result.unparsedLines).toBe(1)
  })

  it('counts Anthropic tool_result (string and array), tool_use and thinking blocks', () => {
    const anthropicBody = {
      model: 'claude-synthetic',
      system: 'sys',
      tools: [{ name: 'synthetic_tool', description: 'd' }],
      messages: [
        { role: 'user', content: 'user question' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'thinking text chars' },
            { type: 'tool_use', id: 'tu1', name: 'synthetic_tool', input: { a: 1, b: 'x' } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tu1', content: 'plain tool result' },
            { type: 'tool_result', tool_use_id: 'tu2', content: [{ type: 'text', text: 'array tool result' }] },
          ],
        },
      ],
    }
    const result = analyzeCaptureLog(curlLine(anthropicBody))
    expect(result.requestCount).toBe(1)
    expect(result.chars.tools).toBe(JSON.stringify(anthropicBody.tools[0]).length)
    expect(result.chars.system).toBe('sys'.length)
    expect(result.chars.history).toBe(
      'user question'.length +
        'thinking text chars'.length +
        'synthetic_tool'.length +
        JSON.stringify({ a: 1, b: 'x' }).length +
        'plain tool result'.length +
        'array tool result'.length
    )
    // No content leaks through the formatted output.
    const text = formatCapture(result)
    expect(text).not.toContain('plain tool result')
    expect(text).not.toContain('array tool result')
    expect(text).not.toContain('thinking text chars')
  })

  it('counts OpenAI tool_calls and reasoning_content', () => {
    const toolCall = { id: 'call_1', type: 'function', function: { name: 'synthetic_fn', arguments: '{"x":1}' } }
    const openaiBody = {
      model: 'gpt-synthetic',
      messages: [
        { role: 'user', content: 'hi there' },
        {
          role: 'assistant',
          content: 'assistant text',
          reasoning_content: 'reasoning trace chars',
          tool_calls: [toolCall],
        },
      ],
    }
    const result = analyzeCaptureLog(curlLine(openaiBody))
    expect(result.requestCount).toBe(1)
    expect(result.chars.tools).toBe(0)
    expect(result.chars.system).toBe(0)
    expect(result.chars.history).toBe(
      'hi there'.length + 'assistant text'.length + 'reasoning trace chars'.length + JSON.stringify(toolCall).length
    )
    const text = formatCapture(result)
    expect(text).not.toContain('reasoning trace')
    expect(text).not.toContain('synthetic_fn')
  })

  it('counts OpenAI Responses function_call items (name + arguments) and function_call_output', () => {
    const responsesBody = {
      model: 'gpt-responses-synthetic',
      instructions: 'responses sys',
      input: [
        { role: 'user', content: 'ask once' },
        { type: 'function_call', call_id: 'call_1', name: 'synthetic_fn', arguments: '{"y":2}' },
        { type: 'function_call_output', call_id: 'call_1', output: '{"ok":true}' },
      ],
    }
    const result = analyzeCaptureLog(curlLine(responsesBody))
    expect(result.requestCount).toBe(1)
    // instructions land in the system bucket
    expect(result.chars.system).toBe('responses sys'.length)
    // function_call: name + arguments; function_call_output: serialized output text
    expect(result.chars.history).toBe(
      'ask once'.length + 'synthetic_fn'.length + '{"y":2}'.length + '{"ok":true}'.length
    )
    const text = formatCapture(result)
    expect(text).not.toContain('synthetic_fn')
  })

  it('ignores non-LLM JSON POSTs (neither requests nor unparsed lines)', () => {
    const adminBody = { ok: true, id: 7, user: { email: 'someone@example.com' } }
    const oauthBody = { access_token: 'x', token_type: 'bearer' }
    const logText = [
      curlLine(body1),
      curlLine(adminBody),
      curlLine(oauthBody),
      `-d '{{"ok": [} \\`, // torn line still counts as unparsed
    ].join('\n')
    const result = analyzeCaptureLog(logText)
    expect(result.requestCount).toBe(1) // only body1
    expect(result.unparsedLines).toBe(1) // only the torn line
    const text = formatCapture(result)
    expect(text).not.toContain('someone@example.com')
    expect(text).not.toContain('access_token')
  })
})

// ── CLI end-to-end (real process, --json) ──────────────────────────────────

describe('CLI end-to-end', () => {
  const scriptPath = join(import.meta.dir, '..', 'context-budget', 'report.ts')

  it('reports a workspace directory as machine-readable JSON', () => {
    const run = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'ws'), '--json'], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(run.exitCode).toBe(0)
    const parsed = JSON.parse(run.stdout.toString())
    expect(parsed.sessions.length).toBe(2)
    expect(parsed.totals.requestCount).toBe(5) // 4 + 1
    expect(parsed.totals.totals.totalInput).toBe(111606 + 1234)
    expect(parsed.sessions.find((s: { file: string }) => s.file.endsWith('b.jsonl')).cacheReported).toBe(false)
  })

  it('renders the text report for a session dir', () => {
    const run = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'ws/sessions/sess-a')], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(run.exitCode).toBe(0)
    const text = run.stdout.toString()
    expect(text).toContain('上下文用量报告')
    expect(text).toContain('轮次起点')
    expect(text).toContain('80.5%') // 89832/111606
  })

  it('supports combining <path> with --capture <interceptor.log>', () => {
    const logFile = join(tmpRoot, 'combined-interceptor.log')
    const sampleBody = {
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
      ],
      tools: [{ name: 't1' }],
    }
    writeFileSync(logFile, curlLine(sampleBody) + '\n', 'utf-8')
    const run = Bun.spawnSync(
      [process.execPath, scriptPath, join(tmpRoot, 'ws/sessions/sess-a'), '--capture', logFile, '--json'],
      {
        cwd: join(import.meta.dir, '..', '..'),
        stdout: 'pipe',
        stderr: 'pipe',
      }
    )
    expect(run.exitCode).toBe(0)
    const parsed = JSON.parse(run.stdout.toString())
    expect(parsed.sessions.length).toBe(1)
    expect(parsed.capture.requestCount).toBe(1)
  })

  it('exits non-zero with a message for a bad path', () => {
    const run = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'does-not-exist')], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(run.exitCode).toBe(1)
    expect(run.stderr.toString()).toContain('路径不存在')
  })

  it('--compare folds overlapping pairs into deduplicated groups', () => {
    // The off side sees `ws` (2 files) AND the sess-a .pi-sessions dir (the
    // same a.jsonl again) — the overlap must count once, so 2 files, not 3.
    const run = Bun.spawnSync(
      [
        process.execPath,
        scriptPath,
        '--compare',
        join(tmpRoot, 'ws'),
        join(tmpRoot, 'ws'),
        '--compare',
        join(tmpRoot, 'ws/sessions/sess-a/.pi-sessions'),
        join(tmpRoot, 'ws'),
        '--json',
      ],
      { cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' }
    )
    expect(run.exitCode).toBe(0)
    const parsed = JSON.parse(run.stdout.toString())
    expect(parsed.compare.off.sessionCount).toBe(2)
    expect(parsed.compare.on.sessionCount).toBe(2)
    expect(parsed.compare.off.requestCount).toBe(5) // 4 + 1, not 5 + 1 via the overlap
  })

  it('exits non-zero when --compare is mixed with positional paths or --capture', () => {
    const mixedPath = Bun.spawnSync(
      [process.execPath, scriptPath, join(tmpRoot, 'ws'), '--compare', join(tmpRoot, 'ws'), join(tmpRoot, 'ws')],
      { cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' }
    )
    expect(mixedPath.exitCode).toBe(1)
    expect(mixedPath.stderr.toString()).toContain('混用')

    const mixedCapture = Bun.spawnSync(
      [process.execPath, scriptPath, '--capture', 'log.txt', '--compare', 'a', 'b'],
      { cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' }
    )
    expect(mixedCapture.exitCode).toBe(1)
    expect(mixedCapture.stderr.toString()).toContain('混用')
  })

  it('exits non-zero when a flag value is missing or dash-prefixed', () => {
    const missingCompare = Bun.spawnSync([process.execPath, scriptPath, '--compare', join(tmpRoot, 'ws')], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(missingCompare.exitCode).toBe(1)
    expect(missingCompare.stderr.toString()).toContain('--compare')

    const dashCapture = Bun.spawnSync([process.execPath, scriptPath, '--capture', '-x'], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(dashCapture.exitCode).toBe(1)
    expect(dashCapture.stderr.toString()).toContain('--capture')
  })
})

// ── POO-568 A4: --events 压缩事件对账 ──────────────────────────────────────

describe('parseCompactionEvents — 压缩事件与下一请求配对', () => {
  const envelopeEntry = {
    type: 'custom',
    customType: 'polo.compaction-event',
    id: 'e1',
    parentId: null,
    timestamp: '2026-12-27T00:00:01.000Z',
    data: {
      kind: 'envelope',
      toolName: 'bash',
      path: '/tmp/sess/long_responses/2026-12-27_bash_.txt',
      bytes: 48000,
      estTokens: 12000,
    },
  }
  const microcompactEntry = {
    type: 'custom',
    customType: 'polo.compaction-event',
    id: 'e2',
    parentId: null,
    timestamp: '2026-12-27T00:00:02.000Z',
    data: {
      kind: 'microcompact',
      clearedToolCallIds: ['call_a', 'call_b'],
      files: ['/tmp/sess/long_responses/cleared_call_a.txt', '/tmp/sess/long_responses/cleared_call_b.txt'],
      tokensSaved: 2400,
    },
  }
  const compactionEntry = {
    type: 'compaction',
    id: 'e3',
    parentId: null,
    timestamp: '2026-12-27T00:00:03.000Z',
    summary: 'synthetic summary',
    firstKeptEntryId: 'x',
    tokensBefore: 110000,
  }

  it('envelope / microcompact / compaction 各自配上其后第一个请求的用量', () => {
    const content = [
      userEntry(),
      assistantEntry({ input: 20000, output: 100, cacheRead: 5000, cacheWrite: 0 }),
      envelopeEntry,
      assistantEntry({ input: 500, output: 200, cacheRead: 25000, cacheWrite: 0 }),
      microcompactEntry,
      assistantEntry({ input: 300, output: 150, cacheRead: 24000, cacheWrite: 100 }),
      compactionEntry,
      assistantEntry({ input: 9000, output: 400, cacheRead: 3000, cacheWrite: 0 }),
    ].map((e) => JSON.stringify(e)).join('\n')

    const rows = parseCompactionEvents(content)
    expect(rows.map((r) => r.kind)).toEqual(['envelope', 'microcompact', 'compaction'])
    expect(rows[0]!.detail).toContain('envelope tool=bash bytes=48000 estTokens=12000')
    expect(rows[0]!.detail).toContain('/tmp/sess/long_responses/2026-12-27_bash_.txt')
    expect(rows[0]!.nextRequest).toEqual({ totalInput: 25500, cacheRead: 25000, miss: 500, output: 200 })
    expect(rows[1]!.detail).toContain('microcompact cleared=2 tokensSaved=2400 files=2')
    expect(rows[1]!.nextRequest).toEqual({ totalInput: 24400, cacheRead: 24000, miss: 400, output: 150 })
    // The request right after a compaction is the FIRST REAL REQUEST AFTER
    // it — its input reflects the COMPACTED context. The summary request
    // runs BEFORE the compaction entry lands, so it is never the pairing.
    expect(rows[2]!.detail).toContain('compaction tokensBefore=110000')
    expect(rows[2]!.nextRequest).toEqual({ totalInput: 12000, cacheRead: 3000, miss: 9000, output: 400 })
  })

  it('事件后无请求 → nextRequest null；零用量占位请求不作为下一请求', () => {
    const content = [
      envelopeEntry,
      assistantEntry({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
      assistantEntry({ input: 42, output: 1, cacheRead: 0, cacheWrite: 0 }),
    ].map((e) => JSON.stringify(e)).join('\n')
    const rows = parseCompactionEvents(content)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.nextRequest).toEqual({ totalInput: 42, cacheRead: 0, miss: 42, output: 1 })

    const noRequest = JSON.stringify(envelopeEntry)
    expect(parseCompactionEvents(noRequest)[0]!.nextRequest).toBeNull()
  })

  it('stopReason 异常的 assistant 占位（aborted/error）不作为下一请求（P2-7，SDK getAssistantUsage 口径）', () => {
    const content = [
      envelopeEntry,
      assistantEntry({ input: 500, output: 200, cacheRead: 25000, cacheWrite: 0 }, { stopReason: 'error' }),
      assistantEntry({ input: 700, output: 300, cacheRead: 0, cacheWrite: 0 }, { stopReason: 'aborted' }),
      assistantEntry({ input: 900, output: 400, cacheRead: 1000, cacheWrite: 0 }),
    ].map((e) => JSON.stringify(e)).join('\n')
    const rows = parseCompactionEvents(content)
    expect(rows).toHaveLength(1)
    // The pairing lands on the first HEALTHY request after the event.
    expect(rows[0]!.nextRequest).toEqual({ totalInput: 1900, cacheRead: 1000, miss: 900, output: 400 })
  })

  it('无关 custom 条目与坏行被忽略', () => {
    const content = [
      JSON.stringify({ type: 'custom', customType: 'polo.other', data: { kind: 'envelope' } }),
      'not json at all',
      JSON.stringify(envelopeEntry),
    ].join('\n')
    const rows = parseCompactionEvents(content)
    expect(rows).toHaveLength(1)
    expect(rows[0]!.kind).toBe('envelope')
  })

  it('kind:manual 手动压缩事件显示为熔断重置点（round-3 P2-8）', () => {
    const manualEntry = {
      type: 'custom',
      customType: 'polo.compaction-event',
      id: 'em',
      parentId: null,
      timestamp: '2026-12-27T00:00:04.000Z',
      data: { kind: 'manual' },
    }
    const content = [
      envelopeEntry,
      assistantEntry({ input: 500, output: 200, cacheRead: 25000, cacheWrite: 0 }),
      manualEntry,
      assistantEntry({ input: 700, output: 300, cacheRead: 24000, cacheWrite: 0 }),
    ].map((e) => JSON.stringify(e)).join('\n')
    const rows = parseCompactionEvents(content)
    // The reset point is a row of its own — not dropped between envelope rows.
    expect(rows.map((r) => r.kind)).toEqual(['envelope', 'manual'])
    expect(rows[1]!.detail).toContain('manual compact')
    expect(rows[1]!.detail).toContain('reset')
    expect(rows[1]!.at).toBe('2026-12-27T00:00:04.000Z')
    expect(rows[1]!.data).toEqual({ kind: 'manual' })
    expect(rows[1]!.nextRequest).toEqual({ totalInput: 24700, cacheRead: 24000, miss: 700, output: 300 })
    // And the text table renders it (对账可见).
    const text = formatSessionCompactionEvents({ file: 'm.jsonl', rows })
    expect(text).toContain('manual compact (loop-breaker streak reset)')
  })

  it('格式化输出：事件行与下一请求行并排；无事件会话有占位行', () => {
    const rows = parseCompactionEvents([envelopeEntry, assistantEntry({ input: 500, output: 200, cacheRead: 25000, cacheWrite: 0 })].map((e) => JSON.stringify(e)).join('\n'))
    const text = formatSessionCompactionEvents({ file: '/tmp/sess/.pi-sessions/a.jsonl', rows })
    expect(text).toContain('a.jsonl')
    expect(text).toContain('envelope tool=bash')
    expect(text).toContain('下一请求: 总输入 25500, 命中 25000, 未命中 500, 输出 200')
    expect(formatSessionCompactionEvents({ file: 'b.jsonl', rows: [] })).toContain('（无压缩事件）')
  })
})

describe('CLI --events（端到端，synthetic 会话文件）', () => {
  const scriptPath = join(import.meta.dir, '..', 'context-budget', 'report.ts')

  it('文本输出带压缩事件对账段；--json 输出 events 数组', () => {
    const dir = join(tmpRoot, 'ws-events', 'sessions', 'sess-ev', '.pi-sessions')
    mkdirSync(dir, { recursive: true })
    const cliEnvelopeEntry = {
      type: 'custom',
      customType: 'polo.compaction-event',
      id: 'e1',
      parentId: null,
      timestamp: '2026-12-27T00:00:01.000Z',
      data: {
        kind: 'envelope',
        toolName: 'bash',
        path: '/tmp/sess/long_responses/2026-12-27_bash_.txt',
        bytes: 48000,
        estTokens: 12000,
      },
    }
    writeFileSync(
      join(dir, 'ev.jsonl'),
      [
        cliEnvelopeEntry,
        assistantEntry({ input: 500, output: 200, cacheRead: 25000, cacheWrite: 0 }),
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8',
    )

    const text = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'ws-events'), '--events'], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(text.exitCode).toBe(0)
    expect(text.stdout.toString()).toContain('压缩事件对账')
    expect(text.stdout.toString()).toContain('envelope tool=bash')

    const json = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'ws-events'), '--events', '--json'], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(json.exitCode).toBe(0)
    const parsed = JSON.parse(json.stdout.toString()) as { events: Array<{ rows: Array<{ kind: string }> }> }
    expect(parsed.events).toHaveLength(1)
    expect(parsed.events[0]!.rows[0]!.kind).toBe('envelope')
  })

  it('--events 与 --compare 混用报错', () => {
    const mixed = Bun.spawnSync(
      [process.execPath, scriptPath, '--events', '--compare', 'a', 'b'],
      { cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' }
    )
    expect(mixed.exitCode).toBe(1)
    expect(mixed.stderr.toString()).toContain('混用')
  })

  it('--json 输出结构化 data（完整路径，不截断）；文本表保持 240 字符截断（P2-7）', () => {
    const dir = join(tmpRoot, 'ws-events2', 'sessions', 'sess-ev2', '.pi-sessions')
    mkdirSync(dir, { recursive: true })
    const longPath = '/tmp/sess/long_responses/' + 'x'.repeat(300) + '.txt'
    const longEnvelopeEntry = {
      type: 'custom',
      customType: 'polo.compaction-event',
      id: 'e1',
      parentId: null,
      timestamp: '2026-12-27T00:00:01.000Z',
      data: {
        kind: 'envelope',
        toolName: 'bash',
        path: longPath,
        bytes: 48000,
        estTokens: 12000,
      },
    }
    const microcompactEntry = {
      type: 'custom',
      customType: 'polo.compaction-event',
      id: 'e2',
      parentId: null,
      timestamp: '2026-12-27T00:00:02.000Z',
      data: {
        kind: 'microcompact',
        clearedToolCallIds: ['call_a', 'call_b'],
        files: ['/tmp/sess/long_responses/cleared_call_a.txt'],
        tokensSaved: 2400,
      },
    }
    writeFileSync(
      join(dir, 'ev2.jsonl'),
      [
        longEnvelopeEntry,
        microcompactEntry,
        assistantEntry({ input: 500, output: 200, cacheRead: 25000, cacheWrite: 0 }),
      ].map((e) => JSON.stringify(e)).join('\n') + '\n',
      'utf-8',
    )

    const text = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'ws-events2'), '--events'], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(text.exitCode).toBe(0)
    const textOut = text.stdout.toString()
    // The TEXT table keeps the 240-char truncation...
    expect(textOut).toContain(longPath.slice(0, 240))
    // ...and must not leak the full 300+ char path.
    expect(textOut).not.toContain(longPath)

    const json = Bun.spawnSync([process.execPath, scriptPath, join(tmpRoot, 'ws-events2'), '--events', '--json'], {
      cwd: join(import.meta.dir, '..', '..'),
      stdout: 'pipe',
      stderr: 'pipe',
    })
    expect(json.exitCode).toBe(0)
    const parsed = JSON.parse(json.stdout.toString()) as {
      events: Array<{ rows: Array<{ kind: string; data: Record<string, unknown> }> }>
    }
    expect(parsed.events).toHaveLength(1)
    // Structured payload: FULL original path + typed fields.
    expect(parsed.events[0]!.rows[0]!.kind).toBe('envelope')
    expect(parsed.events[0]!.rows[0]!.data.path).toBe(longPath)
    expect(parsed.events[0]!.rows[0]!.data).toMatchObject({ toolName: 'bash', bytes: 48000, estTokens: 12000 })
    expect(parsed.events[0]!.rows[1]!.data).toMatchObject({
      clearedToolCallIds: ['call_a', 'call_b'],
      files: ['/tmp/sess/long_responses/cleared_call_a.txt'],
      tokensSaved: 2400,
    })
  })

  it('--events 配 --capture 而无 <路径> → 报错而非静默丢弃（P2-7）', () => {
    const mixed = Bun.spawnSync(
      [process.execPath, scriptPath, '--events', '--capture', '/tmp/does-not-matter.log'],
      { cwd: join(import.meta.dir, '..', '..'), stdout: 'pipe', stderr: 'pipe' }
    )
    expect(mixed.exitCode).toBe(1)
    expect(mixed.stderr.toString()).toContain('至少一个位置')
  })
})
