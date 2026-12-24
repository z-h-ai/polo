#!/usr/bin/env bun
/**
 * POO-494 — E2E 起跑环境预检（polo-acceptance-facts SKILL.md §1 五项自检的脚本化）。
 *
 * 用法：
 *   bun scripts/e2e-preflight.ts --instance-root <路径> --worktree <路径> \
 *     [--require-model <modelId>]… [--port <端口>]… [--space-id <uuid>] \
 *     [--build-cmd <命令>] [--log-dir <目录>] [--staging-base-url <url>]
 *
 * 输出：逐项 JSON 行 {id, status: "pass"|"autofixed"|"blocked", detail}，
 * 末行四字段汇总（总结论 / 检查项数与通过数 / blocked 清单 / 日志文件路径）。
 * 退出码：全绿或全部自愈成功 = 0；任何 blocked = 2。
 *
 * 检查项与分级行为（对应 SKILL.md §1）：
 *   dir-realpath    实例目录/工作树必须 realpath（软链 → autofixed 改用真实路径继续）
 *   build-freshness 构建产物 vs 源树新鲜度；陈旧 → 自动重构建并显式检查退出码
 *                   （非 0 或拿不到退出码一律 blocked——BUILD_EXIT=1 被吞假绿是实证坑）；
 *                   重构建在第 1 项解析后的真实路径执行（esbuild 相对 --alias 因此指向本树，
 *                   软链工作树内联旧源码是实证坑）
 *   worker-link     messaging-whatsapp/wechat-worker 产物存在且 realpath 指向本候选树
 *                   （外指/缺失 → autofixed 重建链接后重检，仍坏 → blocked）
 *   staging-config  --require-model 列表按 staging-admin-verification.md §2 只读检测是否点亮
 *                   （缺 → blocked 并列出缺项；点亮动作由调用方 Agent 按绿单自主完成后重跑，
 *                   本脚本绝不写任何 staging 配置）
 *   port-free       lsof 检查端口占用；被占 → blocked 并输出占用者 pid 与 cwd，
 *                   任何情况下不 kill 进程
 *
 * 检测本体目标 ≤1 分钟（自愈触发的重构建/重装时间不计入检测，见日志 detection_ms）。
 */

import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary.ts'

export type PreflightStatus = 'pass' | 'autofixed' | 'blocked'

export interface PreflightItem {
  id: string
  status: PreflightStatus
  detail: string
}

/** 同步命令跑器：exitCode=null 表示无法确认退出码（按 blocked 处理）。 */
export interface SyncRunResult {
  exitCode: number | null
  stdout: string
  stderrTail: string
}
export type SyncRunner = (cmd: string[], cwd: string) => SyncRunResult

export const defaultRunner: SyncRunner = (cmd, cwd) => {
  const res = spawnSync(cmd[0], cmd.slice(1), { cwd, encoding: 'utf8' })
  if (res.error) return { exitCode: null, stdout: '', stderrTail: String(res.error) }
  return {
    exitCode: res.status,
    stdout: res.stdout ?? '',
    stderrTail: (res.stderr ?? '').trim().split('\n').slice(-8).join('\n'),
  }
}

export interface StagingQueryInput {
  baseUrl: string
  spaceId?: string
  models: string[]
}
export interface StagingQueryResult {
  lit: string[]
  missing: string[]
  /** 只读查询失败/缺前置时的一句话说明；成功时缺省 */
  note?: string
}
export type StagingQuery = (input: StagingQueryInput) => Promise<StagingQueryResult>

export const DEFAULT_STAGING_BASE_URL = 'https://staging.admin.z-h-ai.com/'
export const DEFAULT_BUILD_CMD = 'bun run electron:build'

/** dev/E2E 形态下客户端按 cwd 解析的 native worker 产物（apps/electron/src/main/index.ts）。 */
export const WORKER_PACKAGES = [
  { id: 'messaging-whatsapp-worker', buildCmd: 'bun run build:wa-worker' },
  { id: 'messaging-wechat-worker', buildCmd: 'bun run build:wechat-worker' },
]

export interface PreflightOptions {
  instanceRoot: string
  worktree: string
  requireModels: string[]
  ports: number[]
  spaceId?: string
  buildCmd?: string
  logDir?: string
  stagingBaseUrl?: string
  /** 可注入：命令跑器（单测用 stub，不真跑构建） */
  runner?: SyncRunner
  /** 可注入：staging 只读查询（单测用 stub，不真连 staging） */
  queryStaging?: StagingQuery
}

export interface PreflightReport {
  items: PreflightItem[]
  /** 四字段汇总行（与逐项 JSON 一起输出） */
  summaryLine: string
  exitCode: 0 | 2
  logPath: string
  /** 自愈后实际生效的路径（realpath 解析后） */
  effectiveInstanceRoot: string
  effectiveWorktree: string
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

export function isInsideDir(dir: string, candidate: string): boolean {
  const base = dir.endsWith(sep) ? dir : dir + sep
  return candidate === dir || candidate.startsWith(base)
}

/** 源树新鲜度扫描要跳过的目录名（生成物/依赖不是“源树”）。 */
const FRESHNESS_SKIP_DIRS = new Set([
  'node_modules', 'dist', 'out', 'build', 'release', 'generated', '.git', '.turbo', '.gate-cache',
])

/** 找出 mtime 晚于 threshold 的源文件；凑够 50 个即可判定陈旧，提前收口。 */
export function findSourcesNewerThan(root: string, thresholdMs: number, limit = 50): string[] {
  const newer: string[] = []
  const walk = (dir: string, depth: number): void => {
    if (newer.length >= limit || depth > 12) return
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      if (FRESHNESS_SKIP_DIRS.has(entry.name)) continue
      const full = join(dir, entry.name)
      if (entry.isDirectory()) {
        walk(full, depth + 1)
      } else if (entry.isFile()) {
        try {
          if (statSync(full).mtimeMs > thresholdMs) newer.push(full)
        } catch {
          /* 消失的文件不参与判定 */
        }
        if (newer.length >= limit) return
      }
    }
  }
  walk(root, 0)
  return newer
}

/** 构建产物 vs 源树的新鲜度判定：产物缺失或存在更新的源文件 = 陈旧。 */
export function inspectBuildFreshness(
  worktree: string,
): { fresh: boolean; artifact: string; newerSources: string[] } {
  const artifact = join(worktree, 'apps', 'electron', 'dist', 'main.cjs')
  let artifactMs: number
  try {
    artifactMs = statSync(artifact).mtimeMs
  } catch {
    return { fresh: false, artifact, newerSources: [] }
  }
  const sourceRoots = [join(worktree, 'apps', 'electron', 'src')]
  const packagesDir = join(worktree, 'packages')
  try {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) sourceRoots.push(join(packagesDir, entry.name, 'src'))
    }
  } catch {
    /* 没有 packages 目录的布局就只看 apps/electron/src */
  }
  const newerSources = sourceRoots.flatMap((root) =>
    existsSync(root) ? findSourcesNewerThan(root, artifactMs) : [],
  )
  return { fresh: newerSources.length === 0, artifact, newerSources }
}

/** worker 产物链接检查：存在，且 realpath 不逃出本候选树（先解析真实路径再比较）。 */
export function inspectWorkerLink(
  worktree: string,
  workerPackage: string,
): { ok: boolean; expected: string; reason?: string } {
  const expected = join(worktree, 'packages', workerPackage, 'dist', 'worker.cjs')
  if (!existsSync(expected)) {
    return { ok: false, expected, reason: `产物缺失：${expected}` }
  }
  const real = realpathSync(expected)
  let base = worktree
  try {
    base = realpathSync(worktree)
  } catch {
    /* 目录不在了由上游 blocked */
  }
  if (!isInsideDir(base, real)) {
    return { ok: false, expected, reason: `产物 realpath 外指本树之外：${real}` }
  }
  return { ok: true, expected }
}

export interface PortOccupant {
  pid: string
  process?: string
  cwd?: string
}

/** lsof 只读查询端口占用者；不 kill、不发信号。 */
export function inspectPort(port: number, runner: SyncRunner = defaultRunner): {
  occupied: boolean
  error?: string
  occupant?: PortOccupant
} {
  const listed = runner(['lsof', '-iTCP:' + port, '-sTCP:LISTEN', '-Fp'], process.cwd())
  if (listed.exitCode === null) {
    return { occupied: true, error: 'lsof 不可用，无法确认端口空闲' }
  }
  const pidMatches = [...listed.stdout.matchAll(/^p(\d+)$/gm)].map((m) => m[1])
  if (pidMatches.length === 0) return { occupied: false }
  const pid = pidMatches[0]
  const cwdRes = runner(['lsof', '-a', '-p', pid, '-d', 'cwd', '-Fn'], process.cwd())
  const cwd = cwdRes.stdout.match(/^n(.+)$/m)?.[1]
  const commRes = runner(['ps', '-p', pid, '-o', 'comm='], process.cwd())
  const comm = commRes.stdout.trim()
  return { occupied: true, occupant: { pid, cwd, process: comm || undefined } }
}

// ---------------------------------------------------------------------------
// staging 只读查询（默认实现；单测一律注入 stub，不真连 staging）
// ---------------------------------------------------------------------------

function readAcceptanceAccount(): { identifier: string; password: string } | { error: string } {
  const file =
    process.env.POLO_ACCEPTANCE_ACCOUNTS_FILE ?? join(homedir(), '.polo-acceptance', 'accounts.json')
  if (!existsSync(file)) return { error: `缺存档账号档案：${file}（SKILL.md §3）` }
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
      accounts?: Record<string, { identifier?: string; password?: string }>
    }
    const account = parsed.accounts?.enterprise
    if (!account?.identifier || !account?.password) {
      return { error: `账号档案缺 enterprise 档 identifier/password：${file}` }
    }
    return { identifier: account.identifier, password: account.password }
  } catch (error) {
    return { error: `账号档案不可读：${file}（${String(error)}）` }
  }
}

/**
 * 只读验证 staging 模型点亮（staging-admin-verification.md §2 第 7 步口径）：
 * 业务登录（x-client: polo-webui）→ GET /api/llm-connections?productSpaceId=… →
 * connections 里的模型 id 覆盖 --require-model 列表。绝不写任何配置。
 */
export const defaultStagingQuery: StagingQuery = async (input) => {
  const models = input.models
  if (models.length === 0) return { lit: [], missing: [] }
  if (!input.spaceId) {
    return { lit: [], missing: models, note: '缺 --space-id：空间成员验证需要 productSpaceId' }
  }
  const account = readAcceptanceAccount()
  if ('error' in account) return { lit: [], missing: models, note: account.error }
  const base = input.baseUrl.endsWith('/') ? input.baseUrl : input.baseUrl + '/'
  try {
    const loginRes = await fetch(base + 'api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client': 'polo-webui' },
      body: JSON.stringify({ identifier: account.identifier, password: account.password }),
    })
    if (!loginRes.ok) {
      return { lit: [], missing: models, note: `staging 业务登录失败：HTTP ${loginRes.status}` }
    }
    const login = (await loginRes.json()) as { accessToken?: string }
    if (!login.accessToken) {
      return { lit: [], missing: models, note: 'staging 登录响应没有 accessToken' }
    }
    const connRes = await fetch(
      `${base}api/llm-connections?productSpaceId=${encodeURIComponent(input.spaceId)}`,
      { headers: { authorization: `Bearer ${login.accessToken}`, 'x-client': 'polo-webui' } },
    )
    if (!connRes.ok) {
      return { lit: [], missing: models, note: `llm-connections 查询失败：HTTP ${connRes.status}` }
    }
    const payload = (await connRes.json()) as {
      connections?: Array<{ models?: Array<string | { id?: string; model?: string; slug?: string }> }>
    }
    const available = new Set<string>()
    for (const connection of payload.connections ?? []) {
      for (const model of connection.models ?? []) {
        if (typeof model === 'string') available.add(model)
        else for (const key of [model.id, model.model, model.slug] as const) {
          if (typeof key === 'string') available.add(key)
        }
      }
    }
    const missing = models.filter((model) => !available.has(model))
    return { lit: models.filter((model) => available.has(model)), missing }
  } catch (error) {
    return { lit: [], missing: models, note: `staging 只读查询失败：${String(error)}` }
  }
}

// ---------------------------------------------------------------------------
// 编排
// ---------------------------------------------------------------------------

function logLine(log: string[], message: string): void {
  log.push(message)
}

function buildCommand(buildCmd: string): string[] {
  return ['/bin/bash', '-c', buildCmd]
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightReport> {
  const runner = options.runner ?? defaultRunner
  const queryStaging = options.queryStaging ?? defaultStagingQuery
  const items: PreflightItem[] = []
  const log: string[] = []
  const startedAt = new Date()
  let healMs = 0
  const timedHeal = <T>(action: () => T): T => {
    const start = Date.now()
    try {
      return action()
    } finally {
      healMs += Date.now() - start
    }
  }

  // ── 第 1 项：目录真实路径（实例目录 + 工作树都过 realpath） ──────────
  let instanceRoot = resolve(options.instanceRoot)
  let worktree = resolve(options.worktree)
  const symlinked: string[] = []
  if (!existsSync(instanceRoot)) {
    items.push({
      id: 'dir-realpath',
      status: 'blocked',
      detail: `实例目录不存在：${instanceRoot}`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree)
  }
  if (!existsSync(worktree)) {
    items.push({
      id: 'dir-realpath',
      status: 'blocked',
      detail: `工作树不存在：${worktree}`,
    })
    return finish(items, log, options, startedAt, healMs, instanceRoot, worktree)
  }
  const realInstance = realpathSync(instanceRoot)
  if (realInstance !== instanceRoot) {
    symlinked.push(`实例目录 ${instanceRoot} → ${realInstance}`)
    instanceRoot = realInstance
  }
  const realWorktree = realpathSync(worktree)
  if (realWorktree !== worktree) {
    symlinked.push(`工作树 ${worktree} → ${realWorktree}`)
    worktree = realWorktree
  }
  logLine(log, `# instance-root resolved: ${instanceRoot}`)
  logLine(log, `# worktree resolved: ${worktree}`)
  if (symlinked.length > 0) {
    items.push({
      id: 'dir-realpath',
      status: 'autofixed',
      detail: `输入落在软链，已改用真实路径继续：${symlinked.join('；')}（软链目录会被文件校验拒绝）`,
    })
  } else {
    items.push({
      id: 'dir-realpath',
      status: 'pass',
      detail: `实例目录与工作树均为真实路径：${instanceRoot}`,
    })
  }

  // ── 第 2 项：构建产物一致（陈旧 → 重构建，显式检查退出码） ──────────
  const freshness = inspectBuildFreshness(worktree)
  if (freshness.fresh) {
    items.push({
      id: 'build-freshness',
      status: 'pass',
      detail: `构建产物与源树一致：${freshness.artifact}`,
    })
  } else {
    logLine(
      log,
      freshness.newerSources.length > 0
        ? `# stale: ${freshness.newerSources.length} source file(s) newer than ${freshness.artifact}`
        : `# stale: artifact missing ${freshness.artifact}`,
    )
    const buildCmd = options.buildCmd ?? DEFAULT_BUILD_CMD
    const result = timedHeal(() => runner(buildCommand(buildCmd), worktree))
    logLine(log, `[heal] ${buildCmd} (cwd=${worktree}) → exit ${result.exitCode}`)
    if (result.exitCode === null) {
      items.push({
        id: 'build-freshness',
        status: 'blocked',
        detail: `产物陈旧且无法确认构建退出码（${buildCmd}）：拒绝假绿`,
      })
    } else if (result.exitCode !== 0) {
      items.push({
        id: 'build-freshness',
        status: 'blocked',
        detail: `重构建退出码 ${result.exitCode}（BUILD_EXIT 非 0 不被吞，拒绝跑旧产物假绿）`,
      })
    } else {
      items.push({
        id: 'build-freshness',
        status: 'autofixed',
        detail: `产物落后源树，已在真实路径 ${worktree} 重构建成功（exit 0）`,
      })
    }
  }

  // ── 第 3 项：worker 包链接（坏 → autofixed 重建链接，失败 → blocked） ──
  const workerVerdicts = WORKER_PACKAGES.map((pkg) => ({
    pkg: pkg.id,
    ...inspectWorkerLink(worktree, pkg.id),
  }))
  const badWorkers = workerVerdicts.filter((verdict) => !verdict.ok)
  if (badWorkers.length === 0) {
    items.push({
      id: 'worker-link',
      status: 'pass',
      detail: `worker 产物存在且指向本候选树（${WORKER_PACKAGES.map((p) => p.id).join('、')}）`,
    })
  } else {
    logLine(log, `# worker links bad: ${badWorkers.map((b) => `${b.pkg}(${b.reason})`).join(', ')}`)
    const install = timedHeal(() => runner(['bun', 'install'], worktree))
    logLine(log, `[heal] bun install (cwd=${worktree}) → exit ${install.exitCode}`)
    if (install.exitCode !== 0) {
      items.push({
        id: 'worker-link',
        status: 'blocked',
        detail: `worker 产物链接损坏（${badWorkers.map((b) => b.pkg).join('、')}）且重建链接失败（bun install exit ${install.exitCode ?? 'unknown'}）`,
      })
    } else {
      // 装完依赖后仍缺失的产物补跑对应 worker 构建（链接好了才构建）。
      for (const pkg of WORKER_PACKAGES) {
        const verdict = inspectWorkerLink(worktree, pkg.id)
        if (!verdict.ok && verdict.reason?.startsWith('产物缺失')) {
          const buildResult = timedHeal(() => runner(buildCommand(pkg.buildCmd), worktree))
          logLine(log, `[heal] ${pkg.buildCmd} (cwd=${worktree}) → exit ${buildResult.exitCode}`)
          if (buildResult.exitCode !== 0) {
            items.push({
              id: 'worker-link',
              status: 'blocked',
              detail: `${pkg.id} 产物缺失且构建失败（exit ${buildResult.exitCode ?? 'unknown'}）`,
            })
          }
        } else if (!verdict.ok) {
          items.push({
            id: 'worker-link',
            status: 'blocked',
            detail: `${pkg.id} ${verdict.reason}：重建链接后仍外指本树之外，拒绝跑别人的旧产物`,
          })
        }
      }
      if (!items.some((item) => item.id === 'worker-link')) {
        items.push({
          id: 'worker-link',
          status: 'autofixed',
          detail: `worker 产物链接损坏，已重建（bun install + worker 构建）并指向本候选树`,
        })
      }
    }
  }

  // ── 第 4 项：staging 配置点亮（只读；缺 → blocked 并列出缺项） ────────
  if (options.requireModels.length === 0) {
    items.push({
      id: 'staging-config',
      status: 'pass',
      detail: '未指定 --require-model，跳过 staging 配置点亮检测',
    })
  } else {
    const staging = await queryStaging({
      baseUrl: options.stagingBaseUrl ?? DEFAULT_STAGING_BASE_URL,
      spaceId: options.spaceId,
      models: options.requireModels,
    })
    logLine(
      log,
      `# staging query: lit=[${staging.lit.join(',')}] missing=[${staging.missing.join(',')}] note=${staging.note ?? '-'}`,
    )
    if (staging.missing.length === 0) {
      items.push({
        id: 'staging-config',
        status: 'pass',
        detail: `staging 配置已点亮：${staging.lit.join('、')}`,
      })
    } else {
      items.push({
        id: 'staging-config',
        status: 'blocked',
        detail: `staging 配置缺项：${staging.missing.join('、')}${staging.note ? `（${staging.note}）` : ''}——按绿单自主点亮后重跑预检；本脚本不写任何配置`,
      })
    }
  }

  // ── 第 5 项：端口占用（被占 → blocked；绝不 kill） ───────────────────
  if (options.ports.length === 0) {
    items.push({
      id: 'port-free',
      status: 'pass',
      detail: '未指定 --port，跳过端口占用检测',
    })
  } else {
    const blockedPorts: string[] = []
    for (const port of options.ports) {
      const verdict = inspectPort(port, runner)
      logLine(
        log,
        `# port ${port}: ${verdict.error ? `error(${verdict.error})` : verdict.occupied ? `occupied by pid=${verdict.occupant?.pid}` : 'free'}`,
      )
      if (verdict.error) {
        blockedPorts.push(`${port}（${verdict.error}）`)
      } else if (verdict.occupied && verdict.occupant) {
        const who = [
          `pid=${verdict.occupant.pid}`,
          verdict.occupant.process ? `(${verdict.occupant.process})` : '',
          verdict.occupant.cwd ? `cwd=${verdict.occupant.cwd}` : '',
        ]
          .filter(Boolean)
          .join(' ')
        blockedPorts.push(`${port} 被占用：${who}`)
      } else if (verdict.occupied) {
        blockedPorts.push(`${port} 被占用（占用者信息读取失败）`)
      }
    }
    if (blockedPorts.length === 0) {
      items.push({
        id: 'port-free',
        status: 'pass',
        detail: `端口空闲：${options.ports.join('、')}`,
      })
    } else {
      items.push({
        id: 'port-free',
        status: 'blocked',
        detail: `${blockedPorts.join('；')}——报告占用者等人裁决，本脚本不 kill 任何进程`,
      })
    }
  }

  return finish(items, log, options, startedAt, healMs, instanceRoot, worktree)
}

function finish(
  items: PreflightItem[],
  log: string[],
  options: PreflightOptions,
  startedAt: Date,
  healMs: number,
  instanceRoot: string,
  worktree: string,
): PreflightReport {
  const finishedAt = new Date()
  const blocked = items.filter((item) => item.status === 'blocked')
  const passed = items.filter((item) => item.status !== 'blocked').length
  const detectionMs = Math.max(0, finishedAt.getTime() - startedAt.getTime() - healMs)
  const logDir = resolve(options.logDir ?? join(process.cwd(), '.gate-cache'))
  mkdirSync(logDir, { recursive: true })
  const stamp = finishedAt.toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + String(finishedAt.getMilliseconds()).padStart(3, '0')
  const logPath = join(logDir, `preflight-${stamp}.log`)

  const summaryLine = formatGateSummary({
    verdict: blocked.length === 0 ? 'green' : 'red',
    counts: `${passed}/${items.length} 通过`,
    countsKey: '检查',
    failuresKey: 'blocked',
    failures: blocked.map((item) => item.id),
    logPath,
  })

  const header = [
    '# polo e2e preflight (POO-494)',
    `# started: ${startedAt.toISOString()} finished: ${finishedAt.toISOString()}`,
    `# instance-root: ${options.instanceRoot} -> ${instanceRoot}`,
    `# worktree: ${options.worktree} -> ${worktree}`,
    `# require-model: ${options.requireModels.join(',') || '-'}  ports: ${options.ports.join(',') || '-'}`,
    `# detection_ms: ${detectionMs} (heal_ms excluded from detection: ${healMs})`,
  ]
  if (detectionMs > 60_000) header.push(`# WARNING: detection took ${detectionMs}ms > 60s budget`)
  const logContent =
    header.join('\n') + '\n' + log.map((line) => line + '\n').join('') +
    items.map((item) => JSON.stringify(item) + '\n').join('') +
    summaryLine + '\n'
  writeFileSync(logPath, logContent, { mode: 0o600 })

  return {
    items,
    summaryLine,
    exitCode: blocked.length === 0 ? 0 : 2,
    logPath,
    effectiveInstanceRoot: instanceRoot,
    effectiveWorktree: worktree,
  }
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const { values } = parseArgs({
    args: Bun.argv.slice(2),
    options: {
      'instance-root': { type: 'string' },
      worktree: { type: 'string' },
      'require-model': { type: 'string', multiple: true },
      port: { type: 'string', multiple: true },
      'space-id': { type: 'string' },
      'build-cmd': { type: 'string' },
      'log-dir': { type: 'string' },
      'staging-base-url': { type: 'string' },
    },
    strict: true,
  })
  if (!values['instance-root'] || !values.worktree) {
    console.error(
      '用法：bun scripts/e2e-preflight.ts --instance-root <路径> --worktree <路径> [--require-model <id>]… [--port <n>]… [--space-id <uuid>]',
    )
    process.exit(2)
  }
  const ports = (values.port ?? []).map((raw) => Number.parseInt(raw, 10))
  if (ports.some((port) => !Number.isInteger(port) || port <= 0)) {
    console.error('--port 必须是正整数端口')
    process.exit(2)
  }
  const report = await runPreflight({
    instanceRoot: values['instance-root'],
    worktree: values.worktree,
    requireModels: values['require-model'] ?? [],
    ports,
    spaceId: values['space-id'],
    buildCmd: values['build-cmd'],
    logDir: values['log-dir'],
    stagingBaseUrl: values['staging-base-url'],
  })
  for (const item of report.items) {
    console.log(JSON.stringify(item))
  }
  console.log(report.summaryLine)
  process.exit(report.exitCode)
}

if (import.meta.main) {
  await main()
}
