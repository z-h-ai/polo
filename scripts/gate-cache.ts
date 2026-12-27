#!/usr/bin/env bun
/**
 * POO-494 — 泳道门禁的指纹缓存层（run-test-lanes.sh 的复用与分层配套）。
 *
 * 指纹 = sha256(被测树内容 + bun.lock 内容) 的前 24 位十六进制。被测树内容用
 * 临时索引做内容寻址：GIT_INDEX_FILE 指向临时文件 → `git read-tree HEAD`（无
 * HEAD 的空仓库跳过）→ `git add -A -- .` → `git rm -r --cached --ignore-unmatch
 * -- .gate-cache`（后置剔除，不能用 pathspec exclude，见 computeTreeHash 注释）
 * → `git write-tree` 取内容树哈希。注意副作用：`git add -A` 会为未跟踪/改动
 * 文件写松散对象入主仓 objects（临时索引只换索引文件，对象库与主仓共享），
 * 这些对象由 git gc 按常规回收。因此：
 *   - 同树同内容 → 同指纹（脏树跑绿后 commit，内容没变指纹就不变，不强制重跑）；
 *   - 任何被测文件内容/增删变化 → 指纹变（porcelain 只看名称+状态码，「已脏文件
 *     再改内容」指纹不变的假绿已实证，内容寻址天然免疫）；
 *   - git 配置差异（core.quotePath、status.showUntrackedFiles）只影响显示与
 *     status 查询，不影响 add/write-tree 的结果，天然免疫。
 * bun.lock 单独并入哈希兜底（万一某树把它 ignore 掉，锁文件变化仍会换指纹）。
 * 缓存目录 `<worktree>/.gate-cache/<指纹>/` 存每泳道结果 JSON（lane-<name>.json）
 * 与完整日志（lane-<name>.log）。
 *
 * 行为约定（.agents/skills/polo-ai-client-test-gates/SKILL.md「同一候选只补红」）：
 *   - 新指纹：三个泳道各跑一次（与 POO-344 现状语义完全一致，一次全量）；
 *   - 同指纹重跑：绿泳道跳过（含缓存绿），红泳道重跑——只补红；
 *   - 指纹变化：全重跑。
 * 缓存层自身故障按「跑」处理（fail-open），退化为现状行为，绝不退化成「全跳」：
 * git 不可用 / bun.lock 读失败 → computeFingerprint 返回空串，fingerprint 子命令
 * 非零退出；decide/record 收到空串或非 24 位十六进制指纹一律 exit 2 拒绝（防
 * 「空指纹共享桶」——不可读树共享同一个缓存桶造成跨树假绿，已实证）。
 *
 * CLI（run-test-lanes.sh 调用；--worktree 缺省为 cwd）：
 *   bun scripts/gate-cache.ts fingerprint [--worktree <dir>]
 *   bun scripts/gate-cache.ts decide --lane <name> [--fingerprint <fp>] [--worktree <dir>]
 *       → 输出 "skip <logPath>" 或 "run"
 *   bun scripts/gate-cache.ts record --lane <name> --status green|red --log <path>
 *       [--fingerprint <fp>] [--worktree <dir>]
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export type LaneStatus = 'green' | 'red'

export interface LaneRecord {
  lane: string
  status: LaneStatus
  recordedAt: string
  logPath: string
}

export interface FingerprintParts {
  /** 被测树内容树哈希（git write-tree 的结果）；同内容同树。 */
  tree: string
  lockContent: string
}

/** 合法指纹：24 位十六进制。shell 侧（run-test-lanes.sh）做同款校验。 */
export const FINGERPRINT_PATTERN = /^[0-9a-f]{24}$/

/** 纯函数：同内容同指纹，任一部分变化即换指纹。 */
export function computeFingerprintFromParts(parts: FingerprintParts): string {
  const lockHash = createHash('sha256').update(parts.lockContent).digest('hex')
  return createHash('sha256')
    .update(`${parts.tree}\n${lockHash}`)
    .digest('hex')
    .slice(0, 24)
}

function gitOutput(worktree: string, args: string[]): string | null {
  const res = spawnSync('git', args, { cwd: worktree, encoding: 'utf8' })
  if (res.error || res.status !== 0) return null
  return res.stdout ?? ''
}

/**
 * 被测树内容寻址：临时索引 read-tree HEAD → add -A → rm --cached 剔除
 * .gate-cache → write-tree。git 失败返回 null（调用方按「缓存层禁用」处理，
 * 退化为全跑）。临时索引放系统临时目录（工作树外），不污染被测树。
 *
 * .gate-cache 双向排除（实测）：
 *   1. .gitignore 的 `.gate-cache/` 让 `git add -A -- .` 静默跳过它；
 *   2. rm --cached 后置剔除兜底：树没带本仓 .gitignore 时也保证缓存目录不进
 *      内容树（--ignore-unmatch 对「索引里本来就没有」的情况 exit 0）。
 *   注意不能用 `git add -A -- . ':(exclude).gate-cache'`：.gate-cache 一旦被
 *   ignore 且存在，pathspec 里显式提它就触发「paths are ignored」报错（exit 1），
 *   缓存层会永远 fail-open。此写法已实测排除。
 */
export function computeTreeHash(worktree: string): string | null {
  const indexFile = join(
    tmpdir(),
    `poo494-gate-index-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  const gitEnv = { ...process.env, GIT_INDEX_FILE: indexFile }
  // 兜底清理：exit 钩子覆盖常规退出路径（本函数全同步，finally 是主清理；
  // SIGTERM/SIGKILL 场景尽力而为，exit 钩子兜住带清理收尾的退出即可）。
  const cleanupIndex = (): void => rmSync(indexFile, { force: true })
  process.on('exit', cleanupIndex)
  try {
    // 无 HEAD 的空仓库 read-tree 失败是正常的：留着空索引从工作树建起。
    spawnSync('git', ['read-tree', 'HEAD'], { cwd: worktree, env: gitEnv })
    const add = spawnSync('git', ['add', '-A', '--', '.'], { cwd: worktree, env: gitEnv })
    if (add.error || add.status !== 0) return null
    const exclude = spawnSync(
      'git',
      ['rm', '-r', '--cached', '-q', '--ignore-unmatch', '--', '.gate-cache'],
      { cwd: worktree, env: gitEnv },
    )
    if (exclude.error || exclude.status !== 0) return null
    const tree = gitOutputWithEnv(worktree, ['write-tree'], gitEnv)
    return tree
  } finally {
    process.off('exit', cleanupIndex)
    rmSync(indexFile, { force: true })
  }
}

function gitOutputWithEnv(worktree: string, args: string[], env: NodeJS.ProcessEnv): string | null {
  const res = spawnSync('git', args, { cwd: worktree, env, encoding: 'utf8' })
  if (res.error || res.status !== 0) return null
  const out = (res.stdout ?? '').trim()
  return out === '' ? null : out
}

/**
 * 被测树内容指纹：内容树哈希 + bun.lock 内容。git 失败或 bun.lock 存在但读失败
 * 返回空串——调用方（CLI/shell）必须按「缓存层禁用、全跑」处理，绝不落缓存。
 */
export function computeFingerprint(worktree: string): string {
  const tree = computeTreeHash(worktree)
  if (tree === null) return ''
  let lockContent = ''
  const lockPath = join(worktree, 'bun.lock')
  if (existsSync(lockPath)) {
    try {
      lockContent = readFileSync(lockPath, 'utf8')
    } catch {
      return ''
    }
  }
  return computeFingerprintFromParts({ tree, lockContent })
}

export function laneCacheDir(worktree: string, fingerprint: string): string {
  return join(resolve(worktree), '.gate-cache', fingerprint)
}

export function laneRecordPath(worktree: string, fingerprint: string, lane: string): string {
  return join(laneCacheDir(worktree, fingerprint), `lane-${lane}.json`)
}

export function readLaneRecord(
  worktree: string,
  fingerprint: string,
  lane: string,
): LaneRecord | undefined {
  const path = laneRecordPath(worktree, fingerprint, lane)
  if (!existsSync(path)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as LaneRecord
    if (parsed.status !== 'green' && parsed.status !== 'red') return undefined
    return parsed
  } catch {
    return undefined
  }
}

export function writeLaneRecord(
  worktree: string,
  fingerprint: string,
  record: LaneRecord,
): string {
  const path = laneRecordPath(worktree, fingerprint, record.lane)
  mkdirSync(join(path, '..'), { recursive: true })
  writeFileSync(path, JSON.stringify(record, null, 2) + '\n')
  return path
}

/** 只补红的决策：绿记录 → skip（返回缓存的日志路径），其余 → run。 */
export function decideLane(
  record: LaneRecord | undefined,
): { decision: 'skip' | 'run'; cachedLogPath?: string } {
  if (record?.status === 'green') {
    return { decision: 'skip', cachedLogPath: record.logPath }
  }
  return { decision: 'run' }
}

function readFlag(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag)
  return index >= 0 ? args[index + 1] : undefined
}

function requireFlag(args: string[], flag: string): string {
  const value = readFlag(args, flag)
  if (!value) {
    console.error(`${flag} 必填`)
    process.exit(2)
  }
  return value
}

async function main(): Promise<void> {
  const [command, ...rest] = Bun.argv.slice(2)
  if (!command) {
    console.error('用法：gate-cache.ts <fingerprint|decide|record> [参数]')
    process.exit(2)
  }
  const worktree = resolve(readFlag(rest, '--worktree') ?? process.cwd())
  const fingerprint = readFlag(rest, '--fingerprint') ?? computeFingerprint(worktree)
  switch (command) {
    case 'fingerprint':
      // git 失败/空指纹 → 非零退出且不给 stdout，shell 侧校验不过即禁用缓存层（全跑）。
      if (!FINGERPRINT_PATTERN.test(fingerprint)) {
        console.error('指纹不可用（git 失败或树不可读）——缓存层必须退化为全跑，禁用缓存')
        process.exit(2)
      }
      console.log(fingerprint)
      break
    case 'decide': {
      const lane = requireFlag(rest, '--lane')
      if (!FINGERPRINT_PATTERN.test(fingerprint)) {
        console.error(`拒绝查询：指纹非法或为空（${fingerprint || '(空)'}）——缓存层应禁用并全跑，不得共享空指纹桶`)
        process.exit(2)
      }
      const { decision, cachedLogPath } = decideLane(readLaneRecord(worktree, fingerprint, lane))
      console.log(decision === 'skip' ? `skip ${cachedLogPath}` : 'run')
      break
    }
    case 'record': {
      const lane = requireFlag(rest, '--lane')
      const status = requireFlag(rest, '--status')
      const logPath = requireFlag(rest, '--log')
      if (!FINGERPRINT_PATTERN.test(fingerprint)) {
        console.error(`拒绝记录：指纹非法或为空（${fingerprint || '(空)'}）——空指纹会落成全局共享桶（跨树假绿）`)
        process.exit(2)
      }
      if (status !== 'green' && status !== 'red') {
        console.error(`--status 必须是 green|red，收到 ${status}`)
        process.exit(2)
      }
      // record 前重算指纹：泳道跑的这段时间里树内容变了，结果不属于现树，丢弃。
      const recomputed = computeFingerprint(worktree)
      if (!FINGERPRINT_PATTERN.test(recomputed)) {
        console.error('拒绝记录：重算指纹失败（git/bun.lock 读失败）——宁可不缓存也不落错误桶')
        process.exit(2)
      }
      if (recomputed !== fingerprint) {
        console.error(`拒绝记录：指纹已变化（记录目标 ${fingerprint}，现树 ${recomputed}）——泳道结果不属于现树内容，丢弃`)
        process.exit(2)
      }
      const path = writeLaneRecord(worktree, fingerprint, {
        lane,
        status,
        recordedAt: new Date().toISOString(),
        logPath,
      })
      console.log(path)
      break
    }
    default:
      console.error(`未知子命令：${command}`)
      process.exit(2)
  }
}

if (import.meta.main) {
  await main()
}
