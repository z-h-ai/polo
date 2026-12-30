#!/usr/bin/env bun

// POO-622 — 双轨记录与切云判据（判据权威＝POO-621 定案 Q5）。
//
// 双轨期每跑一轮（真实发车顺带，或手动挑最近发布提交/dev 头补轮——POO-621
// 定案 Q6），把两边结论与红名单记进 .gate-dual-track/rounds.jsonl（gitignore
// 目录，本机状态）：云端侧来自 release-gate workflow（scripts/
// release-gate-cloud.ts 的结论），本机侧来自本地门禁 release-gate.sh。
//
//   bun scripts/gate-dual-track.ts record --sha <40位> --tree <40位树哈希> \
//     --cloud-verdict green --cloud-red-list '' --cloud-run-url <url> --cloud-log <path> \
//     --local-verdict red --local-red-list 'apps/x.test.ts:foo,apps/y.test.ts:bar' \
//     --local-log <path> [--attribution '<json>' | --attribution-file <path>] \
//     [--round-label <标签>] [--rounds <路径>]
//
//   bun scripts/gate-dual-track.ts judge [--rounds <路径>]
//
// 判据（定案 Q5，逐轮判定）：
//   - 云端红＝真红必须处理：该轮不算数（修完重跑才有下一轮）。
//   - 云端绿＋本机绿＝该轮算数。
//   - 云端绿＋本机红：本机多出的红须逐条带归因（负载/环境假红证据，沿用现行
//     三条证据链口径，记进 attribution 字段）才不算分歧；全部归因后＝归因后等价，
//     该轮算数。有未归因的本机红＝该轮不算数。
//   - 任一侧无数据（absent）＝该轮不算数（无双轨数据）。
//   - 结论权注记：macos job 挡车；ubuntu（portable）只记录与通报。
// 连续 3 轮算数（最近 3 轮连续，中间插入不算数的轮即断链）→「可切」。

import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { parseArgs } from 'node:util'

export const DEFAULT_ROUNDS_PATH = '.gate-dual-track/rounds.jsonl'
export const SWITCH_STREAK_REQUIRED = 3

const SHA_PATTERN = /^[a-f0-9]{40}$/
const VERDICTS = ['green', 'red', 'absent'] as const
export type SideVerdict = (typeof VERDICTS)[number]

export interface SideRecord {
  verdict: SideVerdict
  /** 红名单：逐条 test 标识（泳道/文件/用例级都可，判据只按条数与归因对齐）。 */
  red_list: string[]
  /** 全量日志路径（本机）或 artifact 说明（云端）。 */
  log?: string
  /** 云端 run 链接（本机侧为空）。 */
  run_url?: string
}

export interface Attribution {
  /** 被归因的红名单条目（与本机 red_list 中的一条字面相等）。 */
  test: string
  /** 归因证据：负载/环境假红的三条证据链摘要（本卡 diff 零触碰＋单跑全绿＋等价物全绿）。 */
  evidence: string
  /** 归因落在哪一侧（Q5 语境下通常 local）。 */
  side: 'local' | 'cloud'
}

export interface DualTrackRound {
  recorded_at: string
  sha: string
  tree: string
  round_label: string
  cloud: SideRecord
  local: SideRecord
  attributions: Attribution[]
}

/** Parse the rounds.jsonl content; bad lines throw with their line number (读不到就停). */
export function parseRounds(content: string): DualTrackRound[] {
  const rounds: DualTrackRound[] = []
  const lines = content.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line === '') continue
    let parsed: unknown
    try {
      parsed = JSON.parse(line)
    } catch (error) {
      throw new Error(`rounds 第 ${i + 1} 行不是合法 JSON（读不到就停，不猜）：${error instanceof Error ? error.message : String(error)}`)
    }
    rounds.push(parsed as DualTrackRound)
  }
  return rounds
}

export interface RoundJudgement {
  counts: boolean
  reason: string
}

/**
 * Q5 逐轮判定（见文件头）。归因按「本机红名单条目被 attribution 覆盖」的字面
 * 匹配：没被任何 attribution.test 覆盖的红＝未归因，该轮不算数。
 */
export function judgeRound(round: DualTrackRound): RoundJudgement {
  if (round.cloud.verdict === 'absent' || round.local.verdict === 'absent') {
    return { counts: false, reason: '任一侧无数据（absent），无双轨数据不算数' }
  }
  if (round.cloud.verdict === 'red') {
    return { counts: false, reason: '云端红＝真红必须处理（Q5），处理完重跑才有下一轮' }
  }
  // 此处起 cloud 一定 green。
  if (round.local.verdict === 'green') {
    return { counts: true, reason: '两边绿，算数' }
  }
  const unattributed = round.local.red_list.filter((red) => !round.attributions.some((a) => a.test === red))
  if (unattributed.length === 0) {
    return { counts: true, reason: `本机红全部归因（${round.local.red_list.length} 条，三条证据链见 attribution 字段）＝归因后等价，算数` }
  }
  return { counts: false, reason: `本机多出的红未归因（${unattributed.length} 条：${unattributed.join('、')}），分歧未消不算数` }
}

export interface JudgeReport {
  perRound: Array<{ index: number; sha: string; counts: boolean; reason: string }>
  /** 从最新轮往回数的连续算数轮数。 */
  streak: number
  switchable: boolean
  /** 结论权注记（POO-621 r2 第 4 条）。 */
  authorityNote: string
}

export function judgeRounds(rounds: DualTrackRound[]): JudgeReport {
  const perRound = rounds.map((round, index) => {
    const judgement = judgeRound(round)
    return { index, sha: round.sha, counts: judgement.counts, reason: judgement.reason }
  })
  // 连续轮次按 sha＋树哈希去重（复核修订 + 复审 P3e，Set 记全部已算数键）：
  // 同一次内容重复记录的轮只算一轮，且不限于相邻——[A,B,A] 也只算 2 轮；
  // 去重跳过不断链，凑不满 3 就不可切。
  let streak = 0
  const countedKeys = new Set<string>()
  for (let i = perRound.length - 1; i >= 0; i--) {
    if (!perRound[i]!.counts) break
    const key = `${rounds[i]!.sha}#${rounds[i]!.tree}`
    if (countedKeys.has(key)) continue
    countedKeys.add(key)
    streak++
  }
  return {
    perRound,
    streak,
    switchable: streak >= SWITCH_STREAK_REQUIRED,
    authorityNote: '结论权＝macos job 挡车；ubuntu（portable）只记录与通报，红不自动挡车（是否照发由用户明说）',
  }
}

function readSide(values: Record<string, string | undefined>, side: 'cloud' | 'local'): SideRecord {
  // 读 parseArgs 的 values（strict 模式拒未知旗标，`--cloud-verdict=green` 等号
  // 写法与空格写法同路）——不再手工扫原始 argv（等号写法此前会静默丢成 absent）。
  const verdictValue = values[`${side}-verdict`] ?? 'absent'
  if (!VERDICTS.includes(verdictValue as SideVerdict)) {
    throw new Error(`--${side}-verdict 只认 ${VERDICTS.join('|')}，收到：${verdictValue}`)
  }
  const redList = (values[`${side}-red-list`] ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
  const log = values[`${side}-log`]
  const runUrl = values[`${side}-run-url`]
  return {
    verdict: verdictValue as SideVerdict,
    red_list: redList,
    ...(log ? { log } : {}),
    ...(runUrl ? { run_url: runUrl } : {}),
  }
}

function parseAttributions(values: { attribution?: string; 'attribution-file'?: string }): Attribution[] {
  const inline = values.attribution
  const filePath = values['attribution-file']
  if (inline && filePath) throw new Error('--attribution 与 --attribution-file 只给一个')
  let text = ''
  if (inline) text = inline
  else if (filePath) text = readFileSync(filePath, 'utf8')
  if (text.trim() === '') return []
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new Error(`attribution 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`)
  }
  if (!Array.isArray(parsed)) throw new Error('attribution 必须是 JSON 数组')
  return parsed.map((item) => {
    const a = item as Partial<Attribution>
    if (typeof a.test !== 'string' || a.test === '') throw new Error('attribution 条目缺 test（须与本机红名单条目字面相等）')
    if (typeof a.evidence !== 'string' || a.evidence === '') throw new Error('attribution 条目缺 evidence（三条证据链摘要）')
    if (a.side !== 'local' && a.side !== 'cloud') throw new Error('attribution 条目缺 side（local|cloud）')
    return { test: a.test, evidence: a.evidence, side: a.side }
  })
}

function recordCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: {
      sha: { type: 'string' },
      tree: { type: 'string' },
      'round-label': { type: 'string', default: '' },
      'cloud-verdict': { type: 'string', default: 'absent' },
      'cloud-red-list': { type: 'string', default: '' },
      'cloud-run-url': { type: 'string' },
      'cloud-log': { type: 'string' },
      'local-verdict': { type: 'string', default: 'absent' },
      'local-red-list': { type: 'string', default: '' },
      'local-log': { type: 'string' },
      attribution: { type: 'string' },
      'attribution-file': { type: 'string' },
      rounds: { type: 'string', default: DEFAULT_ROUNDS_PATH },
    },
    strict: true,
  })
  const sha = (values.sha ?? '').trim().toLowerCase()
  const tree = (values.tree ?? '').trim().toLowerCase()
  if (!SHA_PATTERN.test(sha)) throw new Error('--sha 必须是 40 位十六进制提交号')
  if (!SHA_PATTERN.test(tree)) throw new Error('--tree 必须是 40 位十六进制树哈希（git rev-parse <提交>^{tree}）')
  const cloud = readSide(values, 'cloud')
  const local = readSide(values, 'local')
  const round: DualTrackRound = {
    recorded_at: new Date().toISOString(),
    sha,
    tree,
    round_label: values['round-label'] ?? '',
    cloud,
    local,
    attributions: parseAttributions(values),
  }
  // 记录自洽（复核修订）：verdict=green 则 red_list 必须为空——绿带红名单是
  // 自相矛盾的记录，会让 judge 的归因分支对绿轮空转。
  for (const [side, record] of [['cloud', round.cloud], ['local', round.local]] as const) {
    if (record.verdict === 'green' && record.red_list.length > 0) {
      throw new Error(`${side} verdict=green 时 red_list 必须为空（绿没有红名单），收到 ${record.red_list.length} 条：${record.red_list.join('、')}`)
    }
  }
  mkdirSync(dirname(values.rounds!), { recursive: true })
  appendFileSync(values.rounds!, `${JSON.stringify(round)}\n`)
  console.log(`recorded: ${values.rounds} 追加一轮（sha=${sha.slice(0, 12)} cloud=${round.cloud.verdict} local=${round.local.verdict} 归因=${round.attributions.length} 条）`)
}

function judgeCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: { rounds: { type: 'string', default: DEFAULT_ROUNDS_PATH }, out: { type: 'string' } },
    strict: true,
  })
  const path = values.rounds!
  if (!existsSync(path)) {
    console.log(`judge: ${path} 不存在（还没有双轨记录）→ 不可切`)
    process.exit(1)
  }
  const rounds = parseRounds(readFileSync(path, 'utf8'))
  const report = judgeRounds(rounds)
  const lines: string[] = []
  lines.push(`judge: ${rounds.length} 轮记录`)
  for (const entry of report.perRound) {
    lines.push(`  轮 ${entry.index + 1}（sha=${entry.sha.slice(0, 12)}）${entry.counts ? '算数' : '不算数'}：${entry.reason}`)
  }
  lines.push(`连续算数轮数=${report.streak}（需 ${SWITCH_STREAK_REQUIRED}）→ ${report.switchable ? '可切' : '不可切'}`)
  lines.push(report.authorityNote)
  const text = lines.join('\n')
  console.log(text)
  if (values.out) {
    writeFileSync(values.out, `${text}\n`)
  }
  process.exit(report.switchable ? 0 : 1)
}

const USAGE = [
  'Usage:',
  '  bun scripts/gate-dual-track.ts record --sha <40位> --tree <40位树哈希> --cloud-verdict green|red|absent',
  '        --local-verdict green|red|absent [--cloud-red-list a,b] [--local-red-list a,b]',
  '        [--cloud-run-url <url>] [--cloud-log <path>] [--local-log <path>]',
  "        [--attribution '<json数组>' | --attribution-file <path>] [--round-label <标签>] [--rounds <路径>]",
  '  bun scripts/gate-dual-track.ts judge [--rounds <路径>] [--out <path>]',
].join('\n')

if (import.meta.main) {
  const [command, ...argv] = process.argv.slice(2)
  try {
    if (command === 'record') recordCommand(argv)
    else if (command === 'judge') judgeCommand(argv)
    else throw new Error(USAGE)
  } catch (error) {
    process.stderr.write(`gate-dual-track: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exit(2)
  }
}
