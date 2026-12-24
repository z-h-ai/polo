import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  defaultRunner,
  inspectWorkerLink,
  runPreflight,
  type SyncRunner,
} from '../e2e-preflight.ts'

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function tempRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), 'poo494-' + label + '-'))
  roots.push(root)
  return root
}

/** 绿色工作树布局：产物新鲜（无源文件）、两个 worker 产物真实存在。 */
function makeGreenWorktree(root: string, name = 'wt'): string {
  const worktree = join(root, name)
  mkdirSync(join(worktree, 'apps', 'electron', 'dist'), { recursive: true })
  writeFileSync(join(worktree, 'apps', 'electron', 'dist', 'main.cjs'), 'console.log("main")\n')
  for (const pkg of ['messaging-whatsapp-worker', 'messaging-wechat-worker']) {
    mkdirSync(join(worktree, 'packages', pkg, 'dist'), { recursive: true })
    writeFileSync(join(worktree, 'packages', pkg, 'dist', 'worker.cjs'), 'module.exports = 1\n')
  }
  return worktree
}

/** 陈旧布局：main.cjs 的 mtime 拨到过去，再放一个更新的源文件。 */
function makeStale(worktree: string): void {
  const artifact = join(worktree, 'apps', 'electron', 'dist', 'main.cjs')
  const old = new Date(Date.now() - 60_000)
  utimesSync(artifact, old, old)
  mkdirSync(join(worktree, 'apps', 'electron', 'src'), { recursive: true })
  writeFileSync(join(worktree, 'apps', 'electron', 'src', 'index.ts'), 'export {}\n')
}

interface RecordedCall {
  cmd: string[]
  cwd: string
}

/** 可编程 stub：按命令特征分流，可夹带 fixture 自愈动作。 */
function stubRunner(
  calls: RecordedCall[],
  handlers: Array<{
    match: (cmd: string[]) => boolean
    run?: () => void
    exitCode: number | null
  }>,
): SyncRunner {
  return (cmd, cwd) => {
    calls.push({ cmd, cwd })
    const handler = handlers.find((h) => h.match(cmd))
    if (!handler) return { exitCode: 0, stdout: '', stderrTail: '' }
    handler.run?.()
    return { exitCode: handler.exitCode, stdout: '', stderrTail: 'stub' }
  }
}

const isBashBuild = (cmd: string[]) => cmd[0] === '/bin/bash' && cmd[1] === '-c'
const isBunInstall = (cmd: string[]) => cmd[0] === 'bun' && cmd[1] === 'install'
const touchesArtifact = (worktree: string) => () => {
  const artifact = join(worktree, 'apps', 'electron', 'dist', 'main.cjs')
  writeFileSync(artifact, 'console.log("rebuilt")\n')
}

const baseOptions = (root: string, worktree: string, instanceRoot: string) => ({
  instanceRoot,
  worktree,
  requireModels: [] as string[],
  ports: [] as number[],
  logDir: join(root, 'cache'),
  queryStaging: async () => ({ lit: [], missing: [] }),
})

describe('POO-494 e2e-preflight', () => {
  it('PF-01: 软链实例目录 → autofixed，后续检查改用解析后的真实路径', async () => {
    const root = tempRoot('pf01')
    mkdirSync(join(root, 'x'), { recursive: true })
    const realInstance = realpathSync(join(root, 'x'))
    const link = join(root, 'link-to-instance')
    symlinkSync(realInstance, link)
    const worktree = makeGreenWorktree(root)
    const calls: RecordedCall[] = []
    const report = await runPreflight({
      ...baseOptions(root, worktree, link),
      runner: stubRunner(calls, []),
    })
    const item = report.items.find((entry) => entry.id === 'dir-realpath')
    expect(item?.status).toBe('autofixed')
    expect(item?.detail).toContain('真实路径')
    expect(report.effectiveInstanceRoot).toBe(realInstance)
    expect(report.effectiveWorktree).toBe(realpathSync(worktree))
    expect(report.exitCode).toBe(0)
  })

  it('PF-02: 陈旧产物 → autofixed 重构建，且重构建在第 1 项解析后的真实路径执行', async () => {
    const root = tempRoot('pf02')
    const realWorktree = makeGreenWorktree(root)
    makeStale(realWorktree)
    const worktreeLink = join(root, 'wt-link')
    symlinkSync(realWorktree, worktreeLink)
    const calls: RecordedCall[] = []
    const report = await runPreflight({
      ...baseOptions(root, worktreeLink, root),
      runner: stubRunner(calls, [
        { match: isBashBuild, run: touchesArtifact(realWorktree), exitCode: 0 },
      ]),
    })
    const item = report.items.find((entry) => entry.id === 'build-freshness')
    expect(item?.status).toBe('autofixed')
    expect(item?.detail).toContain('exit 0')
    // 软链工作树被第 1 项解析；重构建必须落在真实路径（esbuild 相对 --alias 指向本树）
    const buildCall = calls.find((call) => isBashBuild(call.cmd))
    expect(buildCall?.cwd).toBe(realpathSync(realWorktree))
    expect(report.exitCode).toBe(0)
  })

  it('PF-03: worker 产物缺失 → autofixed 重建链接；构建兜底失败 → blocked', async () => {
    const root = tempRoot('pf03')
    const worktree = makeGreenWorktree(root)
    rmSync(join(worktree, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'))

    // 场景 A：bun install 重建链接（stub 恢复产物）→ autofixed
    const callsA: RecordedCall[] = []
    const reportA = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner(callsA, [
        {
          match: isBunInstall,
          run: () =>
            writeFileSync(
              join(worktree, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'),
              'module.exports = 1\n',
            ),
          exitCode: 0,
        },
        { match: isBashBuild, exitCode: 0 },
      ]),
    })
    const itemA = reportA.items.find((entry) => entry.id === 'worker-link')
    expect(itemA?.status).toBe('autofixed')
    expect(itemA?.detail).toContain('重建')
    expect(callsA.some((call) => isBunInstall(call.cmd))).toBe(true)
    expect(reportA.exitCode).toBe(0)

    // 场景 B：install 没修好、worker 构建兜底退出码非 0 → blocked
    rmSync(join(worktree, 'packages', 'messaging-whatsapp-worker', 'dist', 'worker.cjs'))
    const reportB = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], [
        { match: isBunInstall, exitCode: 0 },
        { match: (cmd) => isBashBuild(cmd) && cmd[2].includes('build:wa-worker'), exitCode: 1 },
      ]),
    })
    const itemB = reportB.items.find((entry) => entry.id === 'worker-link')
    expect(itemB?.status).toBe('blocked')
    expect(itemB?.detail).toContain('构建失败')
    expect(reportB.exitCode).toBe(2)
  })

  it('PF-04: 假 worker 布局外指他树 → 修复后 autofixed；自愈失败 → blocked', async () => {
    const root = tempRoot('pf04')
    const worktree = makeGreenWorktree(root)
    // 外指布局：wechat worker 包整个软链到“别的树”
    const foreign = join(root, 'foreign-tree', 'packages', 'messaging-wechat-worker')
    mkdirSync(join(foreign, 'dist'), { recursive: true })
    writeFileSync(join(foreign, 'dist', 'worker.cjs'), 'from-another-tree\n')
    rmSync(join(worktree, 'packages', 'messaging-wechat-worker'), { recursive: true })
    symlinkSync(foreign, join(worktree, 'packages', 'messaging-wechat-worker'))
    expect(inspectWorkerLink(worktree, 'messaging-wechat-worker').ok).toBe(false)

    // 场景 A：bun install 把软链换成真实链接 → autofixed
    const reportA = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], [
        {
          match: isBunInstall,
          run: () => {
            rmSync(join(worktree, 'packages', 'messaging-wechat-worker'))
            mkdirSync(join(worktree, 'packages', 'messaging-wechat-worker', 'dist'), {
              recursive: true,
            })
            writeFileSync(
              join(worktree, 'packages', 'messaging-wechat-worker', 'dist', 'worker.cjs'),
              'module.exports = 1\n',
            )
          },
          exitCode: 0,
        },
        { match: isBashBuild, exitCode: 0 },
      ]),
    })
    const itemA = reportA.items.find((entry) => entry.id === 'worker-link')
    expect(itemA?.status).toBe('autofixed')
    expect(reportA.exitCode).toBe(0)

    // 场景 B：重新弄坏成外指布局，install 退出码非 0 → blocked
    rmSync(join(worktree, 'packages', 'messaging-wechat-worker'), { recursive: true })
    symlinkSync(foreign, join(worktree, 'packages', 'messaging-wechat-worker'))
    const reportB = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], [{ match: isBunInstall, exitCode: 3 }]),
    })
    const itemB = reportB.items.find((entry) => entry.id === 'worker-link')
    expect(itemB?.status).toBe('blocked')
    expect(itemB?.detail).toContain('重建链接失败')
    expect(reportB.exitCode).toBe(2)

    // 场景 C：install “成功”但外指仍在 → blocked（拒绝跑别人的旧产物）
    const reportC = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], [{ match: isBunInstall, exitCode: 0 }]),
    })
    const itemC = reportC.items.find((entry) => entry.id === 'worker-link')
    expect(itemC?.status).toBe('blocked')
    expect(itemC?.detail).toContain('外指')
    expect(reportC.exitCode).toBe(2)
  })

  it('PF-05: staging 配置缺模型 → blocked 并列出缺项（stub 查询，不真连 staging）', async () => {
    const root = tempRoot('pf05')
    const worktree = makeGreenWorktree(root)
    const queries: string[][] = []
    const missingReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: ['glm-4.7', 'claude-sonnet'],
      queryStaging: async (input) => {
        queries.push(input.models)
        return { lit: ['glm-4.7'], missing: ['claude-sonnet'], note: '礼品额度已耗尽' }
      },
    })
    const item = missingReport.items.find((entry) => entry.id === 'staging-config')
    expect(item?.status).toBe('blocked')
    expect(item?.detail).toContain('claude-sonnet')
    expect(item?.detail).toContain('缺项')
    expect(item?.detail).toContain('礼品额度已耗尽')
    expect(missingReport.exitCode).toBe(2)
    expect(queries).toEqual([['glm-4.7', 'claude-sonnet']])

    // 全部点亮 → pass，退出码 0
    const litReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: ['glm-4.7'],
      queryStaging: async () => ({ lit: ['glm-4.7'], missing: [] }),
    })
    expect(litReport.items.find((entry) => entry.id === 'staging-config')?.status).toBe('pass')
    expect(litReport.exitCode).toBe(0)
  })

  it('PF-06: 端口被真实监听进程占用 → blocked 含占用者 pid 与 cwd，退出码 2', async () => {
    const root = tempRoot('pf06')
    const worktree = makeGreenWorktree(root)
    const server = Bun.listen({
      hostname: '127.0.0.1',
      port: 0,
      socket: {
        open() {},
        data() {},
        close() {},
        end() {},
      },
    })
    try {
      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        runner: defaultRunner,
        ports: [server.port],
      })
      const item = report.items.find((entry) => entry.id === 'port-free')
      expect(item?.status).toBe('blocked')
      expect(item?.detail).toMatch(new RegExp(`pid=${process.pid}\\b`))
      expect(item?.detail).toContain('cwd=')
      expect(item?.detail).toContain(String(server.port))
      expect(report.exitCode).toBe(2)
    } finally {
      server.stop(true)
    }
  })

  it('PF-07: 全绿 → 退出码 0，末行四字段汇总，日志真实落盘（端到端跑真脚本）', () => {
    const root = tempRoot('pf07')
    const worktree = makeGreenWorktree(root)
    mkdirSync(join(root, 'x'), { recursive: true })
    const instanceDir = realpathSync(join(root, 'x'))
    const script = join(import.meta.dir, '..', 'e2e-preflight.ts')
    const proc = spawnSync(
      'bun',
      [script, '--instance-root', instanceDir, '--worktree', realpathSync(worktree), '--log-dir', join(root, 'cache')],
      { encoding: 'utf8' },
    )
    expect(proc.status).toBe(0)
    const lines = (proc.stdout ?? '').trim().split('\n')
    const summaryLine = lines[lines.length - 1]
    expect(summaryLine).toMatch(/^总结论=green \| 检查=5\/5 通过 \| blocked=无 \| 日志=/)
    const items = lines.slice(0, -1).map((line) => JSON.parse(line) as Record<string, unknown>)
    expect(items).toHaveLength(5)
    for (const item of items) {
      expect(Object.keys(item).sort()).toEqual(['detail', 'id', 'status'])
      expect(item.status).toBe('pass')
    }
    const logPath = summaryLine.split('日志=')[1]
    expect(existsSync(logPath)).toBe(true)
    const logContent = readFileSync(logPath, 'utf8')
    expect(logContent).toContain('detection_ms')
    expect(logContent).toContain('build-freshness')
    expect(logContent).toContain(summaryLine)
  })

  it('重构建退出码非 0 / 拿不到退出码 → blocked（BUILD_EXIT=1 不被吞假绿）', async () => {
    const root = tempRoot('pf-exit')
    const worktree = makeGreenWorktree(root)
    makeStale(worktree)

    const calls: RecordedCall[] = []
    const redReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner(calls, [{ match: isBashBuild, exitCode: 1 }]),
    })
    const redItem = redReport.items.find((entry) => entry.id === 'build-freshness')
    expect(redItem?.status).toBe('blocked')
    expect(redItem?.detail).toContain('退出码 1')
    expect(redReport.exitCode).toBe(2)

    const unknownWorktree = makeGreenWorktree(root, 'wt-u')
    makeStale(unknownWorktree)
    const unknownReport = await runPreflight({
      ...baseOptions(root, unknownWorktree, root),
      runner: stubRunner([], [{ match: isBashBuild, exitCode: null }]),
    })
    const unknownItem = unknownReport.items.find((entry) => entry.id === 'build-freshness')
    expect(unknownItem?.status).toBe('blocked')
    expect(unknownItem?.detail).toContain('无法确认构建退出码')
    expect(unknownReport.exitCode).toBe(2)
  })

  it('worker 产物路径存在且指向本候选树 → pass（inspectWorkerLink 基线）', () => {
    const root = tempRoot('pf-worker-ok')
    const worktree = makeGreenWorktree(root)
    expect(inspectWorkerLink(worktree, 'messaging-whatsapp-worker')).toMatchObject({ ok: true })
    expect(inspectWorkerLink(worktree, 'missing-worker')).toMatchObject({ ok: false })
  })
})
