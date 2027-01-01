/**
 * POO-666 — 子命令解析与退出码（run.mjs 的实现体）。
 *
 * 子命令（Plan）：preflight | next | cleanup --app <id> --marker <marker> | abort |
 * compare <dirA> <dirB> | report。
 * 通用参数：--evidence-dir <E>（缺省 polo-dir/.task/acceptance/POO-666/<运行编号>，
 * 必须在工作树外）、--instance <N>（缺省 66）、--instance-root <根>（缺省 ~/polo-acceptance，
 * 真实路径不用 /tmp）、--account <档案>（缺省 enterprise）、--fixed-bot <名>（ACC-02 必填）、
 * --admin-base <域名>（缺省 zhihui-ai.feishu.cn）、--admin-url <staging 地址>（起实例用）。
 * 退出码（所有子命令一致）：0 全绿/完成；1 有检查未过；2 前置不满足且未起任何东西；
 * 3 红单需人（NEED_USER:*）；4 已写出 handoff 等 Agent（仅 next）；5 仍有带标记的
 * 测试应用残留。
 */

import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { assertOutsideRepo } from '../../live-admin/launch.ts'
import { evidencePaths, initEvidenceForCleanup } from './state.ts'
import type { JourneyResults } from './checks.ts'
import { initRun, runCompare, runNext, type JourneyOptions } from './journey.ts'

const REPO_ROOT = resolve(import.meta.dir, '..', '..', '..', '..', '..')

function assertOutsideRepoStrict(dir: string, label: string): string {
  // evidence 目录必须在工作树外（launch.ts 同规），提前拒绝。
  try {
    assertOutsideRepo(dir, REPO_ROOT, label)
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exit(2)
  }
  return dir
}

interface CommonArgs {
  evidenceDir: string
  instance: number
  instanceRoot: string
  account: string
  fixedBot?: string
  adminBase: string
  adminUrl: string
}

function parseCommon(values: Record<string, string | boolean | string[] | undefined>): CommonArgs {
  const evidenceDir = assertOutsideRepoStrict(
    resolve(String(values['evidence-dir'] ?? join('/Users/wow/project/z-h-ai/polo-dir/.task/acceptance/POO-666', String(Date.now())))),
    '证据目录',
  )
  const instanceRoot = resolve(String(values['instance-root'] ?? join(homedir(), 'polo-acceptance')))
  if (instanceRoot.startsWith('/tmp/') || instanceRoot === '/tmp') {
    console.error('实例根不允许落在 /tmp（真实路径）：--instance-root <根>')
    process.exit(2)
  }
  return {
    evidenceDir,
    instance: Number.parseInt(String(values.instance ?? '66'), 10),
    instanceRoot,
    account: String(values.account ?? 'enterprise'),
    fixedBot: values['fixed-bot'] ? String(values['fixed-bot']) : undefined,
    adminBase: String(values['admin-base'] ?? 'zhihui-ai.feishu.cn'),
    adminUrl: String(values['admin-url'] ?? 'https://staging.admin.z-h-ai.com/'),
  }
}

function journeyOptions(c: CommonArgs): JourneyOptions {
  return {
    repoRoot: REPO_ROOT,
    evidenceDir: c.evidenceDir,
    instance: c.instance,
    instanceRoot: c.instanceRoot,
    adminUrl: c.adminUrl,
    accountProfile: c.account,
    fixedBot: c.fixedBot,
    adminBase: c.adminBase,
  }
}

function journeyOptionsLimited(c: CommonArgs, stopAfterStepNum: string): JourneyOptions {
  return { ...journeyOptions(c), stopAfterStepNum }
}

function printOutcome(prefix: string, r: { exitCode: number; detail: string }): never {
  console.log(`[poo666] ${prefix} exit=${r.exitCode}：${r.detail}`)
  process.exit(r.exitCode)
}

export async function main(): Promise<void> {
  const argv = Bun.argv.slice(2)
  const command = argv[0]
  const { values, positionals } = parseArgs({
    args: argv.slice(1),
    options: {
      'evidence-dir': { type: 'string' },
      instance: { type: 'string' },
      'instance-root': { type: 'string' },
      account: { type: 'string' },
      'fixed-bot': { type: 'string' },
      'admin-base': { type: 'string' },
      'admin-url': { type: 'string' },
      app: { type: 'string' },
      marker: { type: 'string' },
      'max-turns': { type: 'string' },
      'delete-orphans': { type: 'boolean' },
    },
    strict: true,
    allowPositionals: true,
  })

  switch (command) {
    case 'preflight': {
      const c = parseCommon(values)
      const state = initRun(journeyOptions(c))
      console.log(`[poo666] run 已建：runId=${state.runId} marker=${state.marker} evidence=${c.evidenceDir}`)
      // 只跑到步骤 01（预检全部项（POO-680 起含首项 wow2-host）+ 夹具①备份），不自动起实例；blocked 退 2。
      const r = await runNext(journeyOptionsLimited(c, '01'))
      printOutcome('preflight', r)
    }
    case 'next': {
      const c = parseCommon(values)
      const r = await runNext(journeyOptions(c))
      if (r.exitCode === 4) {
        console.log(`[poo666] handoff 已写出：${r.handoffFile}`)
        console.log('[poo666] Agent 按 AGENT-STEPS.md 做浏览器步，写结果文件后再跑 next。')
      }
      printOutcome('next', r)
    }
    case 'cleanup': {
      const c = parseCommon(values)
      const appId = values.app
      const marker = values.marker
      if (!appId || !marker) {
        console.error('用法：run.mjs cleanup --app <id> --marker <marker>（两者都必须来自 created-app.json）')
        process.exit(2)
      }
      const r = await runCleanup(c, appId, marker)
      printOutcome('cleanup', r)
    }
    case 'abort': {
      const c = parseCommon(values)
      const paths = evidencePaths(c.evidenceDir)
      const deps = (await import('./journey.ts')).makeJourneyDeps(journeyOptions(c))
      const { abortJourney } = await import('./state.ts')
      const r = await abortJourney(paths, deps)
      printOutcome('abort', r)
    }
    case 'compare': {
      const [dirA, dirB] = positionals
      if (!dirA || !dirB) {
        console.error('用法：run.mjs compare <dirA> <dirB>（两个 run 的证据目录）')
        process.exit(2)
      }
      const r = await runCompare(join(dirA, 'results.json'), join(dirB, 'results.json'))
      printOutcome('compare', r)
    }
    case 'report': {
      const c = parseCommon(values)
      const paths = evidencePaths(c.evidenceDir)
      if (!existsSync(paths.resultsFile)) {
        console.error(`results.json 不存在：${paths.resultsFile}`)
        process.exit(2)
      }
      const results = JSON.parse(readFileSync(paths.resultsFile, 'utf8')) as JourneyResults
      const { renderReport, writeReport } = await import('./checks.ts')
      process.stdout.write(renderReport(results) + '\n')
      writeReport(paths.root, results)
      process.exit(results.exitCode === 0 && results.checks.every((x) => x.ok === true) ? 0 : 1)
    }
    default:
      console.error('用法：bun apps/electron/e2e/poo666-fullchain/run.mjs <preflight|next|cleanup|abort|compare|report> [通用参数]')
      console.error('退出码：0 全绿；1 有检查未过；2 前置不满足；3 NEED_USER；4 handoff 等 Agent；5 标记应用残留')
      process.exit(2)
  }
}

/** `cleanup`：择日重跑的独立清理——先按 created-app.json 核对参数，再走 H05 两段。 */
async function runCleanup(c: CommonArgs, appId: string, marker: string): Promise<{ exitCode: number; detail: string }> {
  const paths = evidencePaths(c.evidenceDir)
  const created = initEvidenceForCleanup(paths)
  if (!created) return { exitCode: 2, detail: 'created-app.json 缺失或损坏——没有清理凭据' }
  if (created.appId !== appId || created.marker !== marker) {
    return {
      exitCode: 2,
      detail: `参数与清理凭据不符：--app ${appId} --marker ${marker} vs created-app.json ${created.appId} / ${created.marker}——拒绝（红线：只动凭据指向的本 run 应用）`,
    }
  }
  // 把游标拨到 H05-resolve（14），阶段标 cleanup-standalone：17 之后即收口。
  const { loadState, saveState, STEP_SEQUENCE } = await import('./state.ts')
  const state = loadState(paths)
  if (!state) return { exitCode: 2, detail: 'state.json 缺失——先跑 preflight 建 run' }
  const idx = STEP_SEQUENCE.findIndex((s) => s.name === 'H05-resolve')
  state.stepIndex = idx
  state.phase = 'cleanup-standalone'
  saveState(paths, state)
  const r = await runNext(journeyOptions(c))
  return r
}

// cleanup-standalone 阶段的收口在 journey.runScriptStep 内（步骤 17 之后 stop）——
// 通过检查 state.phase：为兼容 phase 检查，journey 的 finalize 用 checks 汇总退出码。
if (import.meta.main) {
  await main().catch((error) => {
    console.error(`[poo666] 未预期异常（fail-closed）：${error instanceof Error ? error.stack?.slice(0, 800) ?? error.message : String(error)}`)
    process.exit(1)
  })
}
