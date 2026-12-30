// POO-587：packaged-login.ts 纯函数的形状钉与失败路径——.app 解析（含 DMG 拒绝）、
// CLI 用法、实例归属判定（他方实例不碰）、系统侧真开差分、自动更新证据、收尾目标、
// 账号档案失败路径与秘密脱敏、结果 JSON 字段集。
// 不起打包实例、不开浏览器：只测工具用来决策的纯函数（真机链路由 PKGL-01..04 覆盖）。
// 运行：bun test apps/electron/e2e/live-admin/packaged-login.test.ts

import { describe, expect, it } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

import { redactSecrets, registerSecret } from './cdp.ts'
import { loadAccountProfile, LiveAdminError } from './launch.ts'
import {
  APP_BASENAME,
  APP_BINARY_RELATIVE,
  autoUpdateEvidence,
  decideExistingInstance,
  diffSystemOpenEvents,
  existingInstanceFailure,
  instanceUserDataPath,
  isBrowserProcessCommand,
  isDmgMountedPath,
  OWNER_RECORD_BASENAME,
  PACKAGED_ADMIN_URL_DEFAULT,
  PACKAGED_INSTANCE_ROOT_DEFAULT,
  parseLsofConnectionRows,
  parsePackagedLoginArgs,
  parseProcessRow,
  rebuildableCleanupTargets,
  resolvePackagedApp,
  readAppBundleVersion,
  SYSTEM_OPEN_LOG_BASENAME,
  teardownVerdict,
  UPDATE_HOST,
  updatePendingDirs,
  type ConnectionRow,
  type OwnerRecord,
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

const snapshot = (processes: ProcessRow[], connections: string[]): SystemOpenSnapshot => ({ processes, connections, takenAt: '2026-12-30T00:00:00.000Z' })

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
    pid: process.pid,
    port: 9222,
    command: `${binaryPath} --remote-debugging-port=9222`,
    started_at: '2026-12-30T00:00:00.000Z',
    task: 'POO-587',
    worktree: '/Users/x/worktree',
    ...patch,
  })
  const detail = { instance: 7, recordFound: true, liveCount: 1, ownerRecordPath: '/tmp/o.json', userDataPath: instanceUserDataPath(7) }

  it('本工具记录、进程存活且命令行以当前候选包二进制开头 → reuse（不重启，端口取记录里的）', () => {
    expect(decideExistingInstance({ record: record(), binaryPath, liveInstanceProcesses: [] })).toBe('reuse')
    expect(decideExistingInstance({ record: record({ port: 9342 }), binaryPath, liveInstanceProcesses: [] })).toBe('reuse')
    expect(existingInstanceFailure('reuse', detail)).toBeNull()
  })

  it('记录进程已退出 / 记录缺失 / 记录损坏 → stale（可以重新起，覆盖记录）', () => {
    expect(decideExistingInstance({ record: record({ pid: 999_999_999 }), binaryPath, liveInstanceProcesses: [] })).toBe('stale')
    expect(decideExistingInstance({ record: null, binaryPath, liveInstanceProcesses: [] })).toBe('stale')
    expect(decideExistingInstance({ record: record({ command: '不是命令行' }), binaryPath, liveInstanceProcesses: [] })).toBe('stale')
    expect(decideExistingInstance({ record: record({ pid: 0 }), binaryPath, liveInstanceProcesses: [] })).toBe('stale')
    expect(existingInstanceFailure('stale', detail)).toBeNull()
  })

  it('记录换了候选包（--app 指向另一个 .app）且无存活进程 → stale，不当成本工具实例复用', () => {
    expect(
      decideExistingInstance({
        record: record({ command: '/Applications/Polo AI.app/Contents/MacOS/Polo AI --remote-debugging-port=9222' }),
        binaryPath,
        liveInstanceProcesses: [],
      }),
    ).toBe('stale')
  })

  it('记录缺失/不匹配但实例 userData 有存活进程 → foreign，映射 INSTANCE_ALREADY_RUNNING（绝不碰）', () => {
    const live: ProcessRow[] = [{ pid: 40301, command: `.../Electron Helper (Renderer) --type=renderer --user-data-dir=${instanceUserDataPath(7)} ...` }]
    expect(decideExistingInstance({ record: null, binaryPath, liveInstanceProcesses: live })).toBe('foreign')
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

  it('验收浏览器（Chrome for Testing）与只提到浏览器名字的 shell 行不算系统浏览器（不误报）', () => {
    expect(isBrowserProcessCommand(chromeForTestingRow(3).command)).toBe(false)
    expect(isBrowserProcessCommand(shellMentioningChromeRow(4).command)).toBe(false)
    expect(isBrowserProcessCommand('')).toBe(false)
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

  it('零差分（浏览器常驻、连接没变）→ 空数组：真开未发生', () => {
    const baseline = snapshot([safariRow(100)], [connection(900)])
    const current = snapshot([safariRow(100)], [connection(900)])
    expect(diffSystemOpenEvents({ baseline, current, appPids: [1] })).toEqual([])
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
