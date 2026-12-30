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
//   - 结论权注记随 backend（POO-628）：backend=github＝macos job 挡车、ubuntu
//     （portable）只记录；backend=cnb＝判据来源＝release-gate-cnb.ts 结论，
//     GHA macos/portable 降为通报面。
//   - POO-628 守卫清单口径（POO-621 r3/r3.1 第 6 条）：红名单条目＝仓库相对
//     路径（文件级）或「路径::用例名」，record 拒绝泳道级汇总（提示用 executor
//     results.tsv 展开）；judge 比对前按守卫清单（scripts/test-lane-darwin-only.txt，
//     非 darwin 平台被剔除的文件集合）过滤本机红——清单内文件的红不算分歧；
//     轮次记录钉「被测树内清单 blob」，清单变更＝口径变更，连续轮次重新起算。
// 连续 3 轮算数（最近 3 轮连续，中间插入不算数的轮即断链）→「可切」。

import { appendFileSync, existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { parseArgs } from 'node:util'

export const DEFAULT_ROUNDS_PATH = '.gate-dual-track/rounds.jsonl'
export const SWITCH_STREAK_REQUIRED = 3

// POO-628（POO-621 r3/r3.1 第 6 条）——平台守卫清单与双轨口径：
// 守卫清单＝scripts/test-lane-darwin-only.txt（逐行「路径 # 归因注释」）；非
// darwin 平台（CNB/Linux 测试主力段）按清单剔除文件，本机在清单内多出的红
// 在 CNB 侧不存在，judge 比对前须按清单口径过滤（不算分歧）。轮次记录钉
// 「被测树内清单 blob」（git rev-parse <sha>:scripts/test-lane-darwin-only.txt，
// 被测树内清单 blob，清单后改不错标旧轮次）；清单变更＝口径变更，连续轮次
// 重新起算。结论权注记随 backend（cnb 主力时判据来源＝release-gate-cnb.ts 结论）。
export const GUARD_LIST_PATH = 'scripts/test-lane-darwin-only.txt'
export const CLOUD_GATE_BACKENDS = ['github', 'cnb'] as const
export type CloudGateBackend = (typeof CLOUD_GATE_BACKENDS)[number]

const SHA_PATTERN = /^[a-f0-9]{40}$/
const VERDICTS = ['green', 'red', 'absent'] as const
export type SideVerdict = (typeof VERDICTS)[number]

export interface SideRecord {
  verdict: SideVerdict
  /** 红名单：文件级（仓库相对路径）或「路径::用例名」（POO-628 条目语法，record 校验）。 */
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
  /** POO-628：被测树内守卫清单 blob（口径钉子；缺失/拿不到＝空串）。 */
  guard_list_blob?: string
}

// ── POO-628 条目语法与守卫清单口径（纯函数，钉测见 gate-dual-track.test.ts）──

/**
 * 红名单条目语法：仓库相对路径（文件级）或「路径::用例名」。泳道级汇总条目
 * （如 sweep[a; b] 整串）拒绝并提示用 executor results.tsv 展开到文件级
 * （.gate-cache/<指纹>/sweep/results.tsv，列＝文件路径/状态/轮次）。
 */
export function validateRedListEntry(entry: string): void {
  if (entry.includes('[') || entry.includes(']')) {
    throw new Error(
      `红名单条目不接受泳道级汇总（收到：${entry}）。用 per-file 执行器的 results.tsv（.gate-cache/<指纹>/sweep/results.tsv）把泳道失败展开到文件级再记。`,
    )
  }
  if (entry.startsWith('/') || entry.includes('\\')) {
    throw new Error(`红名单条目必须是仓库相对路径（收到：${entry}）`)
  }
  const caseIdx = entry.indexOf('::')
  if (caseIdx >= 0) {
    const path = entry.slice(0, caseIdx)
    const caseName = entry.slice(caseIdx + 2)
    if (path === '' || caseName === '') {
      throw new Error(`「路径::用例名」两段都不能为空（收到：${entry}）`)
    }
    if (path.includes(':')) {
      throw new Error(`路径段不得再含冒号；用例分隔符是双冒号「::」（收到：${entry}）`)
    }
    return
  }
  if (entry.includes(':')) {
    throw new Error(`红名单条目只收文件级（仓库相对路径）或「路径::用例名」（用例分隔符是双冒号 ::；收到：${entry}）`)
  }
}

/** 逗号分隔的红名单字面 → 条目数组（逐条过语法校验，读不到就停）。 */
export function parseRedList(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item !== '')
    .map((item) => {
      validateRedListEntry(item)
      return item
    })
}

/**
 * 被测树内守卫清单 blob（POO-621 r3.2）：`git rev-parse --verify <sha>:<清单路径>`。
 * 清单在该提交不存在（如清单落地前的旧轮次）或 git 失败＝空串（口径钉子缺席，
 * 与清单在的轮次不连算）。--verify 防回显：rev-parse 对解析不了的引用默认把
 * 参数打到 stdout，必须拒绝非 40 位哈希的返回。
 */
export function guardListBlobFor(
  sha: string,
  run: (args: string[]) => { exitCode: number | null; stdout: string } = defaultGitRun,
): string {
  const result = run(['rev-parse', '--verify', `${sha}:${GUARD_LIST_PATH}`])
  if (result.exitCode !== 0) return ''
  const out = result.stdout.trim().toLowerCase()
  return SHA_PATTERN.test(out) ? out : ''
}

function defaultGitRun(args: string[]): { exitCode: number | null; stdout: string } {
  const proc = spawnSync('git', args, { stdout: 'pipe', stderr: 'pipe' })
  return { exitCode: proc.exitCode, stdout: proc.stdout.toString() }
}

/**
 * 按守卫清单口径过滤本机红名单（judge 比对前的本机侧实现）：清单内文件的红
 * 不作为分歧——它们在 CNB 侧被守卫跳过。条目按「路径::用例名」取路径段比对
 * （文件级条目整条就是路径段）；清单为空＝不过滤（darwin 口径或清单不可读）。
 */
export function filterLocalRedByGuardList(
  redList: string[],
  guardEntries: string[],
): { kept: string[]; filtered: string[] } {
  if (guardEntries.length === 0) return { kept: [...redList], filtered: [] }
  const guardFiles = new Set(guardEntries)
  const kept: string[] = []
  const filtered: string[] = []
  for (const red of redList) {
    const file = red.split('::')[0]!
    ;(guardFiles.has(file) ? filtered : kept).push(red)
  }
  return { kept, filtered }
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
  perRound: Array<{ index: number; sha: string; counts: boolean; reason: string; guardFiltered: string[] }>
  /** 从最新轮往回数的连续算数轮数（须同一条守卫清单 blob，口径变更重新起算）。 */
  streak: number
  switchable: boolean
  /** 结论权注记（POO-621 r2 第 4 条；POO-628 起随 backend）。 */
  authorityNote: string
}

export interface JudgeOptions {
  /**
   * 各轮守卫清单内容解析（评审 P3：按「该轮 blob 对应的清单」过滤，不是当前
   * 工作树清单——清单后改不错标旧轮）。gitShow(轮次 sha, 清单路径) 返回清单
   * 文本或 null（清单不在该提交＝该轮无清单＝不过滤）。缺省＝git show 真调用。
   */
  gitShow?: (sha: string, path: string) => string | null
  /** 结论权注记随 backend（POO-628：cnb 主力时判据来源＝release-gate-cnb.ts 结论）。 */
  backend?: CloudGateBackend
}

/** 各轮守卫清单条目（自己 sha 里的清单；取不到＝该轮无清单＝不过滤）。 */
function guardEntriesForRound(sha: string, gitShow: (sha: string, path: string) => string | null): string[] {
  const text = gitShow(sha, GUARD_LIST_PATH)
  if (text === null) return []
  return text
    .split('\n')
    .map((line) => line.replace(/#.*/, '').trim())
    .filter((line) => line !== '')
}

function defaultGitShow(sha: string, path: string): string | null {
  const proc = spawnSync('git', ['show', `${sha}:${path}`], { stdout: 'pipe', stderr: 'pipe' })
  return proc.exitCode === 0 ? proc.stdout.toString() : null
}

export function judgeRounds(rounds: DualTrackRound[], options: JudgeOptions = {}): JudgeReport {
  const gitShow = options.gitShow ?? defaultGitShow
  const backend: CloudGateBackend = options.backend ?? 'github'
  const perRound = rounds.map((round, index) => {
    // POO-628：比对前按守卫清单口径过滤本机红——清单内文件的红在 CNB 侧被
    // 守卫跳过，不作为分歧；滤掉几条随 reason 如实打印（不静默）。清单口径
    // 按「该轮 blob 对应的清单内容」（评审 P3：git show <sha>:<清单>，取不到
    // ＝该轮无清单＝不过滤）。
    const { kept, filtered } = filterLocalRedByGuardList(
      round.local.red_list,
      guardEntriesForRound(round.sha, gitShow),
    )
    const effective: DualTrackRound =
      filtered.length > 0 ? { ...round, local: { ...round.local, red_list: kept } } : round
    const judgement = judgeRound(effective)
    const reason =
      judgement.reason +
      (filtered.length > 0
        ? `（已按守卫清单口径滤掉本机红 ${filtered.length} 条：${filtered.join('、')}——它们在 CNB 侧被守卫跳过）`
        : '')
    return { index, sha: round.sha, counts: judgement.counts, reason, guardFiltered: filtered }
  })
  // 连续轮次按 sha＋树哈希去重（复核修订 + 复审 P3e，Set 记全部已算数键）：
  // 同一次内容重复记录的轮只算一轮，且不限于相邻——[A,B,A] 也只算 2 轮；
  // 去重跳过不断链，凑不满 3 就不可切。
  // POO-628 口径链（r3.2）：连续算数轮必须同一条守卫清单 blob——清单变更＝
  // 口径变更，从这里重新起算（旧轮无该字段＝空串，与有清单的轮次不连算）。
  let streak = 0
  const countedKeys = new Set<string>()
  let streakBlob: string | null = null
  for (let i = perRound.length - 1; i >= 0; i--) {
    if (!perRound[i]!.counts) break
    const blob = rounds[i]!.guard_list_blob ?? ''
    if (streakBlob === null) streakBlob = blob
    else if (blob !== streakBlob) break
    const key = `${rounds[i]!.sha}#${rounds[i]!.tree}`
    if (countedKeys.has(key)) continue
    countedKeys.add(key)
    streak++
  }
  const authorityNote =
    backend === 'cnb'
      ? '结论权＝CNB（判据来源＝release-gate-cnb.ts 结论：构建历史元数据核对）；GHA macos/portable job 降为通报面，红不自动挡车（是否照发由用户明说）'
      : '结论权＝macos job 挡车；ubuntu（portable）只记录与通报，红不自动挡车（是否照发由用户明说）'
  return {
    perRound,
    streak,
    switchable: streak >= SWITCH_STREAK_REQUIRED,
    authorityNote,
  }
}

function readSide(values: Record<string, string | undefined>, side: 'cloud' | 'local'): SideRecord {
  // 读 parseArgs 的 values（strict 模式拒未知旗标，`--cloud-verdict=green` 等号
  // 写法与空格写法同路）——不再手工扫原始 argv（等号写法此前会静默丢成 absent）。
  const verdictValue = values[`${side}-verdict`] ?? 'absent'
  if (!VERDICTS.includes(verdictValue as SideVerdict)) {
    throw new Error(`--${side}-verdict 只认 ${VERDICTS.join('|')}，收到：${verdictValue}`)
  }
  // POO-628 条目语法：文件级或「路径::用例名」，泳道级汇总在此拒绝（读不到就停）。
  const redList = parseRedList(values[`${side}-red-list`] ?? '')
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
      // POO-628：守卫清单 blob（口径钉子）。缺省＝自动取 git rev-parse
      // <sha>:scripts/test-lane-darwin-only.txt（拿不到＝空串）。
      'guard-list-blob': { type: 'string' },
      rounds: { type: 'string', default: DEFAULT_ROUNDS_PATH },
    },
    strict: true,
  })
  const sha = (values.sha ?? '').trim().toLowerCase()
  const tree = (values.tree ?? '').trim().toLowerCase()
  if (!SHA_PATTERN.test(sha)) throw new Error('--sha 必须是 40 位十六进制提交号')
  if (!SHA_PATTERN.test(tree)) throw new Error('--tree 必须是 40 位十六进制树哈希（git rev-parse <提交>^{tree}）')
  let guardListBlob: string
  if (values['guard-list-blob'] !== undefined) {
    const given = values['guard-list-blob'].trim().toLowerCase()
    if (given !== '' && !SHA_PATTERN.test(given)) {
      throw new Error('--guard-list-blob 必须是 40 位十六进制 blob 哈希，或不传以自动取（git rev-parse <sha>:scripts/test-lane-darwin-only.txt）')
    }
    guardListBlob = given
  } else {
    guardListBlob = guardListBlobFor(sha)
  }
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
    guard_list_blob: guardListBlob,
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
  console.log(`recorded: ${values.rounds} 追加一轮（sha=${sha.slice(0, 12)} cloud=${round.cloud.verdict} local=${round.local.verdict} 归因=${round.attributions.length} 条 守卫清单blob=${guardListBlob === '' ? '(缺席)' : guardListBlob.slice(0, 12)}）`)
}

function judgeCommand(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    // POO-628：--backend 决定结论权注记（cnb 主力时判据来源＝release-gate-cnb.ts
    // 结论）；缺省 github＝现状注记。守卫清单条目从仓内清单文件加载（判定面与
    // 泳道剔除同一份清单同一口径）。
    options: {
      rounds: { type: 'string', default: DEFAULT_ROUNDS_PATH },
      out: { type: 'string' },
      backend: { type: 'string', default: 'github' },
    },
    strict: true,
  })
  const backendValue = (values.backend ?? 'github').trim()
  if (!CLOUD_GATE_BACKENDS.includes(backendValue as CloudGateBackend)) {
    throw new Error(`--backend 只认 ${CLOUD_GATE_BACKENDS.join('|')}，收到：${values.backend}`)
  }
  const path = values.rounds!
  if (!existsSync(path)) {
    console.log(`judge: ${path} 不存在（还没有双轨记录）→ 不可切`)
    process.exit(1)
  }
  const rounds = parseRounds(readFileSync(path, 'utf8'))
  const report = judgeRounds(rounds, { backend: backendValue as CloudGateBackend })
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
  '        [--guard-list-blob <40位>（POO-628 守卫清单口径钉子；缺省自动取 git rev-parse <sha>:scripts/test-lane-darwin-only.txt）]',
  '  bun scripts/gate-dual-track.ts judge [--rounds <路径>] [--out <path>] [--backend github|cnb（POO-628 结论权注记）]',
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
