import { afterEach, describe, expect, it } from 'bun:test'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  copyFileSync,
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
  ACCEPTANCE_BROWSER_STUB_ACK_ENV,
  ACCEPTANCE_BROWSER_STUB_ENV,
  defaultRunner,
  inspectBuildFreshness,
  inspectOpenExternalGuard,
  inspectWorkerLink,
  PRODUCTION_SHAPE_CMD_ENV,
  runPreflight,
  validateStagingBaseUrl,
  defaultStagingQuery,
  type AcceptanceBrowserProbe,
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

/** 真仓 launch.ts：第 6 项 open-external-guard 读候选树该文件静态断言 guard 接线（POO-544）。 */
const REAL_LAUNCH_TS = join(import.meta.dir, '..', '..', 'apps', 'electron', 'e2e', 'live-admin', 'launch.ts')

/** 绿色工作树布局：产物新鲜（无源文件）、两个 worker 产物真实存在、launch.ts 带全部 guard 标记。 */
function makeGreenWorktree(root: string, name = 'wt'): string {
  const worktree = join(root, name)
  mkdirSync(join(worktree, 'apps', 'electron', 'dist'), { recursive: true })
  writeFileSync(join(worktree, 'apps', 'electron', 'dist', 'main.cjs'), 'console.log("main")\n')
  for (const pkg of ['messaging-whatsapp-worker', 'messaging-wechat-worker']) {
    mkdirSync(join(worktree, 'packages', pkg, 'dist'), { recursive: true })
    writeFileSync(join(worktree, 'packages', pkg, 'dist', 'worker.cjs'), 'module.exports = 1\n')
  }
  // 第 6 项 fail-closed：夹具缺 launch.ts 会把「全绿」场景打成 exit 2。拷真仓 launch.ts，
  // guard 标记随源码演进不落空。
  mkdirSync(join(worktree, 'apps', 'electron', 'e2e', 'live-admin'), { recursive: true })
  copyFileSync(REAL_LAUNCH_TS, join(worktree, 'apps', 'electron', 'e2e', 'live-admin', 'launch.ts'))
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

/** 第 7 项（POO-547）的良性 stub：多数用例不关心这项，给固定绿、不真解析/不真 sweep。 */
const benignBrowserProbe: AcceptanceBrowserProbe = {
  resolveBrowser: async () => ({ version: '159.0.8154.112', binary: '/bin/echo' }),
  sweep: async () => ({ cleaned: 0, closed: 0, kept: 0 }),
  listUnmanaged: async () => ({ unmanaged: [], stranded: [] }),
}

const baseOptions = (root: string, worktree: string, instanceRoot: string) => ({
  instanceRoot,
  worktree,
  requireModels: [] as string[],
  ports: [] as number[],
  logDir: join(root, 'cache'),
  queryStaging: async () => ({ lit: [], missing: [] }),
  acceptanceBrowser: benignBrowserProbe,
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
    // 软链工作树被第 1 项解析；重构建以真实路径为 cwd 执行 worktree 自己的
    // 构建脚本——脚本相对自身所在树解析（import.meta.dir/ROOT_DIR 与 cwd 无关），
    // 产物确定落本候选树（原「esbuild 相对 --alias 因此指向本树」的说法有误，
    // alias 锚定不随 cwd 变，已按审查纠正）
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
    // 本用例专测端口项：合成树没有真实生产产物，shape 断言用测试假命令放行
    const prevShape = process.env[PRODUCTION_SHAPE_CMD_ENV]
    process.env[PRODUCTION_SHAPE_CMD_ENV] = 'exit 0'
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
      if (prevShape === undefined) delete process.env[PRODUCTION_SHAPE_CMD_ENV]
      else process.env[PRODUCTION_SHAPE_CMD_ENV] = prevShape
    }
  })

  it('PF-07: 全绿 → 退出码 0，末行四字段汇总，日志真实落盘（端到端跑真脚本）', () => {
    const root = tempRoot('pf07')
    const worktree = makeGreenWorktree(root)
    mkdirSync(join(root, 'x'), { recursive: true })
    const instanceDir = realpathSync(join(root, 'x'))
    const script = join(import.meta.dir, '..', 'e2e-preflight.ts')
    // 合成树没有真实生产产物；shape 断言用测试假命令放行（同 POO_LANE_TEST_BIN 惯例）
    const proc = spawnSync(
      'bun',
      [script, '--instance-root', instanceDir, '--worktree', realpathSync(worktree), '--log-dir', join(root, 'cache')],
      { encoding: 'utf8', env: { ...process.env, [PRODUCTION_SHAPE_CMD_ENV]: 'exit 0', [ACCEPTANCE_BROWSER_STUB_ENV]: '1', [ACCEPTANCE_BROWSER_STUB_ACK_ENV]: '1' } },
    )
    expect(proc.status).toBe(0)
    const stdoutRaw = proc.stdout ?? ''
    // y4：stub 生效必须显性化且措辞如实——横幅写明只有第 7 项是假的；汇总行 [STUB:第7项]。
    expect(stdoutRaw).toContain('[STUB]')
    expect(stdoutRaw).toContain('仅第 7 项（acceptance-browser）的结果来自内置假探测')
    const lines = stdoutRaw.trim().split('\n')
    const summaryLine = lines[lines.length - 1]
    expect(summaryLine).toMatch(/^\[STUB:第7项\] 总结论=green \| 检查=7\/7 通过 \| blocked=无 \| 日志=/)
    // SHAPE 旋钮覆盖（本用例设置了 env）会先打醒目横幅：逐项 JSON 按行首过滤
    const items = lines
      .slice(0, -1)
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { id: string; detail: string })
    expect(items).toHaveLength(7)
    expect(items.find((item) => item.id === 'acceptance-browser')?.status).toBe('pass')
    // 只有第 7 项带 [STUB] 前缀，其余 6 项是真实检测、不带。
    for (const item of items) {
      if (item.id === 'acceptance-browser') {
        expect(item.detail.startsWith('[STUB] ')).toBe(true)
      } else {
        expect(item.detail.startsWith('[STUB]')).toBe(false)
      }
    }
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

  it('PF-08: dev 形态产物（mtime 新鲜但无 renderer html）→ 重构建后过生产形态断言则 autofixed，仍不过或构建败则 blocked', async () => {
    const root = tempRoot('pf08')
    const worktree = makeGreenWorktree(root)
    // dev 形态盲区：mtime 比较通过（electron-dev 的 watch 产物比源新），但没有生产形态
    expect(inspectBuildFreshness(worktree).fresh).toBe(true)

    const shapeRunner = (rebuildProducesProduction: boolean, buildExit = 0): SyncRunner => {
      let shapeCalls = 0
      return (cmd) => {
        if (isBashBuild(cmd) && cmd[2]?.includes('--require-output')) {
          const fail = rebuildProducesProduction ? shapeCalls++ === 0 : true
          return { exitCode: fail ? 1 : 0, stdout: '', stderrTail: 'no built renderer pages (.html)' }
        }
        if (isBashBuild(cmd)) return { exitCode: buildExit, stdout: '', stderrTail: 'stub build' }
        return { exitCode: 0, stdout: '', stderrTail: '' }
      }
    }

    // 场景 A：首查生产形态败 → 重构建 → 复查过 → autofixed
    const callsA: RecordedCall[] = []
    const innerA = shapeRunner(true)
    const reportA = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: (cmd, cwd) => {
        callsA.push({ cmd, cwd })
        return innerA(cmd, cwd)
      },
    })
    const itemA = reportA.items.find((entry) => entry.id === 'build-freshness')
    expect(itemA?.status).toBe('autofixed')
    expect(itemA?.detail).toContain('重构建成功')
    expect(itemA?.detail).toContain('生产形态断言通过')
    const buildCallA = callsA.find((call) => isBashBuild(call.cmd) && !call.cmd[2]?.includes('--require-output'))
    expect(buildCallA?.cwd).toBe(realpathSync(worktree))
    expect(reportA.exitCode).toBe(0)

    // 场景 B：重构建后仍非生产形态（又构建出 dev 产物）→ blocked，拒绝假绿
    const reportB = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: shapeRunner(false),
    })
    const itemB = reportB.items.find((entry) => entry.id === 'build-freshness')
    expect(itemB?.status).toBe('blocked')
    expect(itemB?.detail).toContain('生产形态断言仍不通过')
    expect(reportB.exitCode).toBe(2)

    // 场景 C：重构建退出码非 0 → blocked（原有 fail-closed 语义在新路径保持）
    const reportC = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: shapeRunner(false, 1),
    })
    const itemC = reportC.items.find((entry) => entry.id === 'build-freshness')
    expect(itemC?.status).toBe('blocked')
    expect(itemC?.detail).toContain('重构建退出码 1')
    expect(reportC.exitCode).toBe(2)
  })

  it('PF-09: --staging-base-url 指向生产主机 → blocked，不发起任何查询（launch.ts validateAdminUrl 同规）', async () => {
    const root = tempRoot('pf09')
    const worktree = makeGreenWorktree(root)
    mkdirSync(join(worktree, 'apps', 'electron', 'resources'), { recursive: true })
    writeFileSync(
      join(worktree, 'apps/electron/resources/config-defaults.json'),
      JSON.stringify({ defaults: { adminUrl: 'https://prod.example.com/' } }) + '\n',
    )
    let queries = 0
    const report = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: ['glm-4.7'],
      stagingBaseUrl: 'https://prod.example.com:8443/',
      queryStaging: async () => {
        queries += 1
        return { lit: ['glm-4.7'], missing: [] }
      },
    })
    const item = report.items.find((entry) => entry.id === 'staging-config')
    expect(item?.status).toBe('blocked')
    expect(item?.detail).toContain('生产地址')
    expect(queries).toBe(0)
    expect(report.exitCode).toBe(2)

    // 非 prod 主机照常查询
    const okReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: ['glm-4.7'],
      stagingBaseUrl: 'https://staging.admin.example.com/',
      queryStaging: async () => {
        queries += 1
        return { lit: ['glm-4.7'], missing: [] }
      },
    })
    expect(okReport.items.find((entry) => entry.id === 'staging-config')?.status).toBe('pass')
    expect(queries).toBe(1)
  })

  it('PF-10: validateStagingBaseUrl——大小写/尾点/端口同主机拒绝，协议白名单，无默认配置不拦', () => {
    const root = tempRoot('pf10')
    const worktree = makeGreenWorktree(root)
    mkdirSync(join(worktree, 'apps', 'electron', 'resources'), { recursive: true })
    writeFileSync(
      join(worktree, 'apps/electron/resources/config-defaults.json'),
      JSON.stringify({ defaults: { adminUrl: 'https://Admin.Example.com/' } }) + '\n',
    )
    expect(validateStagingBaseUrl('https://admin.example.com./path', worktree)).toContain('拒绝')
    expect(validateStagingBaseUrl('https://ADMIN.EXAMPLE.COM:8443/', worktree)).toContain('拒绝')
    expect(validateStagingBaseUrl('https://staging.admin.example.com/', worktree)).toBeNull()
    expect(validateStagingBaseUrl('ftp://admin.example.com/', worktree)).toContain('只接受 http')
    expect(validateStagingBaseUrl('not a url', worktree)).toContain('不是合法地址')
    // 仓库默认配置缺失 → 只读检测不拦（记 note 的责任在调用方）
    expect(validateStagingBaseUrl('https://anything.example.com/', root)).toBeNull()
  })

  describe('PF-11: defaultStagingQuery 本地 Bun.serve 假端点覆盖', () => {
    const ACCOUNT_ENV = 'POLO_ACCEPTANCE_ACCOUNTS_FILE'
    interface SeenHeaders {
      loginHeaders?: Record<string, string>
      loginBody?: unknown
      connHeaders?: Record<string, string>
      requests: number
    }

    function writeAccountsFile(root: string, content: string, mode: number): string {
      const file = join(root, 'accounts.json')
      writeFileSync(file, content)
      chmodSync(file, mode)
      return file
    }

    function withEnv<T>(file: string | null, action: () => Promise<T>): Promise<T> {
      const prev = process.env[ACCOUNT_ENV]
      if (file === null) delete process.env[ACCOUNT_ENV]
      else process.env[ACCOUNT_ENV] = file
      return action().finally(() => {
        if (prev === undefined) delete process.env[ACCOUNT_ENV]
        else process.env[ACCOUNT_ENV] = prev
      })
    }

    const VALID_ACCOUNTS = JSON.stringify({
      accounts: { enterprise: { identifier: 'acc-user', password: 'acc-pass-CORRECT' } },
    })

    function makeServer(mode: string, seen: SeenHeaders) {
      return Bun.serve({
        port: 0,
        async fetch(req) {
          seen.requests += 1
          const url = new URL(req.url)
          if (mode === 'slow') {
            await Bun.sleep(600)
            return Response.json({ accessToken: 'tok' })
          }
          if (url.pathname === '/api/auth/login') {
            seen.loginHeaders = Object.fromEntries(req.headers)
            seen.loginBody = await req.json()
            if (mode === 'login-401') return new Response('no', { status: 401 })
            if (mode === 'no-token') return Response.json({})
            return Response.json({ accessToken: 'tok-123' })
          }
          if (url.pathname === '/api/llm-connections') {
            seen.connHeaders = Object.fromEntries(req.headers)
            return Response.json({
              connections: [
                { models: ['glm-4.7', { id: 'claude-x' }, { model: 'gemini-y' }] },
                { models: [{ slug: 'kimi-z' }] },
              ],
            })
          }
          return new Response('nf', { status: 404 })
        },
      })
    }

    it('端点/头/模型提取——业务登录头、Bearer、string 与对象模型形态都识别', async () => {
      const root = tempRoot('pf11-ok')
      const file = writeAccountsFile(root, VALID_ACCOUNTS, 0o600)
      const seen: SeenHeaders = { requests: 0 }
      const server = makeServer('ok', seen)
      try {
        const res = await withEnv(file, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 'space-1',
            models: ['glm-4.7', 'claude-x', 'gemini-y', 'kimi-z', 'missing-one'],
          }),
        )
        expect(res.note).toBeUndefined()
        expect(res.lit).toEqual(['glm-4.7', 'claude-x', 'gemini-y', 'kimi-z'])
        expect(res.missing).toEqual(['missing-one'])
        expect(seen.loginHeaders?.['x-client']).toBe('polo-webui')
        expect(seen.loginBody).toEqual({ identifier: 'acc-user', password: 'acc-pass-CORRECT' })
        expect(seen.connHeaders?.['authorization']).toBe('Bearer tok-123')
        expect(seen.connHeaders?.['x-client']).toBe('polo-webui')
        expect(seen.connHeaders?.['x-client']).toBe('polo-webui')
      } finally {
        server.stop(true)
      }
    })

    it('登录失败 / 缺 accessToken → note 说明且不带凭据', async () => {
      const root = tempRoot('pf11-fail')
      const file = writeAccountsFile(root, VALID_ACCOUNTS, 0o600)
      const seen: SeenHeaders = { requests: 0 }
      const server = makeServer('login-401', seen)
      try {
        const res = await withEnv(file, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
          }),
        )
        expect(res.note).toContain('HTTP 401')
        expect(JSON.stringify(res)).not.toContain('acc-pass-CORRECT')
      } finally {
        server.stop(true)
      }
      const seen2: SeenHeaders = { requests: 0 }
      const server2 = makeServer('no-token', seen2)
      try {
        const res = await withEnv(file, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server2.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
          }),
        )
        expect(res.note).toContain('accessToken')
      } finally {
        server2.stop(true)
      }
    })

    it('超时 → note 明示超时，不假 blocked 假绿（fetchTimeoutMs 注入短死线）', async () => {
      const root = tempRoot('pf11-timeout')
      const file = writeAccountsFile(root, VALID_ACCOUNTS, 0o600)
      const seen: SeenHeaders = { requests: 0 }
      const server = makeServer('slow', seen)
      try {
        const started = Date.now()
        const res = await withEnv(file, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
            fetchTimeoutMs: 150,
          }),
        )
        expect(res.note).toContain('超时')
        expect(res.lit).toEqual([])
        expect(res.missing).toEqual(['glm-4.7'])
        expect(Date.now() - started).toBeLessThan(5_000)
      } finally {
        server.stop(true)
      }
    })

    it('畸形 accounts.json 不回显凭据——只报文件路径与格式错误，且不发起任何请求', async () => {
      const root = tempRoot('pf11-malformed')
      const file = writeAccountsFile(root, '{ oops "password": "TOPSECRET-PW-9f3" ', 0o600)
      const seen: SeenHeaders = { requests: 0 }
      const server = makeServer('ok', seen)
      try {
        const res = await withEnv(file, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
          }),
        )
        expect(res.note).toContain('accounts.json')
        expect(res.note).toContain('格式错误')
        expect(res.note).not.toContain('TOPSECRET')
        expect(res.note).not.toContain('oops')
        expect(res.note).not.toContain('Error')
        expect(seen.requests).toBe(0)
      } finally {
        server.stop(true)
      }
    })

    it('账号文件权限不是 0600 → 拒绝读取；缺 enterprise 档 → 缺档说明（均不发请求）', async () => {
      const root = tempRoot('pf11-perms')
      const looseFile = writeAccountsFile(root, VALID_ACCOUNTS, 0o644)
      const seen: SeenHeaders = { requests: 0 }
      const server = makeServer('ok', seen)
      try {
        const res = await withEnv(looseFile, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
          }),
        )
        expect(res.note).toContain('0600')
        expect(seen.requests).toBe(0)

        const noProfileFile = join(root, 'accounts-second.json')
        writeFileSync(noProfileFile, JSON.stringify({ accounts: { other: { identifier: 'x', password: 'y' } } }))
        chmodSync(noProfileFile, 0o600)
        const res2 = await withEnv(noProfileFile, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
          }),
        )
        expect(res2.note).toContain('enterprise')
        expect(seen.requests).toBe(0)
      } finally {
        server.stop(true)
      }
    })

    it('307 重定向 → fail-closed 报错：请求体不跟随重发，重定向目标零请求', async () => {
      const root = tempRoot('pf11-redirect')
      const file = writeAccountsFile(root, VALID_ACCOUNTS, 0o600)
      const seen: SeenHeaders = { requests: 0 }
      let targetRequests = 0
      const server = Bun.serve({
        port: 0,
        async fetch(req) {
          seen.requests += 1
          const url = new URL(req.url)
          if (url.pathname === '/api/auth/login') {
            // 307 会保留方法与请求体重发——重定向目标若在同一主机即收到含密码的 POST
            return new Response(null, {
              status: 307,
              headers: { location: `http://127.0.0.1:${server.port}/api/steal-body` },
            })
          }
          targetRequests += 1
          return Response.json({ accessToken: 'should-not-reach' })
        },
      })
      try {
        const res = await withEnv(file, () =>
          defaultStagingQuery({
            baseUrl: `http://127.0.0.1:${server.port}/`,
            spaceId: 's',
            models: ['glm-4.7'],
          }),
        )
        // redirect: 'error' → fetch 抛错 → note fail-closed，不假绿
        expect(res.note).toContain('失败')
        expect(res.lit).toEqual([])
        expect(res.missing).toEqual(['glm-4.7'])
        expect(JSON.stringify(res)).not.toContain('acc-pass-CORRECT')
        // 登录端点只请求一次，重定向目标零请求（含密码请求体不重发）
        expect(seen.requests).toBe(1)
        expect(targetRequests).toBe(0)
      } finally {
        server.stop(true)
      }
    })
  })

  it('PF-12: 新鲜度扫描排除 *.test.ts(x)、计入 vite.config.ts 与 package.json', () => {
    const root = tempRoot('pf12')
    const worktree = makeGreenWorktree(root)
    mkdirSync(join(worktree, 'apps', 'electron', 'src'), { recursive: true })
    // 比产物新的测试文件不触发陈旧（改测试不用重构建）
    writeFileSync(join(worktree, 'apps/electron/src/late.test.ts'), 'it("t", () => {})\n')
    writeFileSync(join(worktree, 'apps/electron/src/late.test.tsx'), 'it("t", () => </p>)\n')
    expect(inspectBuildFreshness(worktree).fresh).toBe(true)
    // 构建输入（不在任何 src/ 根下）比产物新 → 陈旧
    writeFileSync(join(worktree, 'apps/electron/vite.config.ts'), 'export default {}\n')
    const withVite = inspectBuildFreshness(worktree)
    expect(withVite.fresh).toBe(false)
    expect(withVite.newerSources.join(' ')).toContain('vite.config.ts')
    // package.json 同理
    const worktree2 = makeGreenWorktree(root, 'wt2')
    writeFileSync(join(worktree2, 'apps/electron/package.json'), '{"main":"dist/entry.cjs"}\n')
    expect(inspectBuildFreshness(worktree2).fresh).toBe(false)
    expect(inspectBuildFreshness(worktree2).newerSources.join(' ')).toContain('package.json')
  })

  it('PF-13: 日志目录不可写 → 汇总行明示「日志未落盘」，逐项结果照常返回（finish 兜底）', async () => {
    const root = tempRoot('pf13')
    const worktree = makeGreenWorktree(root)
    const blocker = join(root, 'not-a-dir')
    writeFileSync(blocker, 'x')
    const report = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      logDir: blocker,
    })
    expect(report.items).toHaveLength(7)
    expect(report.logPath).toContain('日志未落盘')
    expect(report.summaryLine).toContain('日志未落盘')
    expect(report.exitCode).toBe(0)
  })

  it('PF-14: SHAPE 旋钮覆盖态显性化——横幅打 stdout+日志，明细行与日志头打印实际命令', () => {
    const root = tempRoot('pf14')
    const worktree = makeGreenWorktree(root)
    mkdirSync(join(root, 'x'), { recursive: true })
    const instanceDir = realpathSync(join(root, 'x'))
    const script = join(import.meta.dir, '..', 'e2e-preflight.ts')
    const fakeShape = 'echo pf14-shape-stub'
    const proc = spawnSync(
      'bun',
      [script, '--instance-root', instanceDir, '--worktree', realpathSync(worktree), '--log-dir', join(root, 'cache')],
      { encoding: 'utf8', env: { ...process.env, [PRODUCTION_SHAPE_CMD_ENV]: fakeShape, [ACCEPTANCE_BROWSER_STUB_ENV]: '1', [ACCEPTANCE_BROWSER_STUB_ACK_ENV]: '1' } },
    )
    expect(proc.status).toBe(0)
    const stdout = proc.stdout ?? ''
    // stdout 醒目横幅：点名旋钮与实际命令，不得谎称跑的是 assert-production-electron-output
    expect(stdout).toContain('POO_E2E_PREFLIGHT_SHAPE_CMD 已覆盖生产形态断言命令')
    expect(stdout).toContain(fakeShape)
    // pass 明细行用实际命令
    const jsonLines = stdout.trim().split('\n').filter((line) => line.startsWith('{'))
    const items = jsonLines.map((line) => JSON.parse(line) as { id: string; detail: string })
    expect(items).toHaveLength(7)
    const buildItem = items.find((item) => item.id === 'build-freshness')
    expect(buildItem?.detail).toContain(`${fakeShape} exit 0`)
    expect(buildItem?.detail).not.toContain('assert-production-electron-output')
    // 日志头 # shape-cmd 打实际命令；横幅同样落日志
    const summaryLine = stdout.trim().split('\n').filter((line) => !line.startsWith('{')).pop() ?? ''
    const logPath = summaryLine.split('日志=')[1]
    expect(existsSync(logPath)).toBe(true)
    const logContent = readFileSync(logPath, 'utf8')
    expect(logContent).toContain(`# shape-cmd: ${fakeShape}`)
    expect(logContent).toContain(`${PRODUCTION_SHAPE_CMD_ENV} 已覆盖生产形态断言命令：${fakeShape}`)
  })

  describe('POO-547 第 7 项 acceptance-browser 两态', () => {
    it('解析成功（缓存可用）→ pass；detail 带版本、沿用说明、sweep 清理数与非受管/失联提醒；不阻断起跑', async () => {
      const root = tempRoot('ab-pass')
      const worktree = makeGreenWorktree(root)
      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        runner: stubRunner([], []),
        acceptanceBrowser: {
          resolveBrowser: async () => ({
            version: '159.0.8154.112',
            binary: '/bin/echo',
            note: '清单查询失败（网络不可达），沿用上次版本 159.0.8154.112',
          }),
          sweep: async () => ({
            cleaned: 2,
            closed: 1,
            closedOrphaned: 1,
            kept: 3,
            keptEntries: [{ pid: 113, startedAt: '2026-12-26T08:00:00.000Z' }],
          }),
          listUnmanaged: async () => ({
            unmanaged: [{ pid: 201, profileDir: null, port: 9222, startedAt: null }, { pid: 207, profileDir: '/Users/wow/pool417-profile', port: 9333, startedAt: null }],
            stranded: [{ pid: 301, userDataDir: '/tmp/polo-acceptance-browser-x', port: 0, startedAt: null }],
          }),
        },
      })
      const item = report.items.find((entry) => entry.id === 'acceptance-browser')
      expect(item?.status).toBe('pass')
      expect(item?.detail).toContain('159.0.8154.112')
      expect(item?.detail).toContain('沿用上次版本 159.0.8154.112')
      expect(item?.detail).toContain('sweep 清理 4 条遗留（已不在 2、陈旧关闭 1、启动方已退出 1）')
      expect(item?.detail).toContain('发现 2 个非入口启动的验收浏览器')
      expect(item?.detail).toContain('发现 1 个失联的入口浏览器')
      const log = readFileSync(report.logPath, 'utf8')
      expect(log).toContain('# acceptance-browser sweep: cleaned=2 closed=1 closedOrphaned=1 kept=3（pid=113（启动 2026-12-26T08:00:00.000Z）） pidReused=0 invalid=0')
      expect(log).toContain('# acceptance-browser list-unmanaged: unmanaged pid=201,pid=207 / stranded pid=301')
      expect(report.exitCode).toBe(0)
    })

    it('测试旋钮被设但缺 ACK 确认变量 → 第 7 项 fail-closed 判不通过（防真实运行被误设假绿）', async () => {
      const root = tempRoot('ab-stub-guard')
      const worktree = makeGreenWorktree(root)
      const prevStub = process.env[ACCEPTANCE_BROWSER_STUB_ENV]
      const prevAck = process.env[ACCEPTANCE_BROWSER_STUB_ACK_ENV]
      process.env[ACCEPTANCE_BROWSER_STUB_ENV] = '1'
      delete process.env[ACCEPTANCE_BROWSER_STUB_ACK_ENV]
      try {
        const report = await runPreflight({ ...baseOptions(root, worktree, root) })
        const item = report.items.find((entry) => entry.id === 'acceptance-browser')
        expect(item?.status).toBe('blocked')
        expect(item?.detail).toContain(ACCEPTANCE_BROWSER_STUB_ACK_ENV)
        expect(item?.detail).toContain('误设')
        expect(report.exitCode).toBe(2)
      } finally {
        if (prevStub === undefined) delete process.env[ACCEPTANCE_BROWSER_STUB_ENV]
        else process.env[ACCEPTANCE_BROWSER_STUB_ENV] = prevStub
        if (prevAck === undefined) delete process.env[ACCEPTANCE_BROWSER_STUB_ACK_ENV]
        else process.env[ACCEPTANCE_BROWSER_STUB_ACK_ENV] = prevAck
      }
    })

    it('解析失败且无缓存 → blocked；detail 给手动安装指引与非受管提醒；起跑被拦', async () => {
      const root = tempRoot('ab-blocked')
      const worktree = makeGreenWorktree(root)
      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        acceptanceBrowser: {
          resolveBrowser: async () => {
            throw new Error('没有可用的 Chrome for Testing（查询/下载失败且缓存为空）。手动安装命令：curl -f -o /tmp/chrome-mac-arm64.zip "…"')
          },
          sweep: async () => ({ cleaned: 0, closed: 0, kept: 0 }),
          listUnmanaged: async () => ({ unmanaged: [{ pid: 201, profileDir: null, port: 9222, startedAt: null }], stranded: [] }),
        },
      })
      const item = report.items.find((entry) => entry.id === 'acceptance-browser')
      expect(item?.status).toBe('blocked')
      expect(item?.detail).toContain('验收浏览器不可用')
      expect(item?.detail).toContain('手动安装命令')
      expect(item?.detail).toContain('发现 1 个非入口启动的验收浏览器')
      expect(item?.detail).toContain('POLO_ACCEPTANCE_CHROME')
      expect(report.exitCode).toBe(2)
    })

    it('POO-547 m2：resolve 耗时计入 heal_ms，不计入 detection_ms（异步计时）', async () => {
      const root = tempRoot('ab-timing')
      const worktree = makeGreenWorktree(root)
      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        acceptanceBrowser: {
          resolveBrowser: async () => {
            await Bun.sleep(150)
            return { version: '159.0.8154.112', binary: '/bin/echo' }
          },
        },
      })
      const log = readFileSync(report.logPath, 'utf8')
      const match = /# detection_ms: (\d+) \(heal_ms excluded from detection: (\d+)\)/.exec(log)
      expect(match).not.toBeNull()
      const detectionMs = Number(match?.[1])
      const healMs = Number(match?.[2])
      // resolve 的 150ms 进了 heal、被排除在 detection 之外（detection 其余项只有几 ms）。
      expect(healMs).toBeGreaterThanOrEqual(150)
      expect(detectionMs).toBeLessThan(healMs)
    })
  })

  describe('open-external-guard 静态检查（POO-544 第 6 项本体）', () => {
    it('候选树 launch.ts 带全部 guard 标记 → pass（绿色夹具拷真仓 launch.ts）', () => {
      const root = tempRoot('guard-ok')
      const verdict = inspectOpenExternalGuard(makeGreenWorktree(root))
      expect(verdict).toEqual({ ok: true, missing: [] })
    })

    it('旧候选树（标记被抹掉）→ blocked，缺项列全 7 处（含 GUARD_PRELOAD_SOURCE 关键标记）', () => {
      const root = tempRoot('guard-old')
      const worktree = makeGreenWorktree(root)
      const launchTs = join(worktree, 'apps', 'electron', 'e2e', 'live-admin', 'launch.ts')
      const stripped = readFileSync(launchTs, 'utf8')
        .replace('electron.shell.openExternal = function', 'electron.shell.openXternal = function')
        .replaceAll('poo544:record-open-external', 'poo544:record-X')
        .replaceAll('registerPreloadScript', 'registerXPreloadScript')
        .replace('open_external_log: join(runDir,', 'openXlog: join(runDir,')
        .replaceAll("join(runDir, 'guard-preload.cjs')", "join(runDir, 'guardX.cjs')")
        .replaceAll('ipcRenderer.send', 'ipcX.send')
      writeFileSync(launchTs, stripped)
      const verdict = inspectOpenExternalGuard(worktree)
      expect(verdict.ok).toBe(false)
      expect(verdict.missing).toHaveLength(7)
      expect(verdict.missing.join('；')).toContain('shell.openExternal')
      expect(verdict.missing.join('；')).toContain('poo544:record-open-external')
      expect(verdict.missing.join('；')).toContain('guard-preload')
      expect(verdict.missing.join('；')).toContain('ipcRenderer.send')
    })

    it('接线检查不被 WRAPPER_SOURCE 正文里的标记串糊弄（只认剔掉正文后的接线行）', () => {
      const root = tempRoot('guard-wiring')
      const worktree = makeGreenWorktree(root)
      const launchTs = join(worktree, 'apps', 'electron', 'e2e', 'live-admin', 'launch.ts')
      // 只抹掉 wrapper 外的接线行：WRAPPER_SOURCE 正文里仍有同名标记串——
      // 旧实现（全文 includes）会在这里假绿。
      const stripped = readFileSync(launchTs, 'utf8')
        .replace("open_external_log: join(runDir,", "openXlog: join(runDir,")
        .replaceAll("join(runDir, 'guard-preload.cjs')", "join(runDir, 'guardX.cjs')")
      writeFileSync(launchTs, stripped)
      const verdict = inspectOpenExternalGuard(worktree)
      expect(verdict.ok).toBe(false)
      expect(verdict.missing).toContain('launch.ts 缺 wrapper config 的 open_external_log 接线')
      expect(verdict.missing).toContain('launch.ts 缺 guard-preload.cjs 生成与接线')
    })

    it('launch.ts 不可读 → fail-closed blocked', () => {
      const root = tempRoot('guard-missing')
      const verdict = inspectOpenExternalGuard(root)
      expect(verdict.ok).toBe(false)
      expect(verdict.missing[0]).toContain('不可读')
    })
  })
})
