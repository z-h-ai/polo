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
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs'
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
})
