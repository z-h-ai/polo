#!/usr/bin/env bun
/**
 * POO-494 — 泳道门禁的指纹缓存层（run-test-lanes.sh 的复用与分层配套）。
 *
 * 指纹 = sha256(git HEAD + git status porcelain(排除 .gate-cache) + bun.lock 内容)
 * 的前 24 位十六进制；同一候选树内容 → 同一指纹。缓存目录
 * `<worktree>/.gate-cache/<指纹>/` 存每泳道结果 JSON（lane-<name>.json）与完整日志
 * （lane-<name>.log）。
 *
 * 行为约定（AGENTS.md「门禁分层与结果复用」）：
 *   - 新指纹：三个泳道各跑一次（与 POO-344 现状语义完全一致，一次全量）；
 *   - 同指纹重跑：绿泳道跳过（含缓存绿），红泳道重跑——只补红；
 *   - 指纹变化：全重跑。
 * 缓存层自身故障按「跑」处理（fail-open），退化为现状行为。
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
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

export type LaneStatus = 'green' | 'red'

export interface LaneRecord {
  lane: string
  status: LaneStatus
  recordedAt: string
  logPath: string
}

export interface FingerprintParts {
  head: string
  status: string
  lockContent: string
}

/** 纯函数：同内容同指纹，任一部分变化即换指纹。 */
export function computeFingerprintFromParts(parts: FingerprintParts): string {
  const lockHash = createHash('sha256').update(parts.lockContent).digest('hex')
  return createHash('sha256')
    .update(`${parts.head}\n${parts.status}\n${lockHash}`)
    .digest('hex')
    .slice(0, 24)
}

function gitOutput(worktree: string, args: string[]): string | null {
  const res = spawnSync('git', args, { cwd: worktree, encoding: 'utf8' })
  if (res.error || res.status !== 0) return null
  return res.stdout ?? ''
}

/** 被测树内容指纹：HEAD + 工作区状态（排除 .gate-cache 自身）+ bun.lock 内容。 */
export function computeFingerprint(worktree: string): string {
  const head = gitOutput(worktree, ['rev-parse', 'HEAD'])?.trim() ?? 'no-head'
  // .gate-cache 是本层自己的缓存目录：不能进指纹，否则缓存永远不命中。
  const status =
    gitOutput(worktree, ['status', '--porcelain', '--', '.', ':(exclude).gate-cache']) ?? ''
  let lockContent = 'no-lock'
  const lockPath = join(worktree, 'bun.lock')
  if (existsSync(lockPath)) lockContent = readFileSync(lockPath, 'utf8')
  return computeFingerprintFromParts({ head, status, lockContent })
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
      console.log(fingerprint)
      break
    case 'decide': {
      const lane = requireFlag(rest, '--lane')
      const { decision, cachedLogPath } = decideLane(readLaneRecord(worktree, fingerprint, lane))
      console.log(decision === 'skip' ? `skip ${cachedLogPath}` : 'run')
      break
    }
    case 'record': {
      const lane = requireFlag(rest, '--lane')
      const status = requireFlag(rest, '--status')
      const logPath = requireFlag(rest, '--log')
      if (status !== 'green' && status !== 'red') {
        console.error(`--status 必须是 green|red，收到 ${status}`)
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
