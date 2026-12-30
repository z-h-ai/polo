// POO-587：packaged-login.ts 纯函数的形状钉与失败路径——.app 解析（含 DMG 拒绝）、
// CLI 用法、实例归属判定（他方实例不碰）、系统侧真开差分、自动更新证据、收尾目标、
// 账号档案失败路径与秘密脱敏、结果 JSON 字段集。
// 不起打包实例、不开浏览器：只测工具用来决策的纯函数（真机链路由 PKGL-01..04 覆盖）。
// 运行：bun test apps/electron/e2e/live-admin/packaged-login.test.ts

import { describe, expect, it } from 'bun:test'
import { spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { connect, createServer, type Server } from 'node:net'

import { redactSecrets, registerSecret, sleep } from './cdp.ts'
import { loadAccountProfile, LiveAdminError } from './launch.ts'
import {
  APP_BASENAME,
  APP_BINARY_RELATIVE,
  archiveSystemOpenLog,
  autoUpdateEvidence,
  BROWSER_APP_PATTERNS,
  connectionRemoteIp,
  connectionTargetsIp,
  connectionsOfPids,
  decideExistingInstance,
  diffSystemOpenEvents,
  existingInstanceFailure,
  finalizeFailureTeardown,
  instanceUserDataPath,
  isBrowserProcessCommand,
  isDmgMountedPath,
  openExternalRealOpened,
  OWNER_RECORD_BASENAME,
  ownerRecordMatchesLiveProcess,
  PACKAGED_ADMIN_URL_DEFAULT,
  PACKAGED_INSTANCE_ROOT_DEFAULT,
  parseLsofConnectionRows,
  parsePackagedLoginArgs,
  parseProcessRow,
  probeOwnerRecord,
  probeScreenWithRetry,
  attributeAdminUnreachable,
  attributeAccountsFileHint,
  probeAdminReachable,
  resolveObservedHostIps,
  rebuildableCleanupTargets,
  resolvePackagedApp,
  readAppBundleVersion,
  SYSTEM_OPEN_LOG_BASENAME,
  teardownVerdict,
  UPDATE_HOST,
  updatePendingDirs,
  writeFailureEvidence,
  type ConnectionRow,
  type FailureEvidenceInput,
  type FailureTeardownInput,
  type OwnerRecord,
  type OwnerRecordProbe,
  type PackagedLoginResult,
  type ProcessRow,
  type SystemOpenSnapshot,
} from './packaged-login.ts'

/** 断言 action 抛 LiveAdminError 并返回错误码（没抛就失败）。 */
const CODE_OF = (action: () => unknown): string => {
  try {
    action()
  } catch (error) {
    if (error instanceof LiveAdminError) return error.code
    throw error
  }
  throw new Error('预期抛 LiveAdminError，但没有抛')
}

/** 同上，但 action 是异步的（loadAccountProfile 等）。 */
const CODE_OF_ASYNC = async (action: () => Promise<unknown>): Promise<string> => {
  try {
    await action()
  } catch (error) {
    if (error instanceof LiveAdminError) return error.code
    throw error
  }
  throw new Error('预期抛 LiveAdminError，但没有抛')
}

/** 临时造一个带二进制的 .app（不真跑 electron-builder）。 */
const makeApp = (root: string): string => {
  const appPath = join(root, `${APP_BASENAME}.app`)
  mkdirSync(join(appPath, 'Contents', 'MacOS'), { recursive: true, mode: 0o700 })
  writeFileSync(join(appPath, APP_BINARY_RELATIVE), '#!/bin/sh\n', { mode: 0o700 })
  return appPath
}

const snapshot = (processes: ProcessRow[], connections: ConnectionRow[]): SystemOpenSnapshot => ({ processes, connections, takenAt: '2026-12-30T00:00:00.000Z' })

/** 在随机端口上起一个真实监听（用于构造本进程的真实 TCP 连接，验证 connectionsOfPids）。 */
const listenOnRandomPort = (): Promise<Server> =>
  new Promise((resolveServer, rejectServer) => {
    const server = createServer(() => {})
    server.once('error', rejectServer)
    server.listen(0, '127.0.0.1', () => resolveServer(server))
  })

const chromeHelperRow = (pid: number): ProcessRow => ({
  pid,
  command: '/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/159.0.8154.113/Helpers/Google Chrome Helper (Renderer).app/Contents/MacOS/Google Chrome Helper (Renderer)',
})
const safariRow = (pid: number): ProcessRow => ({ pid, command: '/Applications/Safari.app/Contents/MacOS/Safari' })
/** 命令行里只是提到浏览器名字（shell 命令）——不算系统浏览器进程。 */
const shellMentioningChromeRow = (pid: number): ProcessRow => ({
  pid,
  command: `/bin/zsh -c "open -a 'Google Chrome' https://staging.admin.z-h-ai.com/desktop-login"`,
})
const chromeForTestingRow = (pid: number): ProcessRow => ({
  pid,
  command: '/Users/x/Library/Caches/polo-acceptance/chrome-for-testing/159.0.8154.112/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing --headless',
})
/** 到观测主机的既有连接（pid 直接来自 lsof 机器可读字段，不从空格分隔的列里猜）。 */
const connection = (pid: number, command = 'Google Chrome Helper', name = '10.0.0.2:54321->198.18.0.21:443'): ConnectionRow => ({ pid, command, name })

describe('常量（Plan 约定的落点与文件名）', () => {
  it('归属记录在实例 run/ 下叫 packaged-login-owner.json；真开事件叫 open-external-system.jsonl', () => {
    expect(OWNER_RECORD_BASENAME).toBe('packaged-login-owner.json')
    expect(SYSTEM_OPEN_LOG_BASENAME).toBe('open-external-system.jsonl')
    expect(APP_BASENAME).toBe('Polo AI')
    expect(APP_BINARY_RELATIVE).toBe(join('Contents', 'MacOS', 'Polo AI'))
    expect(PACKAGED_ADMIN_URL_DEFAULT).toBe('https://staging.admin.z-h-ai.com')
    expect(UPDATE_HOST).toBe('updates.polo.z-h-ai.com')
    expect(PACKAGED_INSTANCE_ROOT_DEFAULT).toBe(join(homedir(), 'polo-acceptance-packaged'))
  })

  it('打包实例 userData 带 instance-<N>（与 index.ts:597-599 的作用域一致）', () => {
    expect(instanceUserDataPath(9)).toBe(join(homedir(), 'Library', 'Application Support', 'Polo AI Acceptance 9', 'instance-9'))
  })
})

describe('resolvePackagedApp（.app 解析：显式优先、auto 候选、DMG 拒绝）', () => {
  it('显式 .app：二进制存在才认，resolvedFrom=explicit', () => {
    const root = mkdtempSync(join(tmpdir(), 'packaged-login-app-'))
    try {
      const appPath = makeApp(root)
      expect(resolvePackagedApp({ app: appPath, repoRoot: root })).toEqual({
        appPath,
        binaryPath: join(appPath, APP_BINARY_RELATIVE),
        resolvedFrom: 'explicit',
      })
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('显式 .app 缺二进制：APP_NOT_FOUND（不看目录名猜）', () => {
    const root = mkdtempSync(join(tmpdir(), 'packaged-login-nobin-'))
    try {
      const appPath = join(root, `${APP_BASENAME}.app`)
      mkdirSync(appPath, { recursive: true, mode: 0o700 })
      expect(CODE_OF(() => resolvePackagedApp({ app: appPath, repoRoot: root }))).toBe('APP_NOT_FOUND')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('版本号读不到就是空串：PlistBuddy 对缺 Info.plist 的报错文本不混进证据', () => {
    expect(readAppBundleVersion(join(tmpdir(), `packaged-login-no-such-app-${Date.now()}`))).toBe('')
  })

  it('DMG 挂载卷内副本：DMG_HANDOFF_RISK，且排在存在性检查之前（卷内二进制存不存在都拒）', () => {
    expect(isDmgMountedPath('/Volumes/Polo AI 1/Polo AI.app')).toBe(true)
    expect(isDmgMountedPath('/Users/wow/polo-acceptance-packaged/Polo AI.app')).toBe(false)
    expect(CODE_OF(() => resolvePackagedApp({ app: '/Volumes/x/Polo AI.app', repoRoot: '/tmp' }))).toBe('DMG_HANDOFF_RISK')
  })

  it('DMG 判定在真实路径上做：小写 /volumes/ 拼写与指到卷内副本的软链同样拒（宁拒勿放）', () => {
    const root = mkdtempSync(join(tmpdir(), 'packaged-login-dmg-'))
    try {
      // macOS 文件系统大小写不敏感：`/volumes/…` 与 `/Volumes/…` 是同一个挂载点，
      // 按原始拼写做大小写敏感比对会被绕过。
      const lowercase = join(root, 'volumes', 'Polo AI.app')
      const mixedCase = join(root, 'Volumes', 'Polo AI.app')
      mkdirSync(lowercase, { recursive: true, mode: 0o700 })
      mkdirSync(mixedCase, { recursive: true, mode: 0o700 })
      expect(isDmgMountedPath(lowercase)).toBe(true)
      expect(isDmgMountedPath(mixedCase)).toBe(true)
      // 软链指过去：解析真实路径后命中卷内（原始拼写里没有 volumes 段）。
      const link = join(root, 'link-to-volume')
      spawnSync('ln', ['-s', join(root, 'volumes'), link])
      expect(isDmgMountedPath(join(link, 'Polo AI.app'))).toBe(true)
      // 普通目录与不含 volumes 段的软链不误报。
      const normal = join(root, 'install', 'Polo AI.app')
      mkdirSync(normal, { recursive: true, mode: 0o700 })
      const normalLink = join(root, 'link-to-install')
      spawnSync('ln', ['-s', join(root, 'install'), normalLink])
      expect(isDmgMountedPath(normal)).toBe(false)
      expect(isDmgMountedPath(join(normalLink, 'Polo AI.app'))).toBe(false)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('auto：先 release/mac-arm64，缺了再 --install-dir 安装副本；都没有报 APP_NOT_FOUND 并列找过的顺序', () => {
    const root = mkdtempSync(join(tmpdir(), 'packaged-login-auto-'))
    try {
      expect(CODE_OF(() => resolvePackagedApp({ app: 'auto', repoRoot: root, installDir: join(root, 'install') }))).toBe('APP_NOT_FOUND')
      // release 还没有时用 --install-dir；指向安装目录（不是 .app）→ 拼上固定名。
      const installRoot = join(root, 'install')
      const installApp = makeApp(installRoot)
      expect(resolvePackagedApp({ app: 'auto', repoRoot: root, installDir: installRoot })).toEqual({
        appPath: installApp,
        binaryPath: join(installApp, APP_BINARY_RELATIVE),
        resolvedFrom: 'install-dir',
      })
      // --install-dir 直接指到 .app 也可以。
      expect(resolvePackagedApp({ app: 'auto', repoRoot: root, installDir: installApp }).appPath).toBe(installApp)
      // release 产物出现后优先 release。
      const releaseApp = makeApp(join(root, 'apps', 'electron', 'release', 'mac-arm64'))
      expect(resolvePackagedApp({ app: 'auto', repoRoot: root }).appPath).toBe(releaseApp)
      expect(resolvePackagedApp({ app: 'auto', repoRoot: root, installDir: installRoot }).resolvedFrom).toBe('release-dist')
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it('用法：--app 空与非 .app 路径都是 USAGE_ERROR', () => {
    expect(CODE_OF(() => resolvePackagedApp({ app: '', repoRoot: '/tmp' }))).toBe('USAGE_ERROR')
    expect(CODE_OF(() => resolvePackagedApp({ app: '   ', repoRoot: '/tmp' }))).toBe('USAGE_ERROR')
    expect(CODE_OF(() => resolvePackagedApp({ app: '/tmp/Polo AI', repoRoot: '/tmp' }))).toBe('USAGE_ERROR')
  })
})

describe('parsePackagedLoginArgs（CLI 用法；用法错误退出码 2）', () => {
  const base = ['--account', 'enterprise', '--instance', '5871', '--evidence-dir', '/tmp/polo-acceptance-evidence']
  const clearEnv = (): { instance: string | undefined; evidence: string | undefined } => {
    const saved = { instance: process.env.POLO_LIVE_ADMIN_INSTANCE, evidence: process.env.POLO_ACCEPTANCE_EVIDENCE_DIR }
    delete process.env.POLO_LIVE_ADMIN_INSTANCE
    delete process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
    return saved
  }
  const restoreEnv = (saved: { instance: string | undefined; evidence: string | undefined }): void => {
    if (saved.instance === undefined) delete process.env.POLO_LIVE_ADMIN_INSTANCE
    else process.env.POLO_LIVE_ADMIN_INSTANCE = saved.instance
    if (saved.evidence === undefined) delete process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
    else process.env.POLO_ACCEPTANCE_EVIDENCE_DIR = saved.evidence
  }

  it('最小参数：缺省 app=auto、keepRunning=false、adminOrigin 未给（启动链落到 staging 缺省）', () => {
    const saved = clearEnv()
    try {
      const options = parsePackagedLoginArgs(base)
      expect(options.app).toBe('auto')
      expect(options.account).toBe('enterprise')
      expect(options.instance).toBe(5871)
      expect(options.keepRunning).toBe(false)
      expect(options.adminOrigin).toBeUndefined()
      expect(options.port).toBeUndefined()
    } finally {
      restoreEnv(saved)
    }
  })

  it('缺 --account / --instance / --evidence-dir 都是 USAGE_ERROR', () => {
    const saved = clearEnv()
    try {
      expect(CODE_OF(() => parsePackagedLoginArgs(['--instance', '1', '--evidence-dir', '/tmp/x']))).toBe('USAGE_ERROR')
      expect(CODE_OF(() => parsePackagedLoginArgs(['--account', 'enterprise', '--evidence-dir', '/tmp/x']))).toBe('USAGE_ERROR')
      expect(CODE_OF(() => parsePackagedLoginArgs(['--account', 'enterprise', '--instance', '1']))).toBe('USAGE_ERROR')
    } finally {
      restoreEnv(saved)
    }
  })

  it('--evidence-dir 与 --instance 可从环境变量取（与其他入口同一规则）', () => {
    const saved = clearEnv()
    try {
      process.env.POLO_ACCEPTANCE_EVIDENCE_DIR = '/tmp/polo-acceptance-evidence-env'
      expect(parsePackagedLoginArgs(['--account', 'enterprise', '--instance', '2']).evidenceDir).toBe('/tmp/polo-acceptance-evidence-env')
      delete process.env.POLO_ACCEPTANCE_EVIDENCE_DIR
      process.env.POLO_LIVE_ADMIN_INSTANCE = '77'
      expect(parsePackagedLoginArgs(['--account', 'enterprise', '--evidence-dir', '/tmp/x']).instance).toBe(77)
    } finally {
      restoreEnv(saved)
    }
  })

  it('--port / --instance / --timeout-ms 非数字或越界都是 USAGE_ERROR', () => {
    const saved = clearEnv()
    try {
      for (const bad of ['abc', '0', '70000']) expect(CODE_OF(() => parsePackagedLoginArgs([...base, '--port', bad]))).toBe('USAGE_ERROR')
      expect(CODE_OF(() => parsePackagedLoginArgs(['--account', 'enterprise', '--instance', '0', '--evidence-dir', '/tmp/x']))).toBe('USAGE_ERROR')
      expect(CODE_OF(() => parsePackagedLoginArgs([...base, '--timeout-ms', '-1']))).toBe('USAGE_ERROR')
      expect(parsePackagedLoginArgs([...base, '--port', '9222']).port).toBe(9222)
    } finally {
      restoreEnv(saved)
    }
  })

  it('--keep-running 是布尔旗标；--instance-root / --install-dir / --admin-origin / --accounts-file 原样透传', () => {
    const options = parsePackagedLoginArgs([
      ...base,
      '--keep-running',
      '--instance-root', '/Users/x/polo-acceptance-packaged',
      '--install-dir', '/Users/x/Applications',
      '--admin-origin', 'https://staging.admin.z-h-ai.com',
      '--accounts-file', '/tmp/accounts.json',
      '--timeout-ms', '60000',
    ])
    expect(options.keepRunning).toBe(true)
    expect(options.instanceRoot).toBe('/Users/x/polo-acceptance-packaged')
    expect(options.installDir).toBe('/Users/x/Applications')
    expect(options.adminOrigin).toBe('https://staging.admin.z-h-ai.com')
    expect(options.accountsFile).toBe('/tmp/accounts.json')
    expect(options.timeoutMs).toBe(60000)
  })
})

describe('decideExistingInstance 与 existingInstanceFailure（实例归属：他方实例不碰）', () => {
  const binaryPath = '/Users/x/release/Polo AI.app/Contents/MacOS/Polo AI'
  const record = (patch: Partial<OwnerRecord> = {}): OwnerRecord => ({
    pid: 40301,
    port: 9222,
    command: `${binaryPath} --remote-debugging-port=9222`,
    started_at: '2026-12-30T00:00:00.000Z',
    task: 'POO-587',
    worktree: '/Users/x/worktree',
    ...patch,
  })
  const detail = { instance: 7, recordFound: true, liveCount: 1, ownerRecordPath: '/tmp/o.json', userDataPath: instanceUserDataPath(7) }
  /** 活体探针（pid 存活、命令行是记录里那个打包实例）——归属判定要求的形状。 */
  const liveProbe = (commandLine = `${binaryPath} --remote-debugging-port=9222`): OwnerRecordProbe => ({ alive: true, commandLine })
  const deadProbe: OwnerRecordProbe = { alive: false, commandLine: '' }

  it('本工具记录、进程存活且活进程命令行核对通过 → reuse（不重启，端口取记录里的）', () => {
    expect(decideExistingInstance({ record: record(), binaryPath, liveInstanceProcesses: [], probe: liveProbe() })).toBe('reuse')
    expect(decideExistingInstance({ record: record({ port: 9342 }), binaryPath, liveInstanceProcesses: [], probe: liveProbe(`${binaryPath} --remote-debugging-port=9342`) })).toBe('reuse')
    expect(existingInstanceFailure('reuse', detail)).toBeNull()
  })

  it('M1：pid 存活但活进程命令行不是当前候选包二进制（pid 被复用）→ 不复用（不附着别人的进程）', () => {
    // 探针命令行是别人（pid 被系统复用）的进程：实例下没有别的活进程 → stale 重新起。
    expect(
      decideExistingInstance({
        record: record(),
        binaryPath,
        liveInstanceProcesses: [],
        probe: { alive: true, commandLine: '/usr/sbin/syslogd' },
      }),
    ).toBe('stale')
    // 实例 userData 下还有别的活进程 → 他方实例，绝不碰。
    const live: ProcessRow[] = [{ pid: 40302, command: `.../Polo AI Helper --user-data-dir=${instanceUserDataPath(7)} ...` }]
    expect(
      decideExistingInstance({
        record: record(),
        binaryPath,
        liveInstanceProcesses: live,
        probe: { alive: true, commandLine: '/usr/sbin/syslogd' },
      }),
    ).toBe('foreign')
  })

  it('M1：命令行带候选包二进制但调试端口对不上（同包不同端口）→ 不复用', () => {
    expect(
      decideExistingInstance({
        record: record(),
        binaryPath,
        liveInstanceProcesses: [],
        probe: liveProbe(`${binaryPath} --remote-debugging-port=9342`),
      }),
    ).toBe('stale')
    // 反向：命令行带端口但二进制不是当前候选包 → 也不复用。
    expect(
      decideExistingInstance({
        record: record(),
        binaryPath,
        liveInstanceProcesses: [],
        probe: liveProbe('/Applications/Polo AI.app/Contents/MacOS/Polo AI --remote-debugging-port=9222'),
      }),
    ).toBe('stale')
    // 探针活但命令行取不到（空串）→ 不复用。
    expect(decideExistingInstance({ record: record(), binaryPath, liveInstanceProcesses: [], probe: { alive: true, commandLine: '' } })).toBe('stale')
  })

  it('ownerRecordMatchesLiveProcess：二进制与端口两条都要满足，缺一条就是另一个进程', () => {
    expect(ownerRecordMatchesLiveProcess(record(), binaryPath, `${binaryPath} --remote-debugging-port=9222 --user-data-dir=x`)).toBe(true)
    expect(ownerRecordMatchesLiveProcess(record(), binaryPath, `${binaryPath} --remote-debugging-port=9342`)).toBe(false)
    expect(ownerRecordMatchesLiveProcess(record(), binaryPath, '/bin/echo --remote-debugging-port=9222')).toBe(false)
    expect(ownerRecordMatchesLiveProcess(record(), binaryPath, '')).toBe(false)
  })

  it('probeOwnerRecord：pid 非正数/已退出 → 不存活；活进程取真命令行', () => {
    expect(probeOwnerRecord(null)).toEqual({ alive: false, commandLine: '' })
    expect(probeOwnerRecord(record({ pid: 0 }))).toEqual({ alive: false, commandLine: '' })
    expect(probeOwnerRecord(record({ pid: -1 })).alive).toBe(false)
    expect(probeOwnerRecord(record({ pid: 999_999_999 })).alive).toBe(false)
    // 本测试进程自己活着，命令行能取到（内容不钉——钉了会跟着 runner 变）。
    const self = probeOwnerRecord(record({ pid: process.pid }))
    expect(self.alive).toBe(true)
    expect(self.commandLine.length).toBeGreaterThan(0)
  })

  it('记录进程已退出 / 记录缺失 / 记录损坏 → stale（可以重新起，覆盖记录）', () => {
    expect(decideExistingInstance({ record: record({ pid: 999_999_999 }), binaryPath, liveInstanceProcesses: [], probe: deadProbe })).toBe('stale')
    expect(decideExistingInstance({ record: null, binaryPath, liveInstanceProcesses: [], probe: deadProbe })).toBe('stale')
    expect(decideExistingInstance({ record: record({ command: '不是命令行' }), binaryPath, liveInstanceProcesses: [], probe: deadProbe })).toBe('stale')
    expect(decideExistingInstance({ record: record({ pid: 0 }), binaryPath, liveInstanceProcesses: [], probe: deadProbe })).toBe('stale')
    expect(existingInstanceFailure('stale', detail)).toBeNull()
  })

  it('记录换了候选包（--app 指向另一个 .app）且无存活进程 → stale，不当成本工具实例复用', () => {
    expect(
      decideExistingInstance({
        record: record({ command: '/Applications/Polo AI.app/Contents/MacOS/Polo AI --remote-debugging-port=9222' }),
        binaryPath,
        liveInstanceProcesses: [],
        probe: deadProbe,
      }),
    ).toBe('stale')
  })

  it('记录缺失/不匹配但实例 userData 有存活进程 → foreign，映射 INSTANCE_ALREADY_RUNNING（绝不碰）', () => {
    const live: ProcessRow[] = [{ pid: 40301, command: `.../Electron Helper (Renderer) --type=renderer --user-data-dir=${instanceUserDataPath(7)} ...` }]
    expect(decideExistingInstance({ record: null, binaryPath, liveInstanceProcesses: live, probe: deadProbe })).toBe('foreign')
    const error = existingInstanceFailure('foreign', { ...detail, recordFound: false, liveCount: live.length })
    expect(error?.code).toBe('INSTANCE_ALREADY_RUNNING')
    expect(error?.exitCode).toBe(1)
    expect(error?.hint).toContain('--user-data-dir')
    expect(error?.message).toContain('归属记录缺失')
    const mismatched = existingInstanceFailure('foreign', { ...detail, recordFound: true })
    expect(mismatched?.message).toContain('不匹配')
    expect(mismatched?.hint).toContain(detail.ownerRecordPath)
    expect(mismatched?.hint).toContain(detail.userDataPath)
  })
})

describe('parseProcessRow / parseLsofConnectionRows / isBrowserProcessCommand（系统侧探测的解析）', () => {
  it('ps 行解析：首个空白段是 pid，其余整段是命令行（不按空格切尾部）；pid<=0 与非数字行返回 null', () => {
    expect(parseProcessRow(' 95742 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag=a b')).toEqual({
      pid: 95742,
      command: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --flag=a b',
    })
    expect(parseProcessRow('不是数字开头的一行')).toBeNull()
    expect(parseProcessRow('')).toBeNull()
    expect(parseProcessRow('   0 /bin/x')).toBeNull()
  })

  it('lsof -F pcn 解析：p/c/n 三行一条记录，命令名带空格也不歧义（本实例自己的连接靠 pid 排除）', () => {
    const raw = [
      'p40301',
      'cGoogle Chrome Helper (Renderer)',
      'n10.0.0.2:54321->198.18.0.21:443',
      'p95449',
      'cPolo AI',
      'n10.0.0.2:54400->198.18.0.21:443',
      'p999',
      'cPolo AI',
      // 缺 n 字段的残缺记录跳过
      'p0',
      'c坏 pid',
      'n10.0.0.2:1->198.18.0.21:443',
    ].join('\n')
    expect(parseLsofConnectionRows(raw)).toEqual([
      { pid: 40301, command: 'Google Chrome Helper (Renderer)', name: '10.0.0.2:54321->198.18.0.21:443' },
      { pid: 95449, command: 'Polo AI', name: '10.0.0.2:54400->198.18.0.21:443' },
    ])
    expect(parseLsofConnectionRows('')).toEqual([])
  })

  it('按 .app 包名片段识别系统浏览器（含 helper 进程）', () => {
    expect(isBrowserProcessCommand(chromeHelperRow(1).command)).toBe(true)
    expect(isBrowserProcessCommand(safariRow(2).command)).toBe(true)
    expect(isBrowserProcessCommand('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge Helper (Renderer)')).toBe(true)
    expect(isBrowserProcessCommand('/Applications/Firefox.app/Contents/MacOS/firefox')).toBe(true)
  })

  it('浏览器名单覆盖 Chrome 系变体（Beta/Dev/Canary）、Brave、Arc、Firefox 变体（应修 4）', () => {
    for (const app of [
      '/Applications/Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      '/Applications/Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
      '/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary --type=renderer',
      '/Applications/Microsoft Edge Beta.app/Contents/MacOS/Microsoft Edge Beta',
      '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser Helper (Renderer)',
      '/Applications/Arc.app/Contents/MacOS/Arc',
      '/Applications/Firefox Developer Edition.app/Contents/MacOS/firefox',
      '/Applications/Firefox Nightly.app/Contents/MacOS/firefox',
      '/Applications/Safari.app/Contents/MacOS/Safari',
    ]) {
      expect(isBrowserProcessCommand(app)).toBe(true)
    }
    // 名单有界（如实标注「未知名单浏览器可能漏记」），不试图穷举所有浏览器。
    expect(BROWSER_APP_PATTERNS.length).toBeGreaterThan(15)
    expect(BROWSER_APP_PATTERNS.every((pattern) => pattern.startsWith('/') && pattern.endsWith('.app/'))).toBe(true)
  })

  it('验收浏览器（Chrome for Testing）与只提到浏览器名字的 shell 行不算系统浏览器（不误报）', () => {
    expect(isBrowserProcessCommand(chromeForTestingRow(3).command)).toBe(false)
    expect(isBrowserProcessCommand(shellMentioningChromeRow(4).command)).toBe(false)
    expect(isBrowserProcessCommand('')).toBe(false)
  })

  it('connectionRemoteIp / connectionTargetsIp：按对端 IP 精确比较，不做子串', () => {
    expect(connectionRemoteIp(connection(1))).toBe('198.18.0.21')
    expect(connectionRemoteIp(connection(1, 'Polo AI', '[::1]:54321->198.18.0.2:443'))).toBe('198.18.0.2')
    expect(connectionRemoteIp(connection(1, 'Polo AI', '没有箭头的行'))).toBe('')
    expect(connectionTargetsIp(connection(1), ['198.18.0.21'])).toBe(true)
    expect(connectionTargetsIp(connection(1), ['198.18.0.2'])).toBe(false)
    expect(connectionTargetsIp(connection(1), [])).toBe(false)
  })

  it('connectionsOfPids：只取给定 pid 集的连接（更新检查观测通道，不排除任何进程）', async () => {
    // 本进程自己监听一个端口再连上去，构成一条真实 ESTABLISHED 连接，验证 pid 过滤真的取到本进程。
    const server = await listenOnRandomPort()
    const port = (server.address() as { port: number }).port
    const socket = connect({ host: '127.0.0.1', port })
    await new Promise<void>((resolveTest) => socket.once('connect', () => resolveTest()))
    try {
      const mine = connectionsOfPids([process.pid])
      expect(mine.length).toBeGreaterThan(0)
      expect(mine.every((row) => row.pid === process.pid)).toBe(true)
      expect(mine.some((row) => connectionTargetsIp(row, ['127.0.0.1']))).toBe(true)
      // 空 pid 集与已消失的 pid 都不产出记录（不调 lsof 的短路路径）。
      expect(connectionsOfPids([])).toEqual([])
      expect(connectionsOfPids([-1, 0])).toEqual([])
    } finally {
      socket.destroy()
      server.close()
    }
  })
})

describe('diffSystemOpenEvents（真开/外联差分：基线已有不算，本实例自己的连接不算）', () => {
  it('新出现的系统浏览器进程 → browser-process 事件；基线已有与非浏览器行不报', () => {
    const baseline = snapshot([safariRow(100), chromeHelperRow(101), shellMentioningChromeRow(102)], [])
    const current = snapshot([safariRow(100), chromeHelperRow(101), chromeHelperRow(200), shellMentioningChromeRow(103)], [])
    expect(diffSystemOpenEvents({ baseline, current, appPids: [1, 2, 3] })).toEqual([
      { ts: current.takenAt, kind: 'browser-process', detail: chromeHelperRow(200).command.slice(0, 200), pid: 200 },
    ])
  })

  it('新连接：本实例进程树的行跳过；他方 pid 的行报 external-connection（对端地址进 detail）', () => {
    const baseline = snapshot([], [connection(900)])
    const current = snapshot([], [connection(900), connection(95449, 'Polo AI'), connection(8)])
    expect(diffSystemOpenEvents({ baseline, current, appPids: [95449] })).toEqual([
      { ts: current.takenAt, kind: 'external-connection', detail: `Google Chrome Helper pid=8 ${connection(8).name}`, pid: 8 },
    ])
  })

  it('toolPids（本工具自己的进程子树）也不算真开（应修 5）：验收浏览器打开的页面被排除', () => {
    const baseline = snapshot([], [connection(900)])
    const current = snapshot([], [connection(900), connection(777, 'Chrome for Testing'), connection(8)])
    // 不传 toolPids：Chrome for Testing（本工具拉起的验收浏览器）会被当成「外部浏览器开了新页」误报。
    expect(diffSystemOpenEvents({ baseline, current, appPids: [] }).map((event) => event.pid)).toEqual([777, 8])
    // 传了 toolPids：本工具进程树里的验收浏览器连接被排除，只剩真正的他方 pid。
    expect(diffSystemOpenEvents({ baseline, current, appPids: [], toolPids: [777] }).map((event) => event.pid)).toEqual([8])
    // toolPids 只作用于连接差分：浏览器进程差分按已知名单判定，名单外进程仍照常上报。
    const procCurrent = snapshot([chromeForTestingRow(777), safariRow(100)], [])
    expect(diffSystemOpenEvents({ baseline: snapshot([], []), current: procCurrent, appPids: [], toolPids: [777] }).map((event) => event.pid)).toEqual([100])
  })

  it('零差分（浏览器常驻、连接没变）→ 空数组：真开未发生', () => {
    const baseline = snapshot([safariRow(100)], [connection(900)])
    const current = snapshot([safariRow(100)], [connection(900)])
    expect(diffSystemOpenEvents({ baseline, current, appPids: [1] })).toEqual([])
  })
})

describe('resolveObservedHostIps（M4：admin 与更新服务的 IP 分开记，不混一张扁平表）', () => {
  it('逐主机出一行映射（admin 与更新服务各占一行，一条连接只跟自己那行的 IP 比对）', () => {
    const mapping = resolveObservedHostIps(['localhost', UPDATE_HOST])
    expect(mapping.map((row) => row.host)).toEqual(['localhost', UPDATE_HOST])
    // 每行都有自己的 ips（解析失败的主机只是空数组，不把整次解析判失败）。
    for (const row of mapping) expect(Array.isArray(row.ips)).toBe(true)
    expect((mapping[0]?.ips ?? []).length).toBeGreaterThan(0)
    // 观测主机集合为空 → 空映射，不发起解析。
    expect(resolveObservedHostIps([])).toEqual([])
  })
})

describe('autoUpdateEvidence 与 updatePendingDirs（自动更新证据）', () => {
  it('开关 false + pending 空 + 没观测到连接：downloaded=false、available 如实为 null 不编值', () => {
    const evidence = autoUpdateEvidence({
      config: { autoUpdateEnabled: false },
      pendingDirs: [{ path: '/tmp/pending', exists: true, files: [] }],
      checkObserved: false,
    })
    expect(evidence).toEqual({
      auto_update_enabled: false,
      downloaded: false,
      pending_dirs: [{ path: '/tmp/pending', exists: true, files: [] }],
      check_observed: 'not-observed',
      available: null,
      note: evidence.note,
    })
    expect(evidence.note).toContain('electron-log')
  })

  it('pending 里有安装包 → downloaded=true；配置不可读 → 开关为 null；观测到连接 → check_observed 换档', () => {
    expect(autoUpdateEvidence({ config: null, pendingDirs: [], checkObserved: false }).auto_update_enabled).toBeNull()
    expect(autoUpdateEvidence({ config: {}, pendingDirs: [], checkObserved: false }).auto_update_enabled).toBeNull()
    const downloaded = autoUpdateEvidence({
      config: { autoUpdateEnabled: false },
      pendingDirs: [{ path: '/tmp/pending', exists: true, files: ['Polo AI-0.120.0-arm64-mac.zip'] }],
      checkObserved: true,
    })
    expect(downloaded.downloaded).toBe(true)
    expect(downloaded.check_observed).toBe('network-connection-detected')
    expect(downloaded.available).toBeNull()
  })

  it('pending 目录取实例 home 与真实家目录两处（macOS 的 app home 不跟随 HOME），只报告不碰真实目录', () => {
    const instanceDir = mkdtempSync(join(tmpdir(), 'packaged-login-upd-'))
    try {
      const pending = join(instanceDir, 'home', 'Library', 'Caches', 'Polo AI Acceptance 987654-updater', 'pending')
      mkdirSync(pending, { recursive: true, mode: 0o700 })
      writeFileSync(join(pending, 'installer.zip'), 'x', { mode: 0o600 })
      const dirs = updatePendingDirs(instanceDir, 987654)
      expect(dirs).toHaveLength(2)
      expect(dirs[0]).toEqual({ path: pending, exists: true, files: ['installer.zip'] })
      expect(dirs[1]?.path).toBe(join(homedir(), 'Library', 'Caches', 'Polo AI Acceptance 987654-updater', 'pending'))
      expect(dirs[1]?.exists).toBe(false)
    } finally {
      rmSync(instanceDir, { recursive: true, force: true })
    }
  })
})

describe('teardownVerdict 与 rebuildableCleanupTargets（收尾顺序与安全）', () => {
  it('客户端退出 + 端口无监听 + 端点不可达 → ok；任一不满足都失败并带原因', () => {
    expect(teardownVerdict({ clientExited: true, portListeners: [], wsReachable: false })).toEqual({
      ok: true,
      clientExited: true,
      portClosed: true,
      detail: '客户端已退出，调试端口已关闭',
    })
    const listeners = teardownVerdict({ clientExited: true, portListeners: [95742], wsReachable: false })
    expect(listeners.ok).toBe(false)
    expect(listeners.portClosed).toBe(false)
    expect(listeners.detail).toContain('pid=95742')
    const reachable = teardownVerdict({ clientExited: true, portListeners: [], wsReachable: true })
    expect(reachable.ok).toBe(false)
    expect(reachable.detail).toContain('调试端点仍可达')
    const stillRunning = teardownVerdict({ clientExited: false, portListeners: [], wsReachable: false })
    expect(stillRunning.ok).toBe(false)
    expect(stillRunning.detail).toContain('客户端进程仍在')
  })

  it('收尾只删可重建数据（home/runtime/run）；登录态三件套永远不在清理目标里；端口没关就一个都不删', () => {
    const instanceDir = '/tmp/polo-acceptance-packaged/instance-5871'
    expect(rebuildableCleanupTargets(instanceDir, true)).toEqual([
      join(instanceDir, 'home'),
      join(instanceDir, 'runtime'),
      join(instanceDir, 'run'),
    ])
    const joined = rebuildableCleanupTargets(instanceDir, true).join('|')
    expect(joined).not.toContain('config')
    expect(joined).not.toContain('credentials')
    expect(joined).not.toContain('user-data')
    expect(rebuildableCleanupTargets(instanceDir, false)).toEqual([])
  })
})

describe('账号档案失败路径（loadAccountProfile，POO-587 不碰 ~/.polo-acceptance/accounts.json）', () => {
  const writeAccounts = (dir: string, body: string, mode: 0o600 | 0o644): string => {
    const file = join(dir, 'accounts.json')
    writeFileSync(file, body, { mode })
    chmodSync(file, mode)
    return file
  }
  const entry = JSON.stringify({ accounts: { enterprise: { identifier: 'a@b.c', password: 'p' } } })

  it('文件不存在 → ACCOUNT_FILE_MISSING', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'packaged-login-acc-'))
    try {
      expect(await CODE_OF_ASYNC(() => loadAccountProfile('enterprise', join(dir, 'no-such.json')))).toBe('ACCOUNT_FILE_MISSING')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('权限不是 0600 → ACCOUNT_FILE_NOT_PRIVATE', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'packaged-login-acc-'))
    try {
      const file = writeAccounts(dir, entry, 0o644)
      expect(await CODE_OF_ASYNC(() => loadAccountProfile('enterprise', file))).toBe('ACCOUNT_FILE_NOT_PRIVATE')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('不是 JSON → ACCOUNT_FILE_INVALID（报错只带路径，不回显内容）；档案缺失 → ACCOUNT_PROFILE_MISSING', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'packaged-login-acc-'))
    try {
      const broken = writeAccounts(dir, '{ not json', 0o600)
      expect(await CODE_OF_ASYNC(() => loadAccountProfile('enterprise', broken))).toBe('ACCOUNT_FILE_INVALID')
      const missingProfile = writeAccounts(dir, JSON.stringify({ accounts: { personal: { identifier: 'a@b.c', password: 'p' } } }), 0o600)
      expect(await CODE_OF_ASYNC(() => loadAccountProfile('enterprise', missingProfile))).toBe('ACCOUNT_PROFILE_MISSING')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('profile=fake 走内置假档案（dev 链既有口径，不读文件）；真实档案返回 identifier/password', async () => {
    expect(await loadAccountProfile('fake')).toEqual({ identifier: 'fake-acceptance', password: 'fake-only-not-a-real-secret' })
    const dir = mkdtempSync(join(tmpdir(), 'packaged-login-acc-'))
    try {
      const file = writeAccounts(dir, entry, 0o600)
      expect(await loadAccountProfile('enterprise', file)).toEqual({ identifier: 'a@b.c', password: 'p' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('结果 JSON 字段集与脱敏（PKGL-03：密码与账号标识不进证据）', () => {
  it('PackagedLoginResult 字段集：Plan 要的 ok/code/screen/账号/guard/真开记录/自动更新/候选包/端口/截图都在，序列化后无 identifier/password', () => {
    const identifier = '+8613800005678'
    const password = 's3cret-pass-value'
    registerSecret(password)
    registerSecret(identifier)
    const result: PackagedLoginResult = {
      ok: true,
      code: 'OK',
      message: '登录完成（screen=home）',
      screen: 'home',
      account_profile: 'enterprise',
      already_logged_in: false,
      guard: 'none',
      open_external_recorded: 2,
      open_external_real_opened: true,
      auto_update: autoUpdateEvidence({ config: { autoUpdateEnabled: false }, pendingDirs: [], checkObserved: false }),
      candidate: { app_path: '/tmp/Polo AI.app', app_version: '0.119.0', build_exit_code: null, resolved_from: 'release-dist' },
      instance_dir: '/tmp/instance-5871',
      debug_port: 9222,
      reused: false,
      client_pid: 1,
      screenshots: ['/tmp/evidence/a.png'],
      teardown: { attempted: true, ok: true, client_exited: true, port_closed: true, detail: '客户端已退出，调试端口已关闭' },
      stderr_tail: '',
    }
    const text = JSON.stringify(result)
    expect(text).toContain('"account_profile":"enterprise"')
    expect(text).toContain('"guard":"none"')
    expect(text).not.toContain(identifier)
    expect(text).not.toContain(password)
    // 自动更新证据口径：开关、下载、观测、available 恒为 null；本工具不构建产物（build_exit_code=null）。
    expect(result.auto_update.auto_update_enabled).toBe(false)
    expect(result.auto_update.downloaded).toBe(false)
    expect(result.auto_update.available).toBeNull()
    expect(result.candidate.build_exit_code).toBeNull()
    // guard 恒为 'none'（方案 B：真开 + 系统侧记录）。
    expect(result.guard).toBe('none')
  })

  it('失败结果走同一字段集（hint 换成排障指引；起进程前的失败才有 guard=unknown，在 emitFailure 里）', () => {
    const failure: PackagedLoginResult = {
      ok: false,
      code: 'BOOT_TIMEOUT',
      message: '60000ms 内调试端口未就绪',
      hint: '查看 run/client-stderr.log',
      account_profile: 'enterprise',
      already_logged_in: false,
      guard: 'none',
      open_external_recorded: 0,
      open_external_real_opened: false,
      auto_update: autoUpdateEvidence({ config: null, pendingDirs: [], checkObserved: false }),
      candidate: { app_path: '/tmp/Polo AI.app', app_version: '', build_exit_code: null, resolved_from: 'explicit' },
      instance_dir: '/tmp/instance-5871',
      debug_port: 9222,
      reused: false,
      client_pid: 0,
      screenshots: [],
      teardown: { attempted: true, ok: true, client_exited: true, port_closed: true, detail: '失败路径：已尽力停掉本次起的实例' },
      stderr_tail: 'tail',
    }
    expect(failure.ok).toBe(false)
    expect(failure.teardown.port_closed).toBe(true)
    expect(JSON.stringify(failure)).not.toContain('s3cret-pass-value')
  })

  it('cdp 出口统一脱敏：登记后的秘密在错误/回显文本里被遮掉；Bearer 与 JWT 形状无条件遮掉', () => {
    const secret = 'packaged-login-test-secret'
    registerSecret(secret)
    expect(redactSecrets(`pre-login failed with ${secret}`)).toBe('pre-login failed with ***')
    expect(redactSecrets('Authorization: Bearer abc.def.ghi')).not.toContain('abc.def.ghi')
    expect(redactSecrets('token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sFlIx')).not.toContain('eyJhbGciOiJIUzI1NiJ9')
  })
})

describe('archiveSystemOpenLog 与 writeFailureEvidence（M5/M2：复用先归档旧事件、失败证据先落盘）', () => {
  /** 造一套 run/ + 证据目录：旧真开事件一条（客户端标准错误默认不写，由用例自己写）。 */
  const makeRunAndEvidence = (): { root: string; runDir: string; evidenceDir: string; logPath: string; stderrPath: string; resultPath: string } => {
    const root = mkdtempSync(join(tmpdir(), 'pkgl-m25-'))
    const runDir = join(root, 'instance-1', 'run')
    const evidenceDir = join(root, 'evidence')
    mkdirSync(runDir, { recursive: true, mode: 0o700 })
    mkdirSync(evidenceDir, { recursive: true, mode: 0o700 })
    const logPath = join(runDir, SYSTEM_OPEN_LOG_BASENAME)
    const stderrPath = join(runDir, 'client-stderr.log')
    writeFileSync(logPath, `${JSON.stringify({ ts: '2026-12-30T00:00:00.000Z', kind: 'browser-process', detail: '/Applications/Safari.app/Contents/MacOS/Safari', pid: 42 })}\n`, { mode: 0o600 })
    return { root, runDir, evidenceDir, logPath, stderrPath, resultPath: join(root, 'result.json') }
  }

  const failureEvidenceInput = (paths: ReturnType<typeof makeRunAndEvidence>): FailureEvidenceInput => ({
    error: new LiveAdminError('BOOT_TIMEOUT', '60000ms 内调试端口未就绪', 1, '查看 run/client-stderr.log'),
    evidenceDir: paths.evidenceDir,
    resultPath: paths.resultPath,
    instanceDir: join(paths.runDir, '..'),
    systemOpenLogPath: paths.logPath,
    clientStderrPath: paths.stderrPath,
    touchedInstance: true,
    reused: true,
    clientPid: 424242,
    debugPort: 9222,
    spawnError: '',
    app: { appPath: '/tmp/Polo AI.app', resolvedFrom: 'release-dist' },
    appVersion: '0.119.0',
    account: 'enterprise',
    autoUpdate: autoUpdateEvidence({ config: { autoUpdateEnabled: false }, pendingDirs: [], checkObserved: false }),
  })

  it('M5：复用路径归档旧日志后，本轮证据 open_external_recorded=0 且 real_opened=false（幂等命中不再误报）', () => {
    const paths = makeRunAndEvidence()
    try {
      // 不归档直接读：上一轮的真开事件会被当成「本轮真开过」——正是 M5 要堵的洞。
      expect(writeFailureEvidence(failureEvidenceInput(paths)).open_external_real_opened).toBe(true)

      const archive = archiveSystemOpenLog(paths.logPath, '2026-12-29T10:00:00.000Z')
      expect(archive).toBe(join(paths.runDir, 'open-external-system-2026-12-29T10-00-00-000Z.jsonl'))
      expect(existsSync(archive as string)).toBe(true)
      // 归档保留了上一轮事件（可回查），原路径清空。
      expect(readFileSync(archive as string, 'utf8')).toContain('/Applications/Safari.app')
      expect(existsSync(paths.logPath)).toBe(false)
      // 没有旧日志时归档返回 null，不造空文件。
      expect(archiveSystemOpenLog(paths.logPath, '2026-12-29T10:00:00.000Z')).toBeNull()

      // 归档之后的失败证据：本轮没有新真开事件。
      const failure = writeFailureEvidence(failureEvidenceInput(paths))
      expect(failure.open_external_recorded).toBe(0)
      expect(failure.open_external_real_opened).toBe(false)
      expect(failure.reused).toBe(true)
    } finally {
      rmSync(paths.root, { recursive: true, force: true })
    }
  })

  it('M5：同一 started_at 重跑归档不覆盖，加序号', () => {
    const paths = makeRunAndEvidence()
    try {
      const first = archiveSystemOpenLog(paths.logPath, '2026-12-29T10:00:00.000Z')
      writeFileSync(paths.logPath, `${JSON.stringify({ ts: '2026-12-30T00:00:00.000Z', kind: 'external-connection', detail: 'x pid=8 1.2.3.4:5->198.18.0.21:443', pid: 8 })}\n`, { mode: 0o600 })
      const second = archiveSystemOpenLog(paths.logPath, '2026-12-29T10:00:00.000Z')
      expect(second).toBe(join(paths.runDir, 'open-external-system-2026-12-29T10-00-00-000Z-2.jsonl'))
      expect(existsSync(first as string)).toBe(true)
      expect(existsSync(second as string)).toBe(true)
    } finally {
      rmSync(paths.root, { recursive: true, force: true })
    }
  })

  it('M2：失败证据先落盘——真开日志副本与脱敏 stderr 末尾都在证据目录，结果 JSON 可解析，hint 指向副本', () => {
    const paths = makeRunAndEvidence()
    try {
      const secret = 'pkgl-failure-stderr-secret'
      registerSecret(secret)
      writeFileSync(paths.stderrPath, `[1] booting...\n[2] got password ${secret} from keychain\n[3] renderer crashed\n`, { mode: 0o600 })
      const failure = writeFailureEvidence(failureEvidenceInput(paths))

      expect(failure.ok).toBe(false)
      expect(failure.code).toBe('BOOT_TIMEOUT')
      expect(failure.stderr_tail).toContain('renderer crashed')
      expect(failure.stderr_tail).not.toContain(secret)
      // hint 不再指向已删的 run/ 日志：副本落点补进 hint。
      expect(failure.hint).toContain('查看 run/client-stderr.log')
      expect(failure.hint).toContain(join(paths.evidenceDir, 'client-stderr-tail.log'))
      // 证据目录里有两份副本；副本同样脱敏。
      const logCopy = join(paths.evidenceDir, SYSTEM_OPEN_LOG_BASENAME)
      expect(existsSync(logCopy)).toBe(true)
      expect(readFileSync(logCopy, 'utf8')).toContain('/Applications/Safari.app')
      const stderrCopy = join(paths.evidenceDir, 'client-stderr-tail.log')
      expect(existsSync(stderrCopy)).toBe(true)
      const stderrCopyText = readFileSync(stderrCopy, 'utf8')
      expect(stderrCopyText).toContain('renderer crashed')
      expect(stderrCopyText).not.toContain(secret)
      // 结果 JSON 已先于收尾写进 resultPath（收尾清目录也丢不掉证据）。
      const onDisk = JSON.parse(readFileSync(paths.resultPath, 'utf8')) as PackagedLoginResult
      expect(onDisk.ok).toBe(false)
      expect(onDisk.teardown.detail).toBe('尚未收尾')
    } finally {
      rmSync(paths.root, { recursive: true, force: true })
    }
  })

  it('M2：没碰过实例（起进程前失败）不复制任何副本——run/ 还没建立，不造假证据', () => {
    const paths = makeRunAndEvidence()
    try {
      const untouched = writeFailureEvidence({ ...failureEvidenceInput(paths), touchedInstance: false })
      expect(untouched.stderr_tail).toBe('')
      expect(untouched.open_external_recorded).toBe(0)
      expect(untouched.open_external_real_opened).toBe(false)
      expect(existsSync(join(paths.evidenceDir, SYSTEM_OPEN_LOG_BASENAME))).toBe(false)
      expect(existsSync(join(paths.evidenceDir, 'client-stderr-tail.log'))).toBe(false)
    } finally {
      rmSync(paths.root, { recursive: true, force: true })
    }
  })
})

describe('finalizeFailureTeardown（M3/应修 3：失败路径走同一条端口闸收尾；--keep-running 不收尾）', () => {
  const baseInput = (overrides: Partial<FailureTeardownInput>): FailureTeardownInput => ({
    failure: {
      ok: false,
      code: 'BOOT_TIMEOUT',
      message: '60000ms 内调试端口未就绪',
      account_profile: 'enterprise',
      already_logged_in: false,
      guard: 'none',
      open_external_recorded: 0,
      open_external_real_opened: false,
      auto_update: autoUpdateEvidence({ config: null, pendingDirs: [], checkObserved: false }),
      candidate: { app_path: '/tmp/Polo AI.app', app_version: '0.119.0', build_exit_code: null, resolved_from: 'release-dist' },
      instance_dir: '',
      debug_port: 0,
      reused: false,
      client_pid: 0,
      screenshots: [],
      teardown: { attempted: false, ok: false, client_exited: false, port_closed: false, detail: '尚未收尾' },
      stderr_tail: '',
    },
    resultPath: '',
    instanceDir: '',
    ownerRecordPath: '/tmp/instance-1/run/packaged-login-owner.json',
    clientPid: 0,
    debugPort: 0,
    touchedInstance: false,
    spawnError: '',
    keepRunning: false,
    ...overrides,
  })

  it('起进程前失败：无需收尾，不动任何目录', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pkgl-m3a-'))
    try {
      const final = await finalizeFailureTeardown(baseInput({ touchedInstance: false, instanceDir: dir, resultPath: join(dir, 'r.json') }))
      expect(final.teardown).toEqual({ attempted: false, ok: true, client_exited: true, port_closed: true, detail: '失败发生在起进程之前，无需收尾' })
      expect(existsSync(dir)).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('应修 3：--keep-running 且客户端还活着 → 不停进程、不清 run/，报出 pid/端口/归属记录路径', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'pkgl-m3b-'))
    const runDir = join(dir, 'run')
    const ownerRecordPath = join(runDir, OWNER_RECORD_BASENAME)
    mkdirSync(runDir, { recursive: true, mode: 0o700 })
    writeFileSync(ownerRecordPath, '{}', { mode: 0o600 })
    const client = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
    try {
      const final = await finalizeFailureTeardown(baseInput({
        failure: {
          ...baseInput({}).failure,
          instance_dir: dir,
          debug_port: 9333,
          client_pid: client.pid ?? 0,
        },
        touchedInstance: true,
        instanceDir: dir,
        ownerRecordPath,
        clientPid: client.pid ?? 0,
        debugPort: 9333,
        keepRunning: true,
        resultPath: join(dir, 'r.json'),
      }))
      expect(final.teardown.attempted).toBe(false)
      expect(final.teardown.ok).toBe(true)
      expect(final.teardown.client_exited).toBe(false)
      expect(final.teardown.detail).toContain(`pid=${client.pid}`)
      expect(final.teardown.detail).toContain('端口=9333')
      expect(final.teardown.detail).toContain(ownerRecordPath)
      // 实例还在跑，run/ 与归属记录都留给下次复用。
      expect(client.killed).toBe(false)
      expect(existsSync(ownerRecordPath)).toBe(true)
      expect(existsSync(runDir)).toBe(true)
    } finally {
      try { process.kill(client.pid ?? 0, 'SIGKILL') } catch { /* 已退出 */ }
      client.unref()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('端口闸：客户端已退、端口没人听 → teardown ok 且只清 home/runtime/run；端口仍被占 → 不清目录（如实报失败）', async () => {
    const dirHeld = mkdtempSync(join(tmpdir(), 'pkgl-m3c-'))
    const server = await listenOnRandomPort()
    const heldPort = (server.address() as { port: number }).port
    try {
      // 端口仍被本测试进程占着：teardown 如实报失败，目录一律不动。
      const held = await finalizeFailureTeardown(baseInput({
        touchedInstance: true,
        instanceDir: dirHeld,
        clientPid: 0,
        debugPort: heldPort,
        spawnError: 'spawn 未返回 pid',
        resultPath: join(dirHeld, 'r.json'),
      }))
      expect(held.teardown.attempted).toBe(true)
      expect(held.teardown.ok).toBe(false)
      expect(held.teardown.detail.startsWith('失败路径：客户端没起来（spawn 未返回 pid）')).toBe(true)
      expect(existsSync(dirHeld)).toBe(true)
    } finally {
      server.close()
      rmSync(dirHeld, { recursive: true, force: true })
    }

    // 端口已关：收尾成功，只清 home/runtime/run（config、credentials、user-data 留作幂等重跑）。
    const dirClean = mkdtempSync(join(tmpdir(), 'pkgl-m3d-'))
    try {
      for (const name of ['home', 'runtime', 'run', 'user-data']) mkdirSync(join(dirClean, name), { recursive: true, mode: 0o700 })
      writeFileSync(join(dirClean, 'config.json'), '{}', { mode: 0o600 })
      writeFileSync(join(dirClean, 'credentials.json'), '{}', { mode: 0o600 })
      const client = spawn('/bin/sleep', ['30'], { stdio: 'ignore' })
      const pid = client.pid ?? 0
      process.kill(pid, 'SIGKILL')
      const final = await finalizeFailureTeardown(baseInput({
        touchedInstance: true,
        instanceDir: dirClean,
        clientPid: pid,
        debugPort: 0,
        resultPath: join(dirClean, 'r.json'),
      }))
      expect(final.teardown.attempted).toBe(true)
      expect(final.teardown.ok).toBe(true)
      expect(final.teardown.client_exited).toBe(true)
      expect(final.teardown.port_closed).toBe(true)
      expect(final.teardown.detail.startsWith('失败路径：')).toBe(true)
      for (const name of ['home', 'runtime', 'run']) expect(existsSync(join(dirClean, name))).toBe(false)
      expect(existsSync(join(dirClean, 'user-data'))).toBe(true)
      expect(existsSync(join(dirClean, 'config.json'))).toBe(true)
      expect(existsSync(join(dirClean, 'credentials.json'))).toBe(true)
      // 收尾结论覆盖回写进结果 JSON（M2：证据是完整的失败现场）。
      const onDisk = JSON.parse(readFileSync(join(dirClean, 'r.json'), 'utf8')) as PackagedLoginResult
      expect(onDisk.teardown.ok).toBe(true)
    } finally {
      rmSync(dirClean, { recursive: true, force: true })
    }
  })
})

describe('probeScreenWithRetry（PKGL-02 幂等探测：冷启动渲染窗口内有界重试）', () => {
  // 真机时序（run-2 PKGL-02 实测）：客户端冷启动后 React 要几百毫秒到几秒才渲染出落点，
  // 一次性 whichScreen 会把「已登录但还没渲染完」误判成未登录 → 走真 journey 分支
  // （already_logged_in 恒 false、缺 packaged-login-already-logged-in.png、白起一次验收浏览器）。
  // 这里注入 probe/sleep/now 只测决策循环，不连真 CDP。
  function fakeClock() {
    let t = 0
    return {
      now: () => t,
      sleep: async (ms: number) => { t += ms },
      elapsed: () => t,
    }
  }

  it('已登录但渲染未完：先 other 后 home → 命中 home，且没耗满预算', async () => {
    const seq: Array<'home' | 'space-select' | 'login-card' | 'other'> = ['other', 'other', 'home']
    const c = fakeClock()
    const screen = await probeScreenWithRetry(async () => seq.shift() ?? 'other', { budgetMs: 15000, intervalMs: 500, now: c.now, sleep: c.sleep })
    expect(screen).toBe('home')
    expect(seq).toEqual([])
    expect(c.elapsed()).toBe(1000)
  })

  it('probe 收到剩余预算：首轮是完整预算，之后按已耗时间递减（m3）', async () => {
    const c = fakeClock()
    const seen: number[] = []
    const screen = await probeScreenWithRetry(async (remainingMs) => {
      seen.push(remainingMs)
      return 'other'
    }, { budgetMs: 4000, intervalMs: 1000, now: c.now, sleep: c.sleep })
    expect(screen).toBeUndefined()
    expect(seen).toEqual([4000, 3000, 2000, 1000])
    expect(c.elapsed()).toBe(4000)
  })

  it('预算已用尽时不再发起下一轮 probe：deadline 在 probe 之前也查（m3）', async () => {
    let calls = 0
    const c = fakeClock()
    const screen = await probeScreenWithRetry(async () => {
      calls += 1
      return 'other'
    }, { budgetMs: 1000, intervalMs: 1000, now: c.now, sleep: c.sleep })
    expect(screen).toBeUndefined()
    // 旧实现只在 probe 之后查 deadline，同样的预算会跑 2 次（第 2 次已经在预算之外起步）。
    expect(calls).toBe(1)
    expect(c.elapsed()).toBe(1000)
  })

  it('首轮就 space-select：立即命中，零等待', async () => {
    const c = fakeClock()
    const screen = await probeScreenWithRetry(async () => 'space-select', { budgetMs: 15000, intervalMs: 500, now: c.now, sleep: c.sleep })
    expect(screen).toBe('space-select')
    expect(c.elapsed()).toBe(0)
  })

  it('登录卡已出现 = UI 已渲染完且未登录：立即返回 undefined，不等满预算', async () => {
    const c = fakeClock()
    const screen = await probeScreenWithRetry(async () => 'login-card', { budgetMs: 15000, intervalMs: 500, now: c.now, sleep: c.sleep })
    expect(screen).toBeUndefined()
    expect(c.elapsed()).toBe(0)
  })

  it('UI 一直没渲染出来：预算用尽按未登录处理，交给 journey 自己的等待与归因', async () => {
    const c = fakeClock()
    const screen = await probeScreenWithRetry(async () => 'other', { budgetMs: 1500, intervalMs: 500, now: c.now, sleep: c.sleep })
    expect(screen).toBeUndefined()
    expect(c.elapsed()).toBe(1500)
  })

  it('attach 失败（主窗口还没建）不算终局：异常按 other 继续，下一轮命中', async () => {
    let n = 0
    const c = fakeClock()
    const screen = await probeScreenWithRetry(async () => {
      n += 1
      if (n < 3) throw new Error('no target')
      return 'home'
    }, { budgetMs: 15000, intervalMs: 500, now: c.now, sleep: c.sleep })
    expect(screen).toBe('home')
    expect(n).toBe(3)
  })
})

describe('attributeAdminUnreachable / probeAdminReachable（PKGL-04b 网络归因）', () => {
  // run-2 实证：打包构建关闭 electron-log，§4 表依赖的 stderr
  // `desktopLoginInit failed: Failed to reach admin server` 不存在，admin 不可达时
  // 只报出不带上下文的 journey 码。这里在 journey 失败后主动探 admin origin 补归因。
  const unreachableFetch = (async () => { throw new Error('getaddrinfo ENOTFOUND') }) as unknown as typeof fetch
  const reachableFetch = (async () => new Response('', { status: 503 })) as unknown as typeof fetch
  /** journey 失败形状的固定桩（screenshots/stderrTail/open_external_recorded 带非默认值，钉住不丢字段）。 */
  const failingJourney = (code: string, message: string) => ({
    ok: false as const,
    scenario: 'approve' as const,
    code,
    message,
    screenshots: ['/tmp/pkgl-shot.png'] as string[],
    stderrTail: 'tail-line',
    open_external_recorded: 7,
  })

  it('probe：任何 HTTP 状态（含 5xx）都算可达，只有网络层抛错算不可达', async () => {
    expect(await probeAdminReachable('https://example.test', 1000, reachableFetch)).toBe(true)
    expect(await probeAdminReachable('https://example.test', 1000, unreachableFetch)).toBe(false)
  })

  it('probe：预算真的接到 fetch 的 signal 上——永不 resolve 的桩在 20ms 内得出不可达结论', async () => {
    // 桩永不自行 resolve，只在 signal 中止时 reject（真实 fetch 的行为）。实现若不把
    // AbortSignal.timeout 接进 fetch，这条会一直挂着，由外层 2s 守卫判失败而不是把整个
    // 套件挂死（复审复现过不接 signal 时无限挂）。
    const neverFetch = ((_origin: unknown, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })) as unknown as typeof fetch
    const verdict = await Promise.race([
      probeAdminReachable('https://example.test', 20, neverFetch).then((reachable) => `verdict:${reachable}`),
      sleep(2000).then(() => 'hung'),
    ])
    expect(verdict).toBe('verdict:false')
  }, 10000)

  it('候选集各码 + admin 不可达 → 改报 ADMIN_ORIGIN_UNREACHABLE（含 LOGIN_CARD_NOT_REACHED）', async () => {
    // LOGIN_CARD_NOT_REACHED 是幂等重跑实例带凭据、admin 不可达时启动事务 adminValidate
    // 失败、renderer 不进 onboarding 的报法（PKGL-04b 要关的形状，m1b）。
    for (const code of ['WAITING_BLOCK_MISSING', 'AUTHORIZE_URL_MISSING', 'LOGIN_TIMEOUT', 'LOGIN_CARD_NOT_REACHED']) {
      const attributed = await attributeAdminUnreachable(
        failingJourney(code, `点开始后拿不到 flow：${code}`),
        'https://staging-unreachable.poo587.invalid',
        unreachableFetch,
      )
      expect(attributed.code).toBe('ADMIN_ORIGIN_UNREACHABLE')
    }
  })

  it('PRE_LOGIN_FAILED 网络层失败（HTTP 0）纳入候选：不可达时改判（m1a）', async () => {
    // browser-login-real.ts 把浏览器侧 fetch 的网络层抛错映射成 status 0，message 是 `HTTP 0`。
    const attributed = await attributeAdminUnreachable(
      failingJourney('PRE_LOGIN_FAILED', '密码预登录失败：HTTP 0 Failed to fetch（账号 enterprise）'),
      'https://staging-unreachable.poo587.invalid',
      unreachableFetch,
    )
    expect(attributed.code).toBe('ADMIN_ORIGIN_UNREACHABLE')
    expect(attributed.message).toContain('不是凭据问题')
  })

  it('PRE_LOGIN_FAILED 的凭据/限流裁决绝不改判：401/403/429 即使 admin 探测不通也保留原码', async () => {
    for (const status of [401, 403, 429]) {
      const journey = failingJourney('PRE_LOGIN_FAILED', `密码预登录失败：HTTP ${status} invalid_credentials`)
      const attributed = await attributeAdminUnreachable(journey, 'https://staging-unreachable.poo587.invalid', unreachableFetch)
      expect(attributed).toEqual(journey)
    }
  })

  it('HTTP 0 的判定不误伤非零状态码（HTTP 0.9 / HTTP 01 不算网络层失败）', async () => {
    for (const message of ['密码预登录失败：HTTP 0.9', '密码预登录失败：HTTP 01']) {
      const journey = failingJourney('PRE_LOGIN_FAILED', message)
      const attributed = await attributeAdminUnreachable(journey, 'https://staging-unreachable.poo587.invalid', unreachableFetch)
      expect(attributed).toEqual(journey)
    }
  })

  it('改判返回值保留完整 journey 形状：screenshots/stderrTail/open_external_recorded 与原 message 不丢（M1）', async () => {
    const journey = failingJourney('WAITING_BLOCK_MISSING', '点开始后等待块没有出现')
    const attributed = await attributeAdminUnreachable(journey, 'https://staging-unreachable.poo587.invalid', unreachableFetch)
    expect(attributed.code).toBe('ADMIN_ORIGIN_UNREACHABLE')
    expect(attributed).toMatchObject({ screenshots: journey.screenshots, stderrTail: journey.stderrTail, open_external_recorded: journey.open_external_recorded, ok: false, scenario: 'approve' })
    expect(attributed.message).toContain(journey.message)
    expect(attributed.message).toContain('staging-unreachable.poo587.invalid')
    expect(attributed.hint).toContain('等 10 秒重跑')
    expect(attributed.hint).toContain('可达性')
  })

  it('m4：探测抛错的错误类别进归因 message，证书类不再一律写成 DNS/连接失败', async () => {
    const tlsFetch = (async () => {
      const error = new TypeError('fetch failed')
      ;(error as { cause?: unknown }).cause = Object.assign(new Error('self-signed certificate in certificate chain'), { code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' })
      throw error
    }) as unknown as typeof fetch
    const attributed = await attributeAdminUnreachable(
      failingJourney('WAITING_BLOCK_MISSING', '点开始后等待块没有出现'),
      'https://staging-unreachable.poo587.invalid',
      tlsFetch,
    )
    expect(attributed.code).toBe('ADMIN_ORIGIN_UNREACHABLE')
    expect(attributed.message).toContain('UNABLE_TO_VERIFY_LEAF_SIGNATURE')
    expect(attributed.hint).toContain('证书')
  })

  it('admin 可达 → 保留 journey 原码原文案（不把产品/时序问题误报成网络）', async () => {
    const journey = failingJourney('WAITING_BLOCK_MISSING', '点开始后等待块没有出现')
    const attributed = await attributeAdminUnreachable(journey, 'https://staging.admin.z-h-ai.com', reachableFetch)
    expect(attributed).toEqual(journey)
  })

  it('admin 可达时 PRE_LOGIN_FAILED HTTP 0 同样保留原码：可达性优先于形状', async () => {
    const journey = failingJourney('PRE_LOGIN_FAILED', '密码预登录失败：HTTP 0 Failed to fetch（账号 enterprise）')
    const attributed = await attributeAdminUnreachable(journey, 'https://staging.admin.z-h-ai.com', reachableFetch)
    expect(attributed).toEqual(journey)
  })
})

describe('attributeAccountsFileHint（PKGL-04a：--accounts-file 时 hint 指向实际档案）', () => {
  const journey = { ok: false as const, scenario: 'approve' as const, code: 'PRE_LOGIN_FAILED', message: '密码预登录失败：HTTP 401 invalid_credentials', screenshots: [] as string[], stderrTail: '', open_external_recorded: 0, hint: '核对 ~/.polo-acceptance/accounts.json 里该档案的密码与账号状态；429 是限流（等一分钟再试）。' }

  it('用了 --accounts-file：hint 指向实际档案文件，不再误导去查缺省档案', () => {
    const attributed = attributeAccountsFileHint(journey, '/Users/me/.polo-acceptance/accounts.wrong.json')
    expect(attributed.code).toBe('PRE_LOGIN_FAILED')
    expect(attributed.hint).toContain('/Users/me/.polo-acceptance/accounts.wrong.json')
    expect(attributed.hint).not.toContain('~/.polo-acceptance/accounts.json')
    expect(attributed.hint).toContain('429')
  })

  it('没用 --accounts-file / 非凭据类失败：journey 原样透传', () => {
    expect(attributeAccountsFileHint(journey, undefined)).toEqual(journey)
    const network = { ...journey, code: 'ADMIN_ORIGIN_UNREACHABLE' }
    expect(attributeAccountsFileHint(network, '/tmp/x.json')).toEqual(network)
  })

  it('相对路径 --accounts-file（M3）：缺省 hint 含 accounts.json 这个子串，仍必须替换', () => {
    // M3 的漏洞形状：缺省 hint 是「核对 ~/.polo-acceptance/accounts.json 里…」，相对路径
    // `accounts.json` / `.polo-acceptance/accounts.json` 都是它的子串——带「已含该路径就跳过」
    // 守卫时恰好在要修的场景上跳过替换。
    for (const file of ['accounts.json', '.polo-acceptance/accounts.json']) {
      const attributed = attributeAccountsFileHint(journey, file)
      expect(attributed.hint).toContain(`--accounts-file 指向的 ${file}`)
      expect(attributed.hint).not.toContain('~/.polo-acceptance/accounts.json')
      expect(attributed.code).toBe('PRE_LOGIN_FAILED')
    }
  })
})
