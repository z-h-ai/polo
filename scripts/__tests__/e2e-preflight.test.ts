import { afterEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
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
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ACCEPTANCE_BROWSER_STUB_ACK_ENV,
  ACCEPTANCE_BROWSER_STUB_ENV,
  CONNECTOR_IDENTITIES_DIR_ENV,
  defaultCliRunner,
  defaultRunner,
  inspectBuildFreshness,
  evaluateFeishuFullchainGates,
  inspectConnectorIdentity,
  inspectOpenExternalGuard,
  inspectWorkerLink,
  isWow2Self,
  probeWow2Host,
  PRODUCTION_SHAPE_CMD_ENV,
  resolveConnectorIdentitiesDir,
  runPreflight,
  validateStagingBaseUrl,
  defaultStagingQuery,
  describeLoginStatus,
  WOW2_STUB_ACK_ENV,
  WOW2_STUB_ENV,
  WOW2_FORCE_HOST_ENV,
  WOW2_MAX_LOAD_ENV,
  WOW2_MAX_CONCURRENT_ENV,
  type AcceptanceBrowserProbe,
  type CliRunner,
  type SyncRunner,
  type Wow2HostVerdict,
  type Wow2ProbeRun,
  type Wow2SshRunner,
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

/** 第 8 项（POO-547）的良性 stub：多数用例不关心这项，给固定绿、不真解析/不真 sweep。 */
const benignBrowserProbe: AcceptanceBrowserProbe = {
  resolveBrowser: async () => ({ version: '159.0.8154.112', binary: '/bin/echo' }),
  sweep: async () => ({ cleaned: 0, closed: 0, kept: 0 }),
  listUnmanaged: async () => ({ unmanaged: [], stranded: [] }),
}

/**
 * 首项（POO-680 U1）wow2-host 的良性 stub：多数用例不关心执行位，给固定绿、
 * 不 ssh、不碰网——单测一律不探测真 wow2。
 */
const benignWow2Host = async (): Promise<Wow2HostVerdict> => ({
  host: 'local',
  detail: 'host=local fallback=单测良性 stub（不 ssh）',
})

const baseOptions = (root: string, worktree: string, instanceRoot: string) => ({
  instanceRoot,
  worktree,
  requireModels: [] as string[],
  ports: [] as number[],
  logDir: join(root, 'cache'),
  queryStaging: async () => ({ lit: [], missing: [] }),
  // 第 7 项（POO-546）注入不存在的夹具根：既有用例保持密闭，不读也不保活真机夹具。
  connectorIdentitiesDir: join(root, 'no-such-connector-identities'),
  acceptanceBrowser: benignBrowserProbe,
  wow2Host: benignWow2Host,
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

  it('PF-05b: 验收账号探针恒跑——不传 --require-model 也查账号；登不上 → blocked 带档案名与归因；--fake-admin 才跳过', async () => {
    const root = tempRoot('pf05b')
    const worktree = makeGreenWorktree(root)

    // 两档都能登录 → pass，明细点名档案（旧 stub 不带 accounts 字段时按「未回报」放行，见 baseOptions）。
    const okReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: [],
      queryStaging: async () => ({ lit: [], missing: [], accounts: { ok: true, checked: ['enterprise', 'personal'] } }),
    })
    const okItem = okReport.items.find((entry) => entry.id === 'staging-config')
    expect(okItem?.status).toBe('pass')
    expect(okItem?.detail).toContain('验收账号可登录（enterprise、personal）')
    expect(okReport.exitCode).toBe(0)

    // personal 登不上 → blocked，明细指名档案与状态码；模型点亮结果不翻案。
    const badReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: ['glm-4.7'],
      queryStaging: async () => ({
        lit: ['glm-4.7'],
        missing: [],
        accounts: { ok: false, checked: ['enterprise'] },
        note: '验收账号 personal 登录失败：HTTP 401（账号、密码或账号状态不对（被停用 / 未开通））',
      }),
    })
    const badItem = badReport.items.find((entry) => entry.id === 'staging-config')
    expect(badItem?.status).toBe('blocked')
    expect(badItem?.detail).toContain('验收账号登不上')
    expect(badItem?.detail).toContain('personal')
    expect(badItem?.detail).toContain('401')
    expect(badItem?.detail).toContain('不要改用手填网页表单或另建账号绕过')
    expect(badReport.exitCode).toBe(2)

    // 缺账号档案文件同样在起跑前红（过去不传 --require-model 时整项空过）。
    const missingReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: [],
      queryStaging: async () => ({
        lit: [],
        missing: [],
        accounts: { ok: false, checked: [] },
        note: '缺存档账号档案：/nope/accounts.json（SKILL.md §3）',
      }),
    })
    const missingItem = missingReport.items.find((entry) => entry.id === 'staging-config')
    expect(missingItem?.status).toBe('blocked')
    expect(missingItem?.detail).toContain('缺存档账号档案')
    expect(missingReport.exitCode).toBe(2)

    // 假服务验收：不连 staging、不读账号档案。
    let queries = 0
    const fakeReport = await runPreflight({
      ...baseOptions(root, worktree, root),
      runner: stubRunner([], []),
      requireModels: [],
      fakeAdmin: true,
      queryStaging: async () => {
        queries += 1
        return { lit: [], missing: [], accounts: { ok: false, checked: [] }, note: '不该被调用' }
      },
    })
    const fakeItem = fakeReport.items.find((entry) => entry.id === 'staging-config')
    expect(fakeItem?.status).toBe('pass')
    expect(fakeItem?.detail).toContain('假服务验收')
    expect(queries).toBe(0)
    expect(fakeReport.exitCode).toBe(0)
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
    // 合成树没有真实生产产物；shape 断言用测试假命令放行（同 POO_LANE_TEST_BIN 惯例）。
    // --fake-admin 让第 4 项跳过：账号探针恒跑后会真连 staging 并读真机账号档案，单测必须密闭。
    const proc = spawnSync(
      'bun',
      [script, '--instance-root', instanceDir, '--worktree', realpathSync(worktree), '--log-dir', join(root, 'cache'), '--fake-admin'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          [PRODUCTION_SHAPE_CMD_ENV]: 'exit 0',
          // 第 7 项密闭：指向不存在的夹具根，子进程不读/不保活真机夹具（POO-546）。
          [CONNECTOR_IDENTITIES_DIR_ENV]: join(root, 'no-such-connector-identities'),
          [ACCEPTANCE_BROWSER_STUB_ENV]: '1',
          [ACCEPTANCE_BROWSER_STUB_ACK_ENV]: '1',
          // 第 1 项密闭（POO-680）：wow2-host 旋钮生效，子进程不 ssh 探测真 wow2。
          [WOW2_STUB_ENV]: '1',
          [WOW2_STUB_ACK_ENV]: '1',
        },
      },
    )
    expect(proc.status).toBe(0)
    const stdoutRaw = proc.stdout ?? ''
    // y4：stub 生效必须显性化且措辞如实——横幅写明只有第 8 项是假的；汇总行 [STUB:第8项]。
    expect(stdoutRaw).toContain('[STUB]')
    expect(stdoutRaw).toContain('仅第 8 项（acceptance-browser）的结果来自内置假探测')
    // POO-680：首项旋钮同样显性化——横幅点名 wow2-host，汇总行带对应标记段。
    expect(stdoutRaw).toContain('已覆盖首项（wow2-host）探测')
    expect(stdoutRaw).toContain('仅首项的结果来自内置假探测')
    const lines = stdoutRaw.trim().split('\n')
    const summaryLine = lines[lines.length - 1]
    expect(summaryLine).toMatch(/^\[STUB:首项wow2-host\] \[STUB:第8项\] 总结论=green \| 检查=9\/9 通过 \| blocked=无 \| 日志=/)
    // SHAPE 旋钮覆盖（本用例设置了 env）会先打醒目横幅：逐项 JSON 按行首过滤
    const items = lines
      .slice(0, -1)
      .filter((line) => line.startsWith('{'))
      .map((line) => JSON.parse(line) as { id: string; detail: string; status: string })
    expect(items).toHaveLength(9)
    expect(items.find((item) => item.id === 'acceptance-browser')?.status).toBe('pass')
    expect(items.find((item) => item.id === 'wow2-host')?.status).toBe('pass')
    // 只有第 1 项（wow2-host，旋钮生效）与第 8 项带 [STUB] 前缀，其余 7 项是真实检测、不带。
    for (const item of items) {
      if (item.id === 'acceptance-browser' || item.id === 'wow2-host') {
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
      /** /api/auth/login 被调用的次数（账号探针一档一次）。 */
      logins?: number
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
    const TWO_PROFILE_ACCOUNTS = JSON.stringify({
      accounts: {
        enterprise: { identifier: 'acc-ent', password: 'acc-pass-ENT' },
        personal: { identifier: 'acc-personal', password: 'acc-pass-PERSONAL' },
        // 运营超管档：探针不为它登录。
        operations: { identifier: 'ops-user', password: 'acc-pass-OPS' },
      },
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
            seen.logins = (seen.logins ?? 0) + 1
            // 第二档（personal）登录被拒：企业档照常成功。
            if (mode === 'login-401') return new Response('no', { status: 401 })
            if (mode === 'second-401' && seen.logins >= 2) return new Response('no', { status: 401 })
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

    it('账号探针（不传模型也跑）：enterprise、personal 各登录一次、运营档不登录；personal 被拒 → 指名档案与归因，到第一个失败即停', async () => {
      const root = tempRoot('pf11-probe')
      const file = writeAccountsFile(root, TWO_PROFILE_ACCOUNTS, 0o600)
      const seen: SeenHeaders = { requests: 0 }
      const server = makeServer('ok', seen)
      try {
        const res = await withEnv(file, () =>
          defaultStagingQuery({ baseUrl: `http://127.0.0.1:${server.port}/`, models: [] }),
        )
        expect(res.note).toBeUndefined()
        expect(res.accounts).toEqual({ ok: true, checked: ['enterprise', 'personal'] })
        expect(res.lit).toEqual([])
        expect(res.missing).toEqual([])
        expect(seen.logins).toBe(2)
        expect(seen.requests).toBe(2)
      } finally {
        server.stop(true)
      }

      const seen2: SeenHeaders = { requests: 0 }
      const server2 = makeServer('second-401', seen2)
      try {
        const res2 = await withEnv(file, () =>
          defaultStagingQuery({ baseUrl: `http://127.0.0.1:${server2.port}/`, spaceId: 's', models: ['glm-4.7'] }),
        )
        expect(res2.accounts).toEqual({ ok: false, checked: ['enterprise'] })
        expect(res2.note).toContain('验收账号 personal 登录失败：HTTP 401')
        expect(res2.missing).toEqual(['glm-4.7'])
        expect(JSON.stringify(res2)).not.toContain('acc-pass')
        // 企业档成功、个人档被拒即停：没有第三个请求（也没有模型查询）。
        expect(seen2.requests).toBe(2)
      } finally {
        server2.stop(true)
      }
    })

    it('describeLoginStatus：401/403 归凭据与账号状态、429 归限流、5xx 归服务端', () => {
      expect(describeLoginStatus(401)).toContain('账号')
      expect(describeLoginStatus(403)).toContain('账号')
      expect(describeLoginStatus(429)).toContain('限流')
      expect(describeLoginStatus(502)).toContain('staging 服务端')
      expect(describeLoginStatus(418)).toBe('非预期状态')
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
    // 产物 mtime 显式拨到过去（评审归因：CNB runner 容器 FS 的 mtime 粒度会让
    // 「同秒先后写」的源文件与产物 mtime 相等，`> artifactMs` 判不出陈旧——
    // 用显式回拨表达「产物先于源」的语义，不再依赖 FS 时间粒度；CNB run cnb-2bo-1kb41jlt4）。
    const backdate = new Date(Date.now() - 60_000)
    utimesSync(join(worktree, 'apps/electron/dist/main.cjs'), backdate, backdate)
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
    utimesSync(join(worktree2, 'apps/electron/dist/main.cjs'), backdate, backdate)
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
    expect(report.items).toHaveLength(9)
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
    // --fake-admin 让第 4 项跳过：账号探针恒跑后会真连 staging 并读真机账号档案，单测必须密闭。
    const proc = spawnSync(
      'bun',
      [script, '--instance-root', instanceDir, '--worktree', realpathSync(worktree), '--log-dir', join(root, 'cache'), '--fake-admin'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          [PRODUCTION_SHAPE_CMD_ENV]: fakeShape,
          // 第 7 项密闭（POO-546）：不读/不保活真机夹具。
          [CONNECTOR_IDENTITIES_DIR_ENV]: join(root, 'no-such-connector-identities'),
          [ACCEPTANCE_BROWSER_STUB_ENV]: '1',
          [ACCEPTANCE_BROWSER_STUB_ACK_ENV]: '1',
          // 第 1 项密闭（POO-680）：wow2-host 旋钮生效，子进程不 ssh 探测真 wow2。
          [WOW2_STUB_ENV]: '1',
          [WOW2_STUB_ACK_ENV]: '1',
        },
      },
    )
    expect(proc.status).toBe(0)
    const stdout = proc.stdout ?? ''
    // stdout 醒目横幅：点名旋钮与实际命令，不得谎称跑的是 assert-production-electron-output
    expect(stdout).toContain('POO_E2E_PREFLIGHT_SHAPE_CMD 已覆盖生产形态断言命令')
    expect(stdout).toContain(fakeShape)
    // pass 明细行用实际命令
    const jsonLines = stdout.trim().split('\n').filter((line) => line.startsWith('{'))
    const items = jsonLines.map((line) => JSON.parse(line) as { id: string; detail: string })
    expect(items).toHaveLength(9)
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

  // ── 首项：wow2-host 验收执行位判定（POO-680 U1；wow2 主力、本机兜底） ──

  describe('POO-680 首项 wow2-host（验收执行位判定）', () => {
    /** 跑一次预检，回首项与整份报告（wow2-host 一律注入，绝不 ssh 真 wow2）。 */
    async function runWithWow2(input: { root: string; verdict?: Wow2HostVerdict | (() => Promise<Wow2HostVerdict>) }) {
      const worktree = makeGreenWorktree(input.root)
      const verdict = input.verdict
      const probe =
        verdict === undefined ? undefined : typeof verdict === 'function' ? verdict : async () => verdict
      const report = await runPreflight({
        ...baseOptions(input.root, worktree, input.root),
        runner: stubRunner([], []),
        ...(probe ? { wow2Host: probe } : {}),
      })
      return { report, item: report.items.find((entry) => entry.id === 'wow2-host') }
    }

    /** 设置一个环境变量并返回还原函数（进程级 env 用完即还原，单测密闭）。 */
    function withEnv(key: string, value: string | undefined): () => void {
      const prev = process.env[key]
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
      return () => {
        if (prev === undefined) delete process.env[key]
        else process.env[key] = prev
      }
    }

    /**
     * 真探针分支钉测（评审 P1-1）的假 ssh 跑器：按远端命令特征分流，缺省四条全过，
     * 用例按段覆写退出码/输出。绝不 ssh 真 wow2。
     */
    function wow2ProbeFakeRunner(
      overrides: Partial<Record<'reachable' | 'uptime' | 'heavy' | 'counter', Partial<Wow2ProbeRun>>> = {},
    ): { run: Wow2SshRunner; calls: Array<{ host: string; remote: string }> } {
      const calls: Array<{ host: string; remote: string }> = []
      const run: Wow2SshRunner = (cmd) => {
        const host = cmd[cmd.length - 2] ?? ''
        const remote = cmd[cmd.length - 1] ?? ''
        calls.push({ host, remote })
        const key: 'reachable' | 'uptime' | 'heavy' | 'counter' =
          remote === 'true'
            ? 'reachable'
            : remote === 'uptime'
              ? 'uptime'
              : remote.includes('grep -E')
                ? 'heavy'
                : 'counter'
        const base: Wow2ProbeRun =
          key === 'reachable'
            ? { exitCode: 0, stdout: '', stderrTail: '' }
            : key === 'uptime'
              ? { exitCode: 0, stdout: ' 14:32:01 up 3 days, 12:44, 2 users, load averages: 0.52 0.48 0.40', stderrTail: '' }
              : key === 'heavy'
                ? { exitCode: 1, stdout: '', stderrTail: '' }
                : { exitCode: 0, stdout: '1\n', stderrTail: '' }
        return { ...base, ...(overrides[key] ?? {}) }
      }
      return { run, calls }
    }

    it('W-01 四条探针全过 → pass，detail 含 host=wow2 load=<load1> instances=<n>，本项排第一', async () => {
      const root = tempRoot('w01')
      const { report, item } = await runWithWow2({
        root,
        verdict: { host: 'wow2', detail: 'host=wow2 load=0.52 instances=1' },
      })
      expect(report.items[0]?.id).toBe('wow2-host')
      expect(item?.status).toBe('pass')
      expect(item?.detail).toContain('host=wow2 load=0.52 instances=1')
      expect(report.exitCode).toBe(0)
      expect(report.summaryLine).toContain('总结论=green')
      expect(report.summaryLine).toContain('检查=9/9 通过')
    })

    it('W-02 探针①不可达（假 runner exit 255）→ fallback=wow2 不可达，首个不过即停不再发后续探针', async () => {
      const { run, calls } = wow2ProbeFakeRunner({ reachable: { exitCode: 255, stderrTail: 'Connection refused' } })
      const verdict = await probeWow2Host(run)
      expect(verdict.host).toBe('local')
      expect(verdict.detail).toBe('host=local fallback=wow2 不可达（ssh exit 255）')
      expect(verdict.blocked).toBeUndefined()
      expect(calls.map((call) => call.remote)).toEqual(['true'])
    })

    it('W-03 探针②超载（uptime 正常但 load1 超缺省 4.0）→ fallback 原因带负载数值', async () => {
      const { run, calls } = wow2ProbeFakeRunner({ uptime: { stdout: ' 14:32:01 up 3 days, 2 users, load averages: 5.10 4.80 3.90' } })
      const verdict = await probeWow2Host(run)
      expect(verdict.host).toBe('local')
      expect(verdict.detail).toBe('host=local fallback=wow2 负载超上限 load1=5.10 > 4')
      expect(calls.map((call) => call.remote)).toEqual(['true', 'uptime'])
    })

    it('W-04 探针④并发满（计数 3 ≥ 缺省上限 3）→ fallback 原因带当前计数与上限', async () => {
      const { run, calls } = wow2ProbeFakeRunner({ counter: { stdout: '3\n' } })
      const verdict = await probeWow2Host(run)
      expect(verdict.host).toBe('local')
      expect(verdict.detail).toBe('host=local fallback=wow2 并发实例已达上限（当前 3，上限 3）')
      expect(calls).toHaveLength(4)
      expect(calls.every((call) => call.host === 'wow2')).toBe(true)
    })

    it('W-05 探针抛异常 → local 且快速返回不挂死，异常原文不透传', async () => {
      const root = tempRoot('w05')
      const started = Date.now()
      const { report, item } = await runWithWow2({
        root,
        verdict: async () => {
          throw new TypeError('DECOY-WOW2-PROBE-THROW')
        },
      })
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(item?.status).toBe('pass')
      expect(item?.detail).toContain('host=local fallback=探针异常（TypeError）')
      expect(item?.detail).not.toContain('DECOY-WOW2-PROBE-THROW')
      expect(report.exitCode).toBe(0)
    })

    it('W-06 FORCE=local → 恒 pass（host=local fallback=forced by env），注入探针不被调用', async () => {
      const root = tempRoot('w06')
      const restore = withEnv(WOW2_FORCE_HOST_ENV, 'local')
      let probeCalls = 0
      try {
        const { report, item } = await runWithWow2({
          root,
          verdict: async () => {
            probeCalls += 1
            return { host: 'wow2', detail: 'host=wow2 load=0.10 instances=0' }
          },
        })
        expect(item?.status).toBe('pass')
        expect(item?.detail).toBe('host=local fallback=forced by env')
        expect(probeCalls).toBe(0)
        expect(report.exitCode).toBe(0)
      } finally {
        restore()
      }
    })

    it('W-07 FORCE=wow2 + 探测落到本机 → blocked（人点名的强需求不静默降级）', async () => {
      const root = tempRoot('w07')
      const restore = withEnv(WOW2_FORCE_HOST_ENV, 'wow2')
      try {
        const { report, item } = await runWithWow2({
          root,
          verdict: { host: 'local', detail: 'host=local fallback=wow2 不可达（ssh exit 255）' },
        })
        expect(item?.status).toBe('blocked')
        expect(item?.detail).toContain(`${WOW2_FORCE_HOST_ENV}=wow2 但 wow2 不可达`)
        expect(item?.detail).toContain('人点名的强需求不静默降级')
        expect(report.exitCode).toBe(2)
        expect(report.summaryLine).toContain('blocked=wow2-host')
      } finally {
        restore()
      }
    })

    it('W-08 FORCE=wow2 + wow2 可用 → detail 追加 forced，仍 pass', async () => {
      const root = tempRoot('w08')
      const restore = withEnv(WOW2_FORCE_HOST_ENV, 'wow2')
      try {
        const { report, item } = await runWithWow2({
          root,
          verdict: { host: 'wow2', detail: 'host=wow2 load=0.30 instances=0' },
        })
        expect(item?.status).toBe('pass')
        expect(item?.detail).toBe('host=wow2 load=0.30 instances=0 forced')
        expect(report.exitCode).toBe(0)
      } finally {
        restore()
      }
    })

    it('W-09 FORCE 非法值 → blocked（拒绝不静默），注入探针不被调用', async () => {
      const root = tempRoot('w09')
      const restore = withEnv(WOW2_FORCE_HOST_ENV, 'maybe')
      let probeCalls = 0
      try {
        const { report, item } = await runWithWow2({
          root,
          verdict: async () => {
            probeCalls += 1
            return { host: 'wow2', detail: 'host=wow2 load=0.10 instances=0' }
          },
        })
        expect(item?.status).toBe('blocked')
        expect(item?.detail).toContain(`${WOW2_FORCE_HOST_ENV} 非法值「maybe」`)
        expect(probeCalls).toBe(0)
        expect(report.exitCode).toBe(2)
      } finally {
        restore()
      }
    })

    it('W-10 自识别接线：默认链先判本机（主机名/标记文件）再 ssh，命中即 wow2(self)；ssh 硬超时 12s 钉源', () => {
      // 运行机是否恰好自识别只影响默认链（单测一律注入/env stub，不跑默认链），
      // 这里只钉接线与判定来源，不断言运行机的真假。
      expect(typeof isWow2Self()).toBe('boolean')
      const source = readFileSync(join(import.meta.dir, '..', 'e2e-preflight.ts'), 'utf8')
      expect(source).toContain('hostname() === WOW2_SELF_HOSTNAME')
      expect(source).toContain("join(homedir(), 'polo-acceptance', '.wow2-host-marker')")
      expect(source).toContain('if (isWow2Self()) {')
      expect(source).toContain("return { host: 'wow2', detail: 'host=wow2(self) probe skipped' }")
      // 进程级硬超时：每条 ssh 12s、到点 kill 子进程，且不复用自愈跑器的 600s。
      expect(source).toContain('export const WOW2_SSH_TIMEOUT_MS = 12_000')
      expect(source).toContain('timeout: WOW2_SSH_TIMEOUT_MS')
      expect(source).toContain("killSignal: 'SIGKILL'")
      // ssh 参数加固（评审 P2-3）：RequestTTY=no 显式禁远端 TTY 分配。
      expect(source).toContain("'RequestTTY=no',")
    })

    it('W-11 wow2 旋钮被设但缺 ACK → fail-closed blocked 并提前收口（只剩本项、绝不跑真探针）', async () => {
      const root = tempRoot('w11')
      const worktree = makeGreenWorktree(root)
      const restoreStub = withEnv(WOW2_STUB_ENV, '1')
      const restoreAck = withEnv(WOW2_STUB_ACK_ENV, undefined)
      try {
        const report = await runPreflight({ ...baseOptions(root, worktree, root) })
        expect(report.items).toHaveLength(1)
        expect(report.items[0]?.id).toBe('wow2-host')
        expect(report.items[0]?.status).toBe('blocked')
        expect(report.items[0]?.detail).toContain(WOW2_STUB_ACK_ENV)
        expect(report.items[0]?.detail).toContain('误设')
        expect(report.exitCode).toBe(2)
      } finally {
        restoreStub()
        restoreAck()
      }
    })

    it('W-12 子进程 env stub 路径：旋钮生效 → 首项固定绿，横幅与汇总行显性化 [STUB:首项wow2-host]', () => {
      const root = tempRoot('w12')
      const worktree = makeGreenWorktree(root)
      mkdirSync(join(root, 'x'), { recursive: true })
      const instanceDir = realpathSync(join(root, 'x'))
      const script = join(import.meta.dir, '..', 'e2e-preflight.ts')
      const proc = spawnSync(
        'bun',
        [script, '--instance-root', instanceDir, '--worktree', realpathSync(worktree), '--log-dir', join(root, 'cache'), '--fake-admin'],
        {
          encoding: 'utf8',
          env: {
            ...process.env,
            [PRODUCTION_SHAPE_CMD_ENV]: 'exit 0',
            // 第 7 项密闭（POO-546）：不读/不保活真机夹具；第 8 项旋钮防真解析/真 sweep。
            [CONNECTOR_IDENTITIES_DIR_ENV]: join(root, 'no-such-connector-identities'),
            [ACCEPTANCE_BROWSER_STUB_ENV]: '1',
            [ACCEPTANCE_BROWSER_STUB_ACK_ENV]: '1',
            // 第 1 项密闭（POO-680）：wow2-host 旋钮生效，子进程不 ssh 探测真 wow2。
            [WOW2_STUB_ENV]: '1',
            [WOW2_STUB_ACK_ENV]: '1',
          },
        },
      )
      expect(proc.status).toBe(0)
      const stdout = proc.stdout ?? ''
      expect(stdout).toContain('已覆盖首项（wow2-host）探测')
      const jsonLines = stdout.trim().split('\n').filter((line) => line.startsWith('{'))
      const items = jsonLines.map((line) => JSON.parse(line) as { id: string; detail: string; status: string })
      expect(items).toHaveLength(9)
      const wow2Item = items.find((entry) => entry.id === 'wow2-host')
      expect(wow2Item?.status).toBe('pass')
      expect(wow2Item?.detail.startsWith('[STUB] ')).toBe(true)
      expect(wow2Item?.detail).toContain('host=wow2(stub) probe skipped')
      const summaryLine = stdout.trim().split('\n').filter((line) => !line.startsWith('{')).pop() ?? ''
      // 本用例同时密闭了第 8 项旋钮：汇总行两个 [STUB] 标记段都在。
      expect(summaryLine).toMatch(/^\[STUB:首项wow2-host\] \[STUB:第8项\] 总结论=green \| 检查=9\/9 通过 \| blocked=无 \| 日志=/)
    })

    // ── 真探针分支钉测（评审 P1-1/P1-2/P2-3）：probeWow2Host ＋ 假 runner 逐分支一条
    //    用例，绝不 ssh 真 wow2。W-02/03/04 已改为走真探针；这里补齐其余分支与边界。 ──
    describe('真探针 probeWow2Host 分支钉测（假 runner 注入）', () => {
      it('W-13 四条全过 → host=wow2，detail 含 load 与 instances，四条命令全部发往 wow2', async () => {
        const { run, calls } = wow2ProbeFakeRunner()
        const verdict = await probeWow2Host(run)
        expect(verdict).toEqual({ host: 'wow2', detail: 'host=wow2 load=0.52 instances=1' })
        expect(calls).toHaveLength(4)
        expect(calls.every((call) => call.host === 'wow2')).toBe(true)
        expect(calls[0]?.remote).toBe('true')
        expect(calls[1]?.remote).toBe('uptime')
        expect(calls[2]?.remote).toContain('grep -E')
        expect(calls[3]?.remote).toContain('wc -l')
      })

      it('W-14 探针③重活命中（exit 0 带进程行）→ fallback 原因带进程行（截前 3 行）', async () => {
        const { run } = wow2ProbeFakeRunner({
          heavy: { exitCode: 0, stdout: 'bash /x/release-gate.sh\n  /bin/zsh /y/vite build --mode prod\nnoise\nfourth\n' },
        })
        const verdict = await probeWow2Host(run)
        expect(verdict.host).toBe('local')
        expect(verdict.detail).toBe(
          'host=local fallback=wow2 有重活进程：bash /x/release-gate.sh；/bin/zsh /y/vite build --mode prod；noise',
        )
        expect(verdict.detail).not.toContain('fourth')
      })

      it('W-15 重活探测段单独失败（其余成功）→ 兜底「重活探测失败」，绝不把探不动当无重活放行（评审 P1-2）', async () => {
        // ssh 失败 255：不是 exit 0/1 的管道语义，必须兜底、不许放行。
        const failed = wow2ProbeFakeRunner({
          heavy: { exitCode: 255, stderrTail: 'ssh: connect to host wow2 port 22: Operation timed out' },
        })
        const verdictFailed = await probeWow2Host(failed.run)
        expect(verdictFailed.host).toBe('local')
        expect(verdictFailed.detail).toBe('host=local fallback=重活探测失败（ssh exit 255）')
        // 超时拿不到退出码（null）：同样兜底，stderrTail 带得动错误线索就带上（P2-3）。
        const timedOut = wow2ProbeFakeRunner({ heavy: { exitCode: null, stderrTail: 'ssh 超时（12s，ETIMEDOUT）' } })
        const verdictTimeout = await probeWow2Host(timedOut.run)
        expect(verdictTimeout.detail).toBe('host=local fallback=重活探测失败（ssh exit unknown），ssh 超时（12s，ETIMEDOUT）')
        // 对照：exit 1 且 stdout 为空 = grep 无命中的干净语义 → 照常放行。
        const clean = wow2ProbeFakeRunner()
        expect((await probeWow2Host(clean.run)).host).toBe('wow2')
      })

      it('W-16 探针超时（exitCode=null）→ fallback；stderrTail 有错误线索时附带，没有时保持现样（评审 P2-3）', async () => {
        const withDetail = wow2ProbeFakeRunner({ reachable: { exitCode: null, stderrTail: 'ssh 超时（12s，ETIMEDOUT）' } })
        expect((await probeWow2Host(withDetail.run)).detail).toBe(
          'host=local fallback=wow2 不可达（ssh exit unknown），ssh 超时（12s，ETIMEDOUT）',
        )
        const bare = wow2ProbeFakeRunner({ reachable: { exitCode: null, stderrTail: '' } })
        expect((await probeWow2Host(bare.run)).detail).toBe('host=local fallback=wow2 不可达（ssh exit unknown）')
      })

      it('W-17 uptime 输出读不出 load1（exit 0 但无负载段）→ fallback，后续探针不再发', async () => {
        const { run, calls } = wow2ProbeFakeRunner({ uptime: { stdout: ' 14:32:01 up 3 days, 2 users\n' } })
        const verdict = await probeWow2Host(run)
        expect(verdict.detail).toBe('host=local fallback=uptime 读不出 load1（ssh exit 0）')
        expect(calls.map((call) => call.remote)).toEqual(['true', 'uptime'])
      })

      it('W-18 env 阈值非法 → 回落缺省并照常判定（MAX_LOAD=abc 用缺省 4.0；MAX_CONCURRENT 负数用缺省 3；0 是合法非负值按上限 0 判定）', async () => {
        const restoreLoad = withEnv(WOW2_MAX_LOAD_ENV, 'abc')
        try {
          const over = wow2ProbeFakeRunner({ uptime: { stdout: 'load averages: 4.50 4.20 3.90' } })
          expect((await probeWow2Host(over.run)).detail).toBe('host=local fallback=wow2 负载超上限 load1=4.50 > 4')
          const spare = wow2ProbeFakeRunner({ uptime: { stdout: 'load averages: 3.90 3.80 3.70' } })
          expect((await probeWow2Host(spare.run)).host).toBe('wow2')
        } finally {
          restoreLoad()
        }
        const restoreConc = withEnv(WOW2_MAX_CONCURRENT_ENV, '-2')
        try {
          const full = wow2ProbeFakeRunner({ counter: { stdout: '3\n' } })
          expect((await probeWow2Host(full.run)).detail).toBe('host=local fallback=wow2 并发实例已达上限（当前 3，上限 3）')
          const spare = wow2ProbeFakeRunner({ counter: { stdout: '2\n' } })
          expect((await probeWow2Host(spare.run)).host).toBe('wow2')
        } finally {
          restoreConc()
        }
        // parseWow2Threshold 只对负数/非法回落缺省；0 是合法非负值 → 上限 0＝不允许并发实例（钉语义防漂移）。
        const zero = withEnv(WOW2_MAX_CONCURRENT_ENV, '0')
        try {
          const verdict = await probeWow2Host(wow2ProbeFakeRunner().run)
          expect(verdict.detail).toBe('host=local fallback=wow2 并发实例已达上限（当前 1，上限 0）')
        } finally {
          zero()
        }
      })

      it('W-19 load1 正则双形态兼容：macOS load averages: 与 Linux load average: 都解析', async () => {
        const mac = wow2ProbeFakeRunner({ uptime: { stdout: '14:32 up 3 days, 1 user, load averages: 1.23 2.34 3.45' } })
        expect((await probeWow2Host(mac.run)).detail).toBe('host=wow2 load=1.23 instances=1')
        const linux = wow2ProbeFakeRunner({ uptime: { stdout: ' 14:32:01 up 3 days,  1 user, load average: 0.10, 0.20, 0.30' } })
        expect((await probeWow2Host(linux.run)).detail).toBe('host=wow2 load=0.10 instances=1')
      })
    })
  })

  describe('POO-547 第 8 项 acceptance-browser 两态', () => {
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

    it('测试旋钮被设但缺 ACK 确认变量 → 第 8 项 fail-closed 判不通过（防真实运行被误设假绿）', async () => {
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

    it('POO-547 m2：resolve 耗时计入 heal_ms，不计入 detection_ms（可注入时钟，不依赖真实时间）', async () => {
      const root = tempRoot('ab-timing')
      const worktree = makeGreenWorktree(root)
      let clock = 1_700_000_000_000
      const now = () => clock
      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        now,
        acceptanceBrowser: {
          resolveBrowser: async () => {
            clock += 150
            return { version: '159.0.8154.112', binary: '/bin/echo' }
          },
        },
      })
      const log = readFileSync(report.logPath, 'utf8')
      const match = /# detection_ms: (\d+) \(heal_ms excluded from detection: (\d+)\)/.exec(log)
      expect(match).not.toBeNull()
      const detectionMs = Number(match?.[1])
      const healMs = Number(match?.[2])
      // 假时钟下精确可断言：resolve 的 150ms 全进 heal、detection 为 0（机器负载不再影响结果）。
      expect(healMs).toBe(150)
      expect(detectionMs).toBe(0)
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

  // ── 第 7 项：连接器身份夹具保活（POO-546；本项永远不阻塞） ─────────────

  /** 诱饵串：放进假 CLI 的 stdout/stderr 与状态 JSON 里，证明 detail 不透传原文。 */
  const DECOYS = [
    'DECOY-STATUS-BODY-4c1',
    'DECOY-STATUS-STDERR-8d2',
    'DECOY-KEEPALIVE-STDOUT-9f3',
    'DECOY-KEEPALIVE-STDERR-2b7',
    'DECOY-TOKEN-STATUS-5a',
    'DECOY-REFRESH-ISO-2k',
    'DECOY-EXPIRES-ISO-7m',
    'DECOY-VERSION-X9',
    'DECOY-INTERNAL-3d',
  ]

  const HOUR = 3600_000
  const DAY = 24 * HOUR
  const iso = (offsetMs: number): string => new Date(Date.now() + offsetMs).toISOString()

  /** 真实 `lark-cli auth status --json` 的 stdout 形状（已脱敏），夹带诱饵字段。 */
  function statusJson(
    tokenStatus: 'valid' | 'needs_refresh',
    refreshIso: string,
    expiresIso: string,
    userOverrides: Record<string, unknown> = {},
  ): string {
    return JSON.stringify({
      appId: 'cli_xxx',
      identities: {
        bot: { status: 'ready', available: true },
        user: {
          status: tokenStatus === 'valid' ? 'ready' : 'needs_refresh',
          available: true,
          tokenStatus,
          expiresAt: expiresIso,
          refreshExpiresAt: refreshIso,
          grantedAt: '2026-12-23T09:21:17-08:00',
          ...userOverrides,
        },
      },
      identity: 'user',
      decoyField: 'DECOY-STATUS-BODY-4c1',
    })
  }

  /** 旧版工具读不懂新版凭据时 identities.user 的形状（真机 1.0.98 对 1.0.101 实测，已脱敏）。 */
  function missingStatusJson(): string {
    return JSON.stringify({
      appId: 'cli_xxx',
      identities: {
        user: { status: 'missing', available: false },
      },
      identity: 'user',
      decoyField: 'DECOY-STATUS-BODY-4c1',
    })
  }

  /** 身份目录夹具：<根>/<平台>/config/connectors/<平台>-home/<作用域>/（带 .lark-cli）。 */
  function makeIdentityFixture(root: string, platform = 'feishu'): { identitiesRoot: string; identityDir: string } {
    const identitiesRoot = join(root, 'connector-identities')
    const identityDir = join(
      identitiesRoot,
      platform,
      'config',
      'connectors',
      `${platform}-home`,
      'acct%3A%3Aspace%3A%3Afeishu',
    )
    mkdirSync(join(identityDir, '.lark-cli'), { recursive: true, mode: 0o700 })
    return { identitiesRoot, identityDir }
  }

  /**
   * 假 lark-cli：shell 脚本 + 状态文件。`auth status --json` 读状态文件（<state>.mode
   * 可注入失败模式：exit-nonzero / garbage / empty）；`--version` 回 FAKE_LARK_VERSION；
   * `drive +search` 把 <state>.next 覆盖到 <state>（模拟滚动刷新），stdout/stderr 都带诱饵串，
   * FAKE_LARK_DRIVE_EXIT / FAKE_LARK_KEEPALIVE_STDOUT 可注入保活失败形态。
   */
  const FAKE_LARK_CLI_SOURCE = `#!/bin/sh
STATE="$FAKE_LARK_STATE"
if [ "$1" = "--version" ]; then
  echo "$FAKE_LARK_VERSION"
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo "DECOY-STATUS-STDERR-8d2" >&2
  if [ -f "$STATE.mode" ]; then
    MODE=$(cat "$STATE.mode")
    case "$MODE" in
      exit-nonzero) exit "$FAKE_LARK_STATUS_EXIT" ;;
      garbage) printf 'STATUS-OUTPUT-GARBAGE {{ not-json'; exit 0 ;;
      empty) exit 0 ;;
    esac
  fi
  cat "$STATE"
  exit 0
fi
if [ "$1" = "drive" ]; then
  cp "$STATE.next" "$STATE"
  if [ -n "$FAKE_LARK_DRIVE_EXIT" ]; then exit "$FAKE_LARK_DRIVE_EXIT"; fi
  OUT="$FAKE_LARK_KEEPALIVE_STDOUT"
  if [ -z "$OUT" ]; then
    OUT='{"decoy":"DECOY-KEEPALIVE-STDOUT-9f3","items":[]}'
  fi
  echo "$OUT"
  echo "DECOY-KEEPALIVE-STDERR-2b7" >&2
  exit 0
fi
exit 3
`

  interface CliCall { cmd: string[]; env: Record<string, string>; timeoutMs: number }

  interface FakeCliOptions {
    /** `--version` 的输出（真实工具是 `lark-cli version 1.0.101` 形态；诱饵值用于卫生断言） */
    version?: string
    /** 状态查询模式 exit-nonzero 时的退出码 */
    statusExit?: string
    /** 保活调用（drive …）的退出码 */
    driveExit?: string
    /** 保活调用的 stdout 覆盖（如 {"ok":false} 信封） */
    keepaliveStdout?: string
  }

  /** 真 spawnSync 跑假脚本（脚本从状态文件取状态），调用序列与环境留断言用。 */
  function makeFakeCli(root: string, options: FakeCliOptions = {}): { cliPath: string; stateFile: string; runner: CliRunner; calls: CliCall[] } {
    const cliPath = join(root, 'fake-lark-cli.sh')
    writeFileSync(cliPath, FAKE_LARK_CLI_SOURCE, { mode: 0o755 })
    const stateFile = join(root, 'lark-state.json')
    const calls: CliCall[] = []
    const runner: CliRunner = (cmd, env, timeoutMs) => {
      calls.push({ cmd, env, timeoutMs })
      const res = spawnSync(cmd[0], cmd.slice(1), {
        env: {
          ...env,
          FAKE_LARK_STATE: stateFile,
          // 真实工具的 --version 输出形态（G1）：`lark-cli version 1.0.101`，不是裸版本号。
          FAKE_LARK_VERSION: options.version ?? 'lark-cli version 1.0.101',
          ...(options.statusExit !== undefined ? { FAKE_LARK_STATUS_EXIT: options.statusExit } : {}),
          ...(options.driveExit !== undefined ? { FAKE_LARK_DRIVE_EXIT: options.driveExit } : {}),
          ...(options.keepaliveStdout !== undefined ? { FAKE_LARK_KEEPALIVE_STDOUT: options.keepaliveStdout } : {}),
        },
        encoding: 'utf8',
        timeout: timeoutMs,
      })
      // 与生产 defaultCliRunner 同规：spawnSync 出错（EACCES/超时 kill）时退出码按 null 交付。
      if (res.error) return { exitCode: null, stdout: '', stderrTail: String(res.error) }
      return { exitCode: res.status, stdout: res.stdout ?? '', stderrTail: (res.stderr ?? '').trim() }
    }
    return { cliPath, stateFile, runner, calls }
  }

  describe('connector-identity 保活（POO-546 第 7 项）', () => {
    it('夹具根目录解析：环境变量覆盖优先，缺省家目录路径', () => {
      expect(resolveConnectorIdentitiesDir({ [CONNECTOR_IDENTITIES_DIR_ENV]: '/tmp/ci-identities' })).toBe('/tmp/ci-identities')
      expect(resolveConnectorIdentitiesDir({})).toBe(join(homedir(), '.polo-acceptance', 'connector-identities'))
      expect(resolveConnectorIdentitiesDir({ [CONNECTOR_IDENTITIES_DIR_ENV]: '   ' })).toBe(
        join(homedir(), '.polo-acceptance', 'connector-identities'),
      )
    })

    it('CI-01 令牌有效：只查一次状态不发起保活（随包 lark-cli 按驱动同款规则解析），detail 带有效期限且不透传原文', () => {
      const root = tempRoot('ci01')
      const { identitiesRoot, identityDir } = makeIdentityFixture(root)
      const { stateFile, runner, calls } = makeFakeCli(root)
      // 随包形态：<worktree>/apps/electron/resources/bin/<platform>-<arch>/lark-cli（存在即入选，本测试不真执行产品 CLI）
      const archDir = `${process.platform}-${process.arch}`
      const bundled = join(root, 'apps', 'electron', 'resources', 'bin', archDir, 'lark-cli')
      mkdirSync(join(root, 'apps', 'electron', 'resources', 'bin', archDir), { recursive: true })
      writeFileSync(bundled, FAKE_LARK_CLI_SOURCE, { mode: 0o755 })
      const refreshIso = iso(5 * DAY)
      writeFileSync(stateFile, statusJson('valid', refreshIso, iso(2 * HOUR)))
      // 审查 G6：钉住 POLO_AI_RESOURCES_BASE——环境里设了它，解析会改道资源根，随包路径断言就失真。
      const savedResourcesBase = process.env.POLO_AI_RESOURCES_BASE
      delete process.env.POLO_AI_RESOURCES_BASE
      try {
        const inspection = inspectConnectorIdentity({ identitiesDir: identitiesRoot, worktree: root, cliRunner: runner })

        expect(inspection.status).toBe('pass')
        expect(inspection.detail).toContain('刷新凭据有效至')
        expect(inspection.detail).toContain(refreshIso)
        expect(calls).toHaveLength(1) // 令牌有效不联网、不发起保活
        expect(calls[0]?.cmd[0]).toBe(bundled) // 随包候选路径入选
        expect(calls[0]?.cmd.slice(1)).toEqual(['auth', 'status', '--json'])
        expect(calls[0]?.timeoutMs).toBe(30_000)
        expect(calls[0]?.env.HOME).toBe(identityDir)
        expect(calls[0]?.env.XDG_CONFIG_HOME).toBe(join(identityDir, '.config'))
        for (const decoy of DECOYS) expect(inspection.detail).not.toContain(decoy)
      } finally {
        if (savedResourcesBase === undefined) delete process.env.POLO_AI_RESOURCES_BASE
        else process.env.POLO_AI_RESOURCES_BASE = savedResourcesBase
      }
    })

    it('CI-02 快过期 → 保活调用后复检变 valid：autofixed，调用显式带 --as user（审查 P1-1）', () => {
      const root = tempRoot('ci02')
      const { identitiesRoot, identityDir } = makeIdentityFixture(root)
      const { cliPath, stateFile, runner, calls } = makeFakeCli(root)
      // 访问令牌已过期（needs_refresh）但刷新凭据仍在未来——正是该保活的形态。
      const oldRefresh = iso(1 * DAY)
      const newRefresh = iso(6 * DAY)
      writeFileSync(stateFile, statusJson('needs_refresh', oldRefresh, iso(-HOUR)))
      writeFileSync(`${stateFile}.next`, statusJson('valid', newRefresh, iso(2 * HOUR)))

      const inspection = inspectConnectorIdentity({ identitiesDir: identitiesRoot, cliPath, cliRunner: runner })

      expect(inspection.status).toBe('autofixed')
      expect(inspection.detail).toContain('已自动保活')
      expect(inspection.detail).toContain(newRefresh)
      expect(inspection.detail).not.toContain(oldRefresh)
      // 三次调用：状态（30s 预算）→ 保活（60s 预算）→ 复检状态；环境都指到身份目录。
      expect(calls).toHaveLength(3)
      expect(calls[0]?.cmd.slice(1)).toEqual(['auth', 'status', '--json'])
      const keepaliveArgs = calls[1]?.cmd.slice(1) ?? []
      expect(keepaliveArgs[0]).toBe('drive')
      expect(keepaliveArgs[1]).toBe('+search')
      expect(keepaliveArgs[2]).toBe('--query')
      expect((keepaliveArgs[3] ?? '').length).toBeGreaterThan(0) // 随机无意义词
      // 审查 P1-1：刷新只发生在 user 调用上（产品 feishu-driver.ts 同款），--as user 必须显式带上。
      expect(keepaliveArgs.slice(4)).toEqual(['--as', 'user', '--page-size', '1'])
      expect(calls[1]?.timeoutMs).toBe(60_000)
      expect(calls[2]?.cmd.slice(1)).toEqual(['auth', 'status', '--json'])
      for (const call of calls) expect(call.env.HOME).toBe(identityDir)
      // 随机词与诱饵串都不进 detail
      expect(inspection.detail).not.toContain(String(keepaliveArgs[3]))
      for (const decoy of DECOYS) expect(inspection.detail).not.toContain(decoy)
    })

    it('CI-03 刷新凭据已过期 → pass 不阻塞，detail 开头「⚠️ 身份夹具已失效」带采集处置，不再尝试保活', () => {
      const root = tempRoot('ci03')
      const { identitiesRoot } = makeIdentityFixture(root)
      const { cliPath, stateFile, runner, calls } = makeFakeCli(root)
      writeFileSync(stateFile, statusJson('needs_refresh', iso(-2 * DAY), iso(-HOUR)))

      const inspection = inspectConnectorIdentity({ identitiesDir: identitiesRoot, cliPath, cliRunner: runner })

      expect(inspection.status).toBe('pass')
      expect(inspection.detail.startsWith('⚠️ 身份夹具已失效')).toBe(true)
      expect(inspection.detail).toContain('重新真实授权')
      expect(inspection.detail).toContain('config/connectors/')
      expect(inspection.detail).toContain('feishu-home/<作用域>')
      expect(calls).toHaveLength(1) // 已过期：只查一次状态，保活无意义
      for (const decoy of DECOYS) expect(inspection.detail).not.toContain(decoy)
    })

    it('CI-04 无夹具 / 无可识别身份 → pass 跳过；其他平台点名未支持保活；随包 CLI 未安装 → pass 写明路径并劝阻 PATH', () => {
      const root = tempRoot('ci04')
      const missing = inspectConnectorIdentity({ identitiesDir: join(root, 'no-such') })
      expect(missing.status).toBe('pass')
      expect(missing.detail).toBe('无连接器身份夹具，跳过保活')

      // 存在但无可识别身份目录
      const emptyRoot = join(root, 'empty-identities')
      mkdirSync(join(emptyRoot, 'feishu', 'config', 'connectors'), { recursive: true, mode: 0o700 })
      const empty = inspectConnectorIdentity({ identitiesDir: emptyRoot })
      expect(empty.status).toBe('pass')
      expect(empty.detail).toContain('跳过保活')

      // 只有待支持平台 → detail 点名「未支持保活」，不报错
      const { identitiesRoot: otherRoot } = makeIdentityFixture(root, 'dingtalk')
      const other = inspectConnectorIdentity({ identitiesDir: otherRoot })
      expect(other.status).toBe('pass')
      expect(other.detail).toContain('dingtalk 未支持保活')

      // feishu 身份在但随包 CLI 未安装 → pass，写明候选路径，明确劝阻 PATH 版本（审查 P2-1）
      const { identitiesRoot } = makeIdentityFixture(root)
      const noCli = inspectConnectorIdentity({ identitiesDir: identitiesRoot, cliPath: null })
      expect(noCli.status).toBe('pass')
      expect(noCli.detail).toContain('未安装')
      expect(noCli.detail).toContain('不要改用 PATH')
      expect(noCli.detail).toContain('版本不一致会读不懂夹具')
      expect(noCli.detail).toContain('未保活')
    })

    it('CI-05 runPreflight 集成：夹具 + 假 CLI 走完整预检，第 7 项 autofixed 且全绿退出 0', async () => {
      const root = tempRoot('ci05')
      const worktree = makeGreenWorktree(root)
      const { identitiesRoot } = makeIdentityFixture(root)
      const { cliPath, stateFile, runner } = makeFakeCli(root)
      writeFileSync(stateFile, statusJson('needs_refresh', iso(1 * DAY), iso(-HOUR)))
      writeFileSync(`${stateFile}.next`, statusJson('valid', iso(6 * DAY), iso(2 * HOUR)))

      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        runner: stubRunner([], []),
        connectorIdentitiesDir: identitiesRoot,
        connectorCliPath: cliPath,
        connectorCliRunner: runner,
      })
      const item = report.items.find((entry) => entry.id === 'connector-identity')
      expect(item?.status).toBe('autofixed')
      expect(item?.detail).toContain('已自动保活')
      expect(report.items).toHaveLength(9)
      expect(report.exitCode).toBe(0)
      expect(report.summaryLine).toContain('总结论=green')
    })

    it('CI-06 defaultCliRunner（生产跑器）直测：成功拿到退出码与 stdout，超时命令退出码为 null', () => {
      const root = tempRoot('ci06-default-runner')
      const ok = defaultCliRunner(['/bin/sh', '-c', 'echo runner-ok'], {}, 10_000)
      expect(ok.exitCode).toBe(0)
      expect(ok.stdout.trim()).toBe('runner-ok')
      const slow = join(root, 'slow.sh')
      writeFileSync(slow, '#!/bin/sh\nsleep 5\n', { mode: 0o755 })
      const timedOut = defaultCliRunner([slow], {}, 400)
      expect(timedOut.exitCode).toBeNull()
    })

    it('CI-07 工具缺失时不使用 PATH 上的工具（PATH 前的假 CLI 不被触发），结果 pass 带「未安装」', () => {
      const root = tempRoot('ci07')
      const { identitiesRoot } = makeIdentityFixture(root)
      // PATH 前面放一个会留痕迹的假 lark-cli：若解析回落 PATH，它会 touch FAKE_PATH_MARKER
      // 指向的路径（审查 G6：marker 路径经环境变量传入，断言才不是空的）。
      const pathDir = join(root, 'path-fake')
      mkdirSync(pathDir, { recursive: true, mode: 0o700 })
      const marker = join(root, 'path-fake-invoked.marker')
      writeFileSync(join(pathDir, 'lark-cli'), `#!/bin/sh\ntouch "$FAKE_PATH_MARKER"\n`, { mode: 0o755 })
      const savedPath = process.env.PATH
      const savedResourcesBase = process.env.POLO_AI_RESOURCES_BASE
      const savedPathMarker = process.env.FAKE_PATH_MARKER
      process.env.PATH = `${pathDir}:${savedPath ?? ''}`
      delete process.env.POLO_AI_RESOURCES_BASE
      process.env.FAKE_PATH_MARKER = marker
      try {
        // worktree 里没有随包 CLI：解析应停在候选路径判「未安装」，绝不执行 PATH 上的假工具。
        const inspection = inspectConnectorIdentity({
          identitiesDir: identitiesRoot,
          worktree: join(root, 'wt-without-cli'),
          cliRunner: makeFakeCli(root).runner,
        })
        expect(inspection.status).toBe('pass')
        expect(inspection.detail).toContain('未安装')
        expect(inspection.detail).toContain('不要改用 PATH')
        expect(existsSync(marker)).toBe(false)
        expect(inspection.notes.join('\n')).not.toContain(pathDir + '/lark-cli')
      } finally {
        if (savedPath === undefined) delete process.env.PATH
        else process.env.PATH = savedPath
        if (savedResourcesBase === undefined) delete process.env.POLO_AI_RESOURCES_BASE
        else process.env.POLO_AI_RESOURCES_BASE = savedResourcesBase
        if (savedPathMarker === undefined) delete process.env.FAKE_PATH_MARKER
        else process.env.FAKE_PATH_MARKER = savedPathMarker
      }
    })

    it('CI-08 读不出按原因分流四态（审查 P1-2）：超时/无法执行、退出码非 0、输出无法解析、工具读不出身份——都不误导重新授权', () => {
      // a) 退出码 null（无法执行：cli 文件不带执行位 → spawnSync EACCES）
      const rootA = tempRoot('ci08a')
      const { identitiesRoot: irA } = makeIdentityFixture(rootA)
      const cliA = join(rootA, 'not-executable-lark-cli')
      writeFileSync(cliA, '#!/bin/sh\necho should-not-run\n') // 0644，不可执行
      const a = inspectConnectorIdentity({ identitiesDir: irA, cliPath: cliA, cliRunner: makeFakeCli(rootA).runner })
      expect(a.status).toBe('pass')
      expect(a.detail).toContain('保活检查未完成（工具超时或无法执行）')
      expect(a.detail).not.toContain('重新真实授权')

      // b) 退出码非 0 → 「状态查询退出码 7」
      const rootB = tempRoot('ci08b')
      const { identitiesRoot: irB } = makeIdentityFixture(rootB)
      const fakeB = makeFakeCli(rootB, { statusExit: '7' })
      writeFileSync(`${fakeB.stateFile}.mode`, 'exit-nonzero')
      const b = inspectConnectorIdentity({ identitiesDir: irB, cliPath: fakeB.cliPath, cliRunner: fakeB.runner })
      expect(b.status).toBe('pass')
      expect(b.detail).toContain('状态查询退出码 7')
      expect(b.detail).not.toContain('重新真实授权')

      // c) 输出无法解析（退出 0 但 stdout 不是 JSON）
      const rootC = tempRoot('ci08c')
      const { identitiesRoot: irC } = makeIdentityFixture(rootC)
      const fakeC = makeFakeCli(rootC)
      writeFileSync(`${fakeC.stateFile}.mode`, 'garbage')
      const c = inspectConnectorIdentity({ identitiesDir: irC, cliPath: fakeC.cliPath, cliRunner: fakeC.runner })
      expect(c.status).toBe('pass')
      expect(c.detail).toContain('状态查询输出无法解析')
      expect(c.detail).not.toContain('重新真实授权')

      // d) 工具报 status:missing → 「读不出身份」成因并列三种；锁定版本可读且与当前不同时点名版本不一致
      //    （G1：真实工具 --version 输出是 `lark-cli version 1.0.98`，取首行里的版本片段）
      const rootD = tempRoot('ci08d')
      const { identitiesRoot: irD, identityDir } = makeIdentityFixture(rootD)
      const fakeD = makeFakeCli(rootD, { version: 'lark-cli version 1.0.98' })
      writeFileSync(fakeD.stateFile, missingStatusJson())
      const d = inspectConnectorIdentity({
        identitiesDir: irD,
        cliPath: fakeD.cliPath,
        cliRunner: fakeD.runner,
        lockedLarkCliVersion: '1.0.101',
      })
      expect(d.status).toBe('pass')
      expect(d.detail).toContain('工具读不出这份身份（未完成授权、授权已被撤销，或工具版本与建立夹具时不一致）')
      expect(d.detail).toContain('版本不一致（当前 1.0.98，锁定 1.0.101）')
      expect(d.detail).not.toContain('重新真实授权')
      expect(d.notes.join('\n')).toContain('identity unreadable by cli (version 1.0.98, locked 1.0.101)')
      // 真跑过 --version 探针
      expect(fakeD.calls.some((call) => call.cmd.slice(1)[0] === '--version')).toBe(true)
      expect(existsSync(join(identityDir, '.lark-cli'))).toBe(true)
    })

    it('CI-09 版本串卫生：--version 输出取不到白名单片段时一律不带出（审查 P1-2/P2-2/G1）', () => {
      const root = tempRoot('ci09')
      const { identitiesRoot } = makeIdentityFixture(root)
      const fake = makeFakeCli(root, { version: 'lark-cli version unknown DECOY-VERSION-X9' })
      writeFileSync(fake.stateFile, missingStatusJson())
      const inspection = inspectConnectorIdentity({
        identitiesDir: identitiesRoot,
        cliPath: fake.cliPath,
        cliRunner: fake.runner,
        lockedLarkCliVersion: null,
      })
      expect(inspection.detail).toContain('工具读不出这份身份')
      expect(inspection.detail).not.toContain('版本不一致')
      expect(inspection.detail).not.toContain('DECOY-VERSION-X9')
      expect(inspection.notes.join('\n')).not.toContain('DECOY-VERSION-X9')
    })

    it('CI-15 锁定版本与当前工具相同时不提版本不一致（G2：版本只能证伪不能证实）', () => {
      const root = tempRoot('ci15')
      const { identitiesRoot } = makeIdentityFixture(root)
      const fake = makeFakeCli(root, { version: 'lark-cli version 1.0.101' })
      writeFileSync(fake.stateFile, missingStatusJson())
      const inspection = inspectConnectorIdentity({
        identitiesDir: identitiesRoot,
        cliPath: fake.cliPath,
        cliRunner: fake.runner,
        lockedLarkCliVersion: '1.0.101',
      })
      expect(inspection.status).toBe('pass')
      expect(inspection.detail).toContain('工具读不出这份身份（未完成授权、授权已被撤销，或工具版本与建立夹具时不一致）')
      expect(inspection.detail).not.toContain('版本不一致')
      expect(inspection.detail).not.toContain('重新真实授权')
    })

    it('CI-10 保活之后一律复检（G3）：退出非 0 / ok:false 只在复检仍失败时选原因；搜索被拒但令牌已刷新 → autofixed', () => {
      const stillNeeds = statusJson('needs_refresh', iso(1 * DAY), iso(-HOUR))

      // a) 保活调用退出非 0，复检仍是 needs_refresh → 原因选「保活调用退出码 5」，复检确实发生
      const rootA = tempRoot('ci10a')
      const { identitiesRoot: irA } = makeIdentityFixture(rootA)
      const fakeA = makeFakeCli(rootA, { driveExit: '5' })
      writeFileSync(fakeA.stateFile, stillNeeds)
      writeFileSync(`${fakeA.stateFile}.next`, stillNeeds)
      const a = inspectConnectorIdentity({ identitiesDir: irA, cliPath: fakeA.cliPath, cliRunner: fakeA.runner })
      expect(a.status).toBe('pass')
      expect(a.detail).toContain('未能保活（保活调用退出码 5）')
      expect(a.detail).not.toContain('重新真实授权')
      expect(fakeA.calls).toHaveLength(3) // 状态 + 保活 + 复检（G3：不再跳过复检）

      // b) 保活退出 0 但信封 ok:false，复检仍 needs_refresh → 「保活调用未成功（工具返回 ok:false）」
      const rootB = tempRoot('ci10b')
      const { identitiesRoot: irB } = makeIdentityFixture(rootB)
      const fakeB = makeFakeCli(rootB, { keepaliveStdout: '{"ok":false,"decoy":"DECOY-KEEPALIVE-STDOUT-9f3"}' })
      writeFileSync(fakeB.stateFile, stillNeeds)
      writeFileSync(`${fakeB.stateFile}.next`, stillNeeds)
      const b = inspectConnectorIdentity({ identitiesDir: irB, cliPath: fakeB.cliPath, cliRunner: fakeB.runner })
      expect(b.status).toBe('pass')
      expect(b.detail).toContain('未能保活（保活调用未成功（工具返回 ok:false））')
      expect(b.detail).not.toContain('重新真实授权')
      expect(b.notes.join('\n')).toContain('keepalive envelope: ok=false')
      expect(fakeB.calls).toHaveLength(3)

      // c) 保活退出 0 且信封 ok:true，复检仍 needs_refresh → 「保活后令牌仍未刷新」
      const rootC = tempRoot('ci10c')
      const { identitiesRoot: irC } = makeIdentityFixture(rootC)
      const fakeC = makeFakeCli(rootC)
      writeFileSync(fakeC.stateFile, stillNeeds)
      writeFileSync(`${fakeC.stateFile}.next`, stillNeeds)
      const c = inspectConnectorIdentity({ identitiesDir: irC, cliPath: fakeC.cliPath, cliRunner: fakeC.runner })
      expect(c.status).toBe('pass')
      expect(c.detail).toContain('未能保活（保活后令牌仍未刷新）')
      expect(c.detail).not.toContain('重新真实授权')
      expect(fakeC.calls).toHaveLength(3)

      // d) 搜索被拒（退出非 0）但令牌其实已刷新 → autofixed（G3 关键回归：不再留假「未能保活」）
      const rootD = tempRoot('ci10d')
      const { identitiesRoot: irD } = makeIdentityFixture(rootD)
      const fakeD = makeFakeCli(rootD, { driveExit: '5' })
      writeFileSync(fakeD.stateFile, statusJson('needs_refresh', iso(1 * DAY), iso(-HOUR)))
      writeFileSync(`${fakeD.stateFile}.next`, statusJson('valid', iso(6 * DAY), iso(2 * HOUR)))
      const d = inspectConnectorIdentity({ identitiesDir: irD, cliPath: fakeD.cliPath, cliRunner: fakeD.runner })
      expect(d.status).toBe('autofixed')
      expect(d.detail).toContain('已自动保活')
      expect(fakeD.calls).toHaveLength(3)

      // e) 信封 ok:false 但令牌其实已刷新 → 同样 autofixed
      const rootE = tempRoot('ci10e')
      const { identitiesRoot: irE } = makeIdentityFixture(rootE)
      const fakeE = makeFakeCli(rootE, { keepaliveStdout: '{"ok":false}' })
      writeFileSync(fakeE.stateFile, statusJson('needs_refresh', iso(1 * DAY), iso(-HOUR)))
      writeFileSync(`${fakeE.stateFile}.next`, statusJson('valid', iso(6 * DAY), iso(2 * HOUR)))
      const e = inspectConnectorIdentity({ identitiesDir: irE, cliPath: fakeE.cliPath, cliRunner: fakeE.runner })
      expect(e.status).toBe('autofixed')
      expect(e.detail).toContain('已自动保活')
      expect(fakeE.calls).toHaveLength(3)
    })

    it('CI-11 注入 now 的过期边界：refreshExpiresAt 恰好等于现在按过期，晚 1 秒仍可保活', () => {
      const now = new Date('2026-12-26T00:00:00.000Z')
      // 边界：恰好等于 now → isFuture 严格大于 → 按过期 → 已失效，不保活
      const rootA = tempRoot('ci11a')
      const { identitiesRoot: irA } = makeIdentityFixture(rootA)
      const fakeA = makeFakeCli(rootA)
      writeFileSync(fakeA.stateFile, statusJson('needs_refresh', '2026-12-26T00:00:00.000Z', '2026-12-25T00:00:00.000Z'))
      const a = inspectConnectorIdentity({ identitiesDir: irA, cliPath: fakeA.cliPath, cliRunner: fakeA.runner, now })
      expect(a.status).toBe('pass')
      expect(a.detail.startsWith('⚠️ 身份夹具已失效')).toBe(true)
      expect(fakeA.calls).toHaveLength(1)

      // +1 秒 → 未过期 → 发起保活 → 复检 valid → autofixed
      const rootB = tempRoot('ci11b')
      const { identitiesRoot: irB } = makeIdentityFixture(rootB)
      const fakeB = makeFakeCli(rootB)
      writeFileSync(fakeB.stateFile, statusJson('needs_refresh', '2026-12-26T00:00:01.000Z', '2026-12-25T00:00:00.000Z'))
      writeFileSync(`${fakeB.stateFile}.next`, statusJson('valid', '2027-01-02T00:00:00.000Z', iso(2 * HOUR)))
      const b = inspectConnectorIdentity({ identitiesDir: irB, cliPath: fakeB.cliPath, cliRunner: fakeB.runner, now })
      expect(b.status).toBe('autofixed')
      expect(b.detail).toContain('已自动保活')
      expect(fakeB.calls).toHaveLength(3)
    })

    it('CI-12 身份目录识别：Library/Application Support/lark-cli 分支（无 .lark-cli 目录）', () => {
      const root = tempRoot('ci12')
      const identitiesRoot = join(root, 'connector-identities')
      const identityDir = join(identitiesRoot, 'feishu', 'config', 'connectors', 'feishu-home', 'scope')
      mkdirSync(join(identityDir, 'Library', 'Application Support', 'lark-cli'), { recursive: true, mode: 0o700 })
      const fake = makeFakeCli(root)
      const refreshIso = iso(5 * DAY)
      writeFileSync(fake.stateFile, statusJson('valid', refreshIso, iso(2 * HOUR)))

      const inspection = inspectConnectorIdentity({ identitiesDir: identitiesRoot, cliPath: fake.cliPath, cliRunner: fake.runner })

      expect(inspection.status).toBe('pass')
      expect(inspection.detail).toContain('刷新凭据有效至')
      expect(inspection.detail).toContain(refreshIso)
      expect(fake.calls).toHaveLength(1)
      expect(fake.calls[0]?.env.HOME).toBe(identityDir)
    })

    it('CI-13 输出卫生加强（审查 P2-2）：tokenStatus / refreshExpiresAt / expiresAt 里的诱饵串不进 detail 也不进 notes', () => {
      // a) 诱饵 tokenStatus + 诱饵时间字段：状态判读不了 → 「输出无法解析」，诱饵不出现在任何输出
      const rootA = tempRoot('ci13a')
      const { identitiesRoot: irA } = makeIdentityFixture(rootA)
      const fakeA = makeFakeCli(rootA)
      writeFileSync(
        fakeA.stateFile,
        statusJson('needs_refresh', 'DECOY-REFRESH-ISO-2k', 'DECOY-EXPIRES-ISO-7m', { tokenStatus: 'DECOY-TOKEN-STATUS-5a' }),
      )
      const a = inspectConnectorIdentity({ identitiesDir: irA, cliPath: fakeA.cliPath, cliRunner: fakeA.runner })
      expect(a.status).toBe('pass')
      expect(a.detail).toContain('状态查询输出无法解析')
      expect(a.detail).not.toContain('重新真实授权')

      // b) 令牌有效但时间字段是诱饵串 → 有效 + (未知)，诱饵不出现
      const rootB = tempRoot('ci13b')
      const { identitiesRoot: irB } = makeIdentityFixture(rootB)
      const fakeB = makeFakeCli(rootB)
      writeFileSync(fakeB.stateFile, statusJson('valid', 'DECOY-REFRESH-ISO-2k', 'DECOY-EXPIRES-ISO-7m'))
      const b = inspectConnectorIdentity({ identitiesDir: irB, cliPath: fakeB.cliPath, cliRunner: fakeB.runner })
      expect(b.status).toBe('pass')
      expect(b.detail).toContain('刷新凭据有效至 (未知)')

      for (const inspection of [a, b]) {
        for (const decoy of DECOYS) {
          expect(inspection.detail).not.toContain(decoy)
          expect(inspection.notes.join('\n')).not.toContain(decoy)
        }
      }
    })

    it('CI-14 第 7 项兜底（审查 P3-6）：注入跑器抛错 → 该项 pass 带「内部错误」类名，整次预检不受拖累', async () => {
      const root = tempRoot('ci14')
      const worktree = makeGreenWorktree(root)
      const { identitiesRoot } = makeIdentityFixture(root)
      const report = await runPreflight({
        ...baseOptions(root, worktree, root),
        runner: stubRunner([], []),
        connectorIdentitiesDir: identitiesRoot,
        connectorCliPath: join(root, 'some-cli'),
        connectorCliRunner: (): never => {
          throw new TypeError('boom DECOY-INTERNAL-3d')
        },
      })
      const item = report.items.find((entry) => entry.id === 'connector-identity')
      expect(item?.status).toBe('pass')
      expect(item?.detail).toContain('保活检查未完成（内部错误：TypeError）')
      expect(item?.detail).not.toContain('DECOY-INTERNAL')
      expect(report.exitCode).toBe(0)
      expect(report.summaryLine).toContain('总结论=green')
    })

    describe('auth-partition 夹具验活（POO-588 第 7 项追加；同一项、永不阻塞；总数随 POO-680 首项变九项）', () => {
      /** 在夹具根下造一份分区 Cookies（真实 Chrome 纪元 1601 微秒；名与值是诱饵串）。 */
      function makeFixtureCookies(identitiesRoot: string, atMs: number): void {
        const dir = join(identitiesRoot, 'feishu', 'auth-partition')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const db = new Database(join(dir, 'Cookies'))
        try {
          db.exec('CREATE TABLE cookies (name TEXT NOT NULL, value TEXT NOT NULL, host_key TEXT NOT NULL, expires_utc INTEGER NOT NULL)')
          db.query('INSERT INTO cookies (name, value, host_key, expires_utc) VALUES (?, ?, ?, ?)')
            .run('DECOY-COOKIE-NAME-3f1', 'DECOY-COOKIE-VALUE-7d3', '.feishu.cn', (atMs + 11_644_473_600_000) * 1000)
        } finally {
          db.close()
        }
      }

      /** 跑一次完整预检，回第 7 项（身份 + 授权窗分区合并在同一项里）。 */
      async function runItem(root: string, identitiesRoot: string) {
        const worktree = makeGreenWorktree(root)
        const { identitiesRoot: ir, identityDir } = makeIdentityFixture(root)
        const fake = makeFakeCli(root)
        writeFileSync(fake.stateFile, statusJson('valid', iso(5 * DAY), iso(2 * HOUR)))
        const report = await runPreflight({
          ...baseOptions(root, worktree, root),
          runner: stubRunner([], []),
          connectorIdentitiesDir: identitiesRoot ?? ir,
          connectorCliPath: fake.cliPath,
          connectorCliRunner: fake.runner,
        })
        return {
          report,
          item: report.items.find((entry) => entry.id === 'connector-identity'),
          identityDir: identitiesRoot ? undefined : identityDir,
        }
      }

      it('AP-01 分区夹具缺失：detail 两段拼接（身份 + 分区），状态仍 pass，总数九项、退出 0', async () => {
        const root = tempRoot('ap01')
        const { report, item } = await runItem(root, join(root, 'no-such-identities'))
        expect(item?.status).toBe('pass')
        // 两段拼接：身份侧（无夹具跳过）+ 分区侧（POO-588），同一项内以「；」相连。
        expect(item?.detail).toBe('无连接器身份夹具，跳过保活；无授权窗登录态夹具（首次使用先登录一次采集）')
        expect(report.items).toHaveLength(9)
        expect(report.exitCode).toBe(0)
        expect(report.summaryLine).toContain('总结论=green')
      })

      it('AP-02 分区夹具有效：detail 报最早过期时间（ISO 齐毫秒），诱饵 cookie 名与值不出现', async () => {
        const root = tempRoot('ap02')
        const identitiesRoot = join(root, 'identities')
        const atMs = Date.now() + 3 * DAY
        makeFixtureCookies(identitiesRoot, atMs)
        const { item } = await runItem(root, identitiesRoot)
        expect(item?.status).toBe('pass')
        expect(item?.detail).toContain('授权窗登录态夹具有效，最早过期')
        expect(item?.detail).toContain(new Date(atMs).toISOString())
        expect(item?.detail).not.toContain('DECOY-COOKIE-VALUE')
        expect(item?.detail).not.toContain('DECOY-COOKIE-NAME')
      })

      it('AP-03 分区夹具已过期：仍 pass 不阻塞，detail 给出处置（重新登录采集）', async () => {
        const root = tempRoot('ap03')
        const identitiesRoot = join(root, 'identities')
        makeFixtureCookies(identitiesRoot, Date.now() - 2 * DAY)
        const { report, item } = await runItem(root, identitiesRoot)
        expect(item?.status).toBe('pass')
        expect(item?.detail).toContain('⚠️ 授权窗登录态夹具已过期')
        expect(item?.detail).toContain('重新登录一次飞书授权窗采集')
        expect(item?.detail).toContain('只影响需要授权窗登录态的旅程')
        expect(report.items).toHaveLength(9)
        expect(report.exitCode).toBe(0)
        expect(report.summaryLine).toContain('总结论=green')
      })

      it('AP-04 分区夹具读不出（目录在但没有 Cookies）：pass 写明可能原因，不误导重新授权', async () => {
        const root = tempRoot('ap04')
        const identitiesRoot = join(root, 'identities')
        mkdirSync(join(identitiesRoot, 'feishu', 'auth-partition'), { recursive: true, mode: 0o700 })
        const { report, item } = await runItem(root, identitiesRoot)
        expect(item?.status).toBe('pass')
        expect(item?.detail).toContain('授权窗登录态夹具读不出判据')
        expect(item?.detail).toContain('Electron 版本差异')
        expect(item?.detail).toContain('不阻塞起跑')
        expect(item?.detail).not.toContain('重新真实授权')
        expect(report.exitCode).toBe(0)
      })

      it('AP-05 接线钉源：分区检查独立 try/catch、内部错误只记固定文案与类名，状态硬压身份侧不参与裁决', () => {
        const source = readFileSync(join(import.meta.dir, '..', 'e2e-preflight.ts'), 'utf8')
        expect(source).toContain('inspectFixtureAuthPartition({ identitiesDir: options.connectorIdentitiesDir })')
        expect(source).toContain('授权窗登录态夹具检查未完成（内部错误）')
        expect(source).toContain('# auth-partition internal error:')
        // 状态取自身份侧（分区任何状态都不改本项状态），detail 才做拼接。
        // POO-666：itemStatus/itemDetail 初始恒等身份侧；只有显式旗标才可能改写为 blocked。
        expect(source).toContain('let itemStatus: PreflightStatus = connectorIdentity.status')
        expect(source).toContain('let itemDetail = authPartitionDetail ? `${connectorIdentity.detail}；${authPartitionDetail}` : connectorIdentity.detail')
        expect(source).toContain('if (options.requireFeishuFullchain === true) {')
        expect(source).toContain('evaluateFeishuFullchainGates(')
      })

      // ----- POO-666：--require-feishu-fullchain 旗标（第 7 项唯一可阻塞例外） -----

      /** 建授权窗分区夹具的 Cookies 库（bun:sqlite；只放 host_key/expires_utc 两列）。 */
      function makePartitionFixture(root: string, expiryMicros: number): string {
        const identitiesRoot = join(root, 'ff-identities')
        const dir = join(identitiesRoot, 'feishu', 'auth-partition')
        mkdirSync(dir, { recursive: true, mode: 0o700 })
        const db = new Database(join(dir, 'Cookies'))
        db.exec('CREATE TABLE cookies (host_key TEXT, expires_utc INTEGER)')
        db.exec(`INSERT INTO cookies (host_key, expires_utc) VALUES ('feishu.cn', ${expiryMicros})`)
        db.close()
        return identitiesRoot
      }

      async function runFlagItem(input: {
        root: string
        flag: boolean
        cliPath: string | null
        cliRunner?: CliRunner
        identitiesRoot: string
        withLockVersion?: string
      }) {
        const worktree = makeGreenWorktree(input.root)
        if (input.withLockVersion) {
          mkdirSync(join(worktree, 'scripts'), { recursive: true })
          writeFileSync(join(worktree, 'scripts', 'lark-cli-runtime-lock.json'), JSON.stringify({ version: input.withLockVersion }))
        }
        const report = await runPreflight({
          ...baseOptions(input.root, worktree, input.root),
          runner: stubRunner([], []),
          connectorIdentitiesDir: input.identitiesRoot,
          ...(input.cliPath !== undefined ? { connectorCliPath: input.cliPath } : {}),
          ...(input.cliRunner ? { connectorCliRunner: input.cliRunner } : {}),
          requireFeishuFullchain: input.flag,
        })
        return { report, item: report.items.find((entry) => entry.id === 'connector-identity') }
      }

      it('FF-00 纯门：CLI 缺失/版本不符/分区缺失或过期各自给 reason，齐备才放行', () => {
        // CLI 缺失
        const v1 = evaluateFeishuFullchainGates({ cliPath: null, cliVersion: null, lockedVersion: '1.0.101', partitionStatus: 'valid' })
        expect(v1.blocked).toBe(true)
        expect(v1.reasons.join('；')).toContain('lark-cli 未安装')
        // 版本不符（探不到版本也判不符）
        const v2 = evaluateFeishuFullchainGates({ cliPath: '/x', cliVersion: '9.9.9', lockedVersion: '1.0.101', partitionStatus: 'valid' })
        expect(v2.blocked).toBe(true)
        expect(v2.reasons.join('；')).toContain('9.9.9')
        const v2b = evaluateFeishuFullchainGates({ cliPath: '/x', cliVersion: null, lockedVersion: '1.0.101', partitionStatus: 'valid' })
        expect(v2b.blocked).toBe(true)
        // 分区缺失 / 过期 / unknown
        for (const status of ['missing', 'expired', 'unknown'] as const) {
          const v3 = evaluateFeishuFullchainGates({ cliPath: '/x', cliVersion: '1.0.101', lockedVersion: '1.0.101', partitionStatus: status })
          expect(v3.blocked).toBe(true)
          expect(v3.reasons.join('；')).toContain('授权窗登录态夹具')
        }
        // 齐备：放行，requirement 文案固定
        const ok = evaluateFeishuFullchainGates({ cliPath: '/x', cliVersion: '1.0.101', lockedVersion: '1.0.101', partitionStatus: 'valid' })
        expect(ok.blocked).toBe(false)
        expect(ok.reasons).toHaveLength(0)
        expect(ok.requirement).toContain('随包 lark-cli 1.0.101')
      })

      it('FF-01 旗标关：行为逐字不变（既定两段拼接 detail、状态 pass、总数九项、退出 0）', async () => {
        const root = tempRoot('ff01')
        const { report, item } = await runFlagItem({ root, flag: false, cliPath: null, identitiesRoot: join(root, 'no-such-ff-identities') })
        expect(item?.status).toBe('pass')
        expect(item?.detail).toBe('无连接器身份夹具，跳过保活；无授权窗登录态夹具（首次使用先登录一次采集）')
        expect(report.items).toHaveLength(9)
        expect(report.exitCode).toBe(0)
      })

      it('FF-02 旗标开 + 随包 CLI 缺失 → 第 7 项 blocked，detail 带固定 requirement', async () => {
        const root = tempRoot('ff02')
        const { report, item } = await runFlagItem({ root, flag: true, cliPath: null, identitiesRoot: join(root, 'no-such-ff-identities') })
        expect(item?.status).toBe('blocked')
        expect(item?.detail).toContain('lark-cli 未安装')
        expect(item?.detail).toContain('飞书全链旅程新建路需要：随包 lark-cli')
        expect(report.exitCode).toBe(2)
      })

      it('FF-03 旗标开 + 版本不符（实探 9.9.9 ≠ 锁定 1.0.101）→ blocked', async () => {
        const root = tempRoot('ff03')
        const fake = makeFakeCli(root, { version: 'lark-cli version 9.9.9' })
        const identitiesRoot = makePartitionFixture(root, (Date.now() + 3600_000 + 11_644_473_600_000) * 1000)
        const { item } = await runFlagItem({ root, flag: true, cliPath: fake.cliPath, cliRunner: fake.runner, identitiesRoot, withLockVersion: '1.0.101' })
        expect(item?.status).toBe('blocked')
        expect(item?.detail).toContain('9.9.9')
        expect(item?.detail).toContain('1.0.101')
      })

      it('FF-04 旗标开 + 分区夹具过期 → blocked（分区过期文案）', async () => {
        const root = tempRoot('ff04')
        const fake = makeFakeCli(root)
        // expires_utc 远小于「now+offset」（Chrome 纪元微秒）→ 全部过期。
        const identitiesRoot = makePartitionFixture(root, 1_000_000)
        const { item } = await runFlagItem({ root, flag: true, cliPath: fake.cliPath, cliRunner: fake.runner, identitiesRoot })
        expect(item?.status).toBe('blocked')
        expect(item?.detail).toContain('授权窗登录态夹具②已过期')
      })

      it('FF-05 旗标开 + CLI 版本一致 + 分区有效 → 不 blocked（状态 pass、退出 0）', async () => {
        const root = tempRoot('ff05')
        const fake = makeFakeCli(root) // FAKE_LARK_VERSION 缺省 1.0.101
        const identitiesRoot = makePartitionFixture(root, (Date.now() + 3600_000 + 11_644_473_600_000) * 1000)
        const { report, item } = await runFlagItem({ root, flag: true, cliPath: fake.cliPath, cliRunner: fake.runner, identitiesRoot, withLockVersion: '1.0.101' })
        expect(item?.status).toBe('pass')
        expect(item?.detail).not.toContain('飞书全链旅程新建路需要')
        expect(report.items).toHaveLength(9)
        expect(report.exitCode).toBe(0)
      })
    })
  })
})
