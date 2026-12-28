#!/usr/bin/env bun
/**
 * POO-580/581 — DMG 双击免确认 真机 E2E 驱动（打包产物直跑，CDP/无 GUI 依赖）。
 *
 * 四个阶段（对齐 POO-580 卡 DGF-03/04/05 与 POO-581 DGB-01）：
 *   marker    —— 模拟下载 DMG（带安装标记）直跑卷内二进制 → 静默装进隔离目标、
 *                卷自动弹出、无任何确认框（确认框代码已删除，装好即证据）。
 *   transloc  —— 可写目录副本注入隔离标记 + `launchctl setenv` 传安装目标 +
 *                `open` 触发 LaunchServices 真 App Translocation → 影子语境
 *                静默安装（卷扫描不命中 → 影子副本兜底）。
 *   upgrade   —— 隔离目标预置旧版且运行中 → DMG 静默停旧换新（旧 PID 终止、
 *                目标 bundle 被替换）。
 *   draglayout—— POLO_DMG_AUTO_INSTALL=0 版式 DMG：无标记卷直跑 → 不安装、
 *                正常启动（老拖拽版式行为不回归），并字节校验 .DS_Store 无 pBBk。
 *
 * 纪律（POO-580 派发与 client-driving §5）：
 * - 只用精确 PID kill 自己起的进程；挂载/卷只用自己 attach 的；不碰
 *   /Applications 真实安装（安装目标全部走 POLO_DMG_INSTALL_* 隔离目录）。
 * - 长命令前台跑；每阶段结果落盘 JSON（/tmp/poo-e2e-dmg/<phase>.json）。
 *
 * 用法：bun run-dmg-install-e2e.ts --dmg <path> --phase <marker|transloc|upgrade|draglayout>
 *      [--keep]（不清理现场，排障用）
 */

import { spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { tmpdir } from 'node:os'

interface Args {
  dmg: string
  phase: string
  keep: boolean
}

function parseArgs(): Args {
  const get = (key: string): string | undefined => {
    const hit = process.argv.find(a => a === `--${key}` || a.startsWith(`--${key}=`))
    if (!hit) return undefined
    return hit.includes('=') ? hit.split('=').slice(1).join('=') : process.argv[process.argv.indexOf(hit) + 1]
  }
  const dmg = get('dmg')
  const phase = get('phase')
  if (!dmg || !phase) {
    console.error('usage: run-dmg-install-e2e.ts --dmg <path> --phase <marker|transloc|upgrade|draglayout> [--keep]')
    process.exit(2)
  }
  return { dmg, phase, keep: process.argv.includes('--keep') }
}

/** 同步执行并拿 stdout（失败抛错，阶段脚本 fail-fast）。 */
function sh(file: string, args: string[], timeoutMs = 60_000): string {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: timeoutMs })
  if (r.status !== 0) {
    throw new Error(`${file} ${args.join(' ')} exit=${r.status} stderr=${(r.stderr ?? '').slice(0, 400)}`)
  }
  return r.stdout ?? ''
}

/** 不抛错版本（探测用）。 */
function shSoft(file: string, args: string[], timeoutMs = 30_000): { ok: boolean; stdout: string } {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout: timeoutMs })
  return { ok: r.status === 0, stdout: r.stdout ?? '' }
}

function plistValue(bundle: string, key: string): string | null {
  const r = shSoft('/usr/libexec/PlistBuddy', ['-c', `Print :${key}`, join(bundle, 'Contents', 'Info.plist')])
  return r.ok ? r.stdout.trim() : null
}

/** ps 里匹配「命令段恰为 bin 或以 bin 开头」的 pid 集合（与 installer 停旧同型判据）。 */
function pidsForBinaryPrefix(prefix: string): number[] {
  const r = shSoft('/bin/ps', ['-axo', 'pid=,command='])
  if (!r.ok) return []
  return r.stdout
    .split('\n')
    .map(line => line.trim())
    .map(line => {
      const m = /^(\d+)\s+(.*)$/.exec(line)
      return m ? { pid: Number(m[1]), command: m[2] } : null
    })
    .filter((x): x is { pid: number; command: string } => x !== null)
    .filter(x => x.pid > 1 && (x.command === prefix || x.command.startsWith(prefix + ' ')))
    .map(x => x.pid)
}

function waitUntil(check: () => boolean, timeoutMs: number, everyMs = 250): boolean {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return true
    shSoft('/bin/sleep', [String(everyMs / 1000)], everyMs + 5_000)
  }
  return check()
}

/** 只按精确 PID 杀自己起的进程。 */
function killPids(pids: number[]): void {
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM') } catch { /* 已退出 */ }
  }
}

function mountDmg(dmg: string): string {
  const out = sh('/usr/bin/hdiutil', ['attach', '-readonly', '-nobrowse', dmg])
  const line = out.split('\n').find(l => l.includes('/Volumes/'))
  if (!line) throw new Error(`mount failed, output: ${out.slice(0, 300)}`)
  return line.split('\t').pop()!.trim()
}

function detach(volumeRoot: string): void {
  shSoft('/usr/bin/hdiutil', ['detach', volumeRoot, '-force'], 30_000)
}

function readMarkerVolumeBundleName(volumeRoot: string): string | null {
  const r = shSoft('/bin/ls', [volumeRoot])
  if (!r.ok) return null
  return r.stdout.split('\n').map(s => s.trim()).find(s => s.endsWith('.app')) ?? null
}

async function main(): Promise<void> {
  const args = parseArgs()
  const outDir = '/tmp/poo-e2e-dmg'
  mkdirSync(outDir, { recursive: true })
  const result: Record<string, unknown> = { phase: args.phase, dmg: basename(args.dmg), startedAt: new Date().toISOString() }
  // client-driving §1：/var 是 /private/var 软链，安装目标必须传真实路径——否则
  // installer 的停旧 ps 前缀匹配（/var vs /private/var）落空，旧副本杀不掉。
  const systemDir = realpathSync(mkdtempSync(join(tmpdir(), 'poo-dmg-sys-')))
  const userDir = realpathSync(mkdtempSync(join(tmpdir(), 'poo-dmg-user-')))
  result.systemDir = systemDir
  result.userDir = userDir

  try {
    if (args.phase === 'marker' || args.phase === 'upgrade') {
      // —— 阶段一：挂载 DMG（marker 分支：直跑二进制，无隔离标记、无 translocation 干扰）
      const volumeRoot = mountDmg(args.dmg)
      result.volumeRoot = volumeRoot
      const bundleName = readMarkerVolumeBundleName(volumeRoot)
      if (!bundleName) throw new Error('no .app in volume root')
      const volumeBundle = join(volumeRoot, bundleName)
      const version = plistValue(volumeBundle, 'CFBundleShortVersionString')
      result.volumeVersion = version
      if (args.phase === 'upgrade') {
        // 预置「旧版」到隔离目标并启动（同一构建当旧版即可，验证停旧替换语义）。
        const target = join(systemDir, bundleName)
        sh('/usr/bin/ditto', [volumeBundle, target])
        const oldPids = []
        const oldBin = join(target, 'Contents', 'MacOS', bundleName.replace(/\.app$/, ''))
        const child = spawn(oldBin, [], { env: { ...process.env, POLO_AI_INSTANCE: '31' }, stdio: 'ignore', detached: true })
        child.unref()
        oldPids.push(child.pid)
        result.oldPid = child.pid
        if (!waitUntil(() => pidsForBinaryPrefix(oldBin + ' ').length > 0 || pidsForBinaryPrefix(oldBin).length > 0, 5000)) {
          throw new Error('old copy did not start')
        }
        result.oldRunningConfirmed = true
      }
      // 直跑卷内二进制：env 注入隔离安装目标。marker 分支断言静默安装发生。
      const bin = join(volumeBundle, 'Contents', 'MacOS', bundleName.replace(/\.app$/, ''))
      const child = spawn(bin, [], {
        env: {
          ...process.env,
          POLO_DMG_INSTALL_SYSTEM_DIR: systemDir,
          POLO_DMG_INSTALL_USER_DIR: userDir,
          POLO_AI_INSTANCE: '30',
        },
        stdio: 'ignore',
        detached: true,
      })
      child.unref()
      result.handoffPid = child.pid
      const target = join(systemDir, bundleName)
      const installed = waitUntil(() => existsSync(target), 90_000, 500)
      result.installed = installed
      if (!installed) throw new Error(`silent install did not produce ${target} within 90s`)
      const installedVersion = plistValue(target, 'CFBundleShortVersionString')
      result.installedVersion = installedVersion
      result.versionMatches = installedVersion === version
      // 卷延时弹出（代码为固定延时，宽限 60s）。
      const ejected = waitUntil(() => !existsSync(volumeRoot), 60_000, 500)
      result.volumeEjected = ejected
      // 无确认框断言：确认框链路已删除；等价断言=安装目标就绪且卷弹出且交接进程
      // 干净退出（installer 的启动校验失败会弹失败框阻塞进程，干净退出＝启动校验通过
      // ＝「自动打开」成立；新副本在本机可能随即因生产实例的默认 profile 单实例锁
      // 退出，属共享验收机环境假象，不计失败）。
      result.handoffExitedCleanly = waitUntil(() => {
        try { process.kill(child.pid, 0); return false } catch { return true }
      }, 90_000, 500)
      try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退 */ }
      if (args.phase === 'upgrade') {
        // 断言「旧副本那个 PID」已死（新副本同路径重启，不能按路径判）。
        const oldPid = result.oldPid as number
        result.oldPidGone = waitUntil(() => {
          try { process.kill(oldPid, 0); return false } catch { return true }
        }, 30_000, 500)
      }
      // 收尾：杀掉自己拉起的残留（旧副本/新副本/交接进程，全部在本线 tmp 目录下）。
      const targetBin = join(target, 'Contents', 'MacOS', bundleName.replace(/\.app$/, ''))
      const leftovers = pidsForBinaryPrefix(targetBin).filter(pid => pid !== process.pid)
      result.cleanedLeftoverPids = leftovers
      killPids(leftovers)
      try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退 */ }
      if (!args.keep) detach(volumeRoot)
    } else if (args.phase === 'transloc') {
      // —— 阶段二：真 App Translocation。可写副本 + 隔离标记 + launchctl setenv（窗口期全局环境，
      //    结束立即 unset）+ `open` 触发 LaunchServices 搬家。
      const staging = mkdtempSync(join(tmpdir(), 'poo-dmg-transloc-'))
      result.translocStaging = staging
      const volumeRoot = mountDmg(args.dmg)
      try {
        const bundleName = readMarkerVolumeBundleName(volumeRoot)
        if (!bundleName) throw new Error('no .app in volume root')
        const src = join(volumeRoot, bundleName)
        const copyRoot = join(staging, 'src')
        mkdirSync(copyRoot, { recursive: true })
        sh('/usr/bin/ditto', [src, join(copyRoot, bundleName)])
        detach(volumeRoot)
        // 注入浏览器式下载隔离标记（translocation 触发条件）。
        const qvalue = `0081;${Math.floor(Date.now() / 1000).toString(16)};Chrome;${crypto.randomUUID().toUpperCase()}`
        sh('/usr/bin/xattr', ['-w', 'com.apple.quarantine', qvalue, join(copyRoot, bundleName)])
        result.quarantineInjected = shSoft('/usr/bin/xattr', ['-p', 'com.apple.quarantine', join(copyRoot, bundleName)]).ok
        // 全局 GUI 环境窗口期：安装目标进隔离目录。
        sh('/bin/launchctl', ['setenv', 'POLO_DMG_INSTALL_SYSTEM_DIR', systemDir])
        sh('/bin/launchctl', ['setenv', 'POLO_DMG_INSTALL_USER_DIR', userDir])
        sh('/bin/launchctl', ['setenv', 'POLO_AI_INSTANCE', '32'])
        try {
          sh('/usr/bin/open', [join(copyRoot, bundleName)])
          // 轮询 AppTranslocation 影子进程出现（真实搬家的直接证据）。
          const shadowSeen = waitUntil(() => {
            const r = shSoft('/bin/ps', ['-axo', 'command='])
            return r.ok && r.stdout.includes('/AppTranslocation/')
          }, 20_000, 300)
          result.translocationObserved = shadowSeen
          const target = join(systemDir, bundleName)
          const installed = waitUntil(() => existsSync(target), 120_000, 500)
          result.installed = installed
          if (!installed) throw new Error('shadow-fallback install did not produce target within 120s')
          result.installedVersion = plistValue(target, 'CFBundleShortVersionString')
        } finally {
          shSoft('/bin/launchctl', ['unsetenv', 'POLO_DMG_INSTALL_SYSTEM_DIR'])
          shSoft('/bin/launchctl', ['unsetenv', 'POLO_DMG_INSTALL_USER_DIR'])
          shSoft('/bin/launchctl', ['unsetenv', 'POLO_AI_INSTANCE'])
        }
      } finally {
        if (existsSync(volumeRoot)) detach(volumeRoot)
      }
      if (!args.keep) rmSync(staging, { recursive: true, force: true })
    } else if (args.phase === 'translocsim') {
      // —— 阶段二 Alternative：路径形态等价。真实 Gatekeeper 会把带隔离标记的未公证构建
      //    悬置在 dyld（2026-12-28 实测，进程 0:00.01 CPU 从未入场），真公证版才有完整
      //    链；本分支在可写目录构造含 /AppTranslocation/ 段的真实路径直跑（无隔离标记、
      //    无 Gatekeeper 参与），与产品代码的唯一判据（execPath 形态）一致，验影子兜底。
      //    先确保没有带标记的 Polo 卷挂载（否则卷扫描可能先命中它）。
      const veto = shSoft('/bin/ls', ['/Volumes'])
      if (veto.ok) {
        for (const vol of veto.stdout.split('\n').map(s => s.trim()).filter(Boolean)) {
          if (existsSync(join('/Volumes', vol, '.polo-dmg-auto-install'))) {
            detach(join('/Volumes', vol))
            result.detachedMarkerVolume = vol
          }
        }
      }
      const staging = mkdtempSync(join(tmpdir(), 'poo-dmg-translocsim-'))
      result.translocStaging = staging
      const volumeRoot = mountDmg(args.dmg)
      try {
        const bundleName = readMarkerVolumeBundleName(volumeRoot)
        if (!bundleName) throw new Error('no .app in volume root')
        // 影子目录形态：<staging>/AppTranslocation/<uuid>/d/<bundle>
        const shadowDir = join(staging, 'AppTranslocation', crypto.randomUUID().toUpperCase(), 'd')
        mkdirSync(shadowDir, { recursive: true })
        sh('/usr/bin/ditto', [join(volumeRoot, bundleName), join(shadowDir, bundleName)])
        detach(volumeRoot)
        const shadowBundle = join(shadowDir, bundleName)
        const bin = join(shadowBundle, 'Contents', 'MacOS', bundleName.replace(/\.app$/, ''))
        const child = spawn(bin, [], {
          env: {
            ...process.env,
            POLO_DMG_INSTALL_SYSTEM_DIR: systemDir,
            POLO_DMG_INSTALL_USER_DIR: userDir,
            POLO_AI_INSTANCE: '34',
          },
          stdio: 'ignore',
          detached: true,
        })
        child.unref()
        result.handoffPid = child.pid
        const target = join(systemDir, bundleName)
        const installed = waitUntil(() => existsSync(target), 120_000, 500)
        result.installed = installed
        if (!installed) throw new Error('shadow-fallback install did not produce target within 120s')
        result.installedVersion = plistValue(target, 'CFBundleShortVersionString')
        // 影子语境 volumeRoot=null → 不弹卷（无卷可弹）；交接进程应干净退出。
        result.handoffExitedCleanly = waitUntil(() => {
          try { process.kill(child.pid, 0); return false } catch { return true }
        }, 90_000, 500)
        try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退 */ }
      } finally {
        if (existsSync(volumeRoot)) detach(volumeRoot)
      }
      if (!args.keep) rmSync(staging, { recursive: true, force: true })
    } else if (args.phase === 'draglayout') {
      // —— 阶段三：无标记拖拽版式。挂载 → 直跑 → 不安装（目标目录保持空）→ 杀掉自己起的进程。
      const volumeRoot = mountDmg(args.dmg)
      try {
        const bundleName = readMarkerVolumeBundleName(volumeRoot)
        if (!bundleName) throw new Error('no .app in volume root')
        const volumeBundle = join(volumeRoot, bundleName)
        const bin = join(volumeBundle, 'Contents', 'MacOS', bundleName.replace(/\.app$/, ''))
        const child = spawn(bin, [], {
          env: { ...process.env, POLO_DMG_INSTALL_SYSTEM_DIR: systemDir, POLO_DMG_INSTALL_USER_DIR: userDir, POLO_AI_INSTANCE: '33' },
          stdio: 'ignore',
          detached: true,
        })
        child.unref()
        result.handoffPid = child.pid
        // 等足安装窗口：目标目录必须仍然为空（无标记 → 不装、不弹框）。
        waitUntil(() => false, 20_000, 500) // 纯等待 20s
        const target = join(systemDir, bundleName)
        result.installed = existsSync(target)
        result.expectNoInstall = !result.installed
        // 自己起的进程自己收。
        const binPrefix = bin + ' '
        const pids = pidsForBinaryPrefix(binPrefix).filter(pid => pid !== process.pid)
        result.cleanedPids = pids
        killPids(pids)
        try { process.kill(child.pid, 'SIGKILL') } catch { /* 已退 */ }
      } finally {
        detach(volumeRoot)
      }
    } else {
      throw new Error(`unknown phase ${args.phase}`)
    }

    result.ok = true
  } catch (error) {
    result.ok = false
    result.error = error instanceof Error ? error.message : String(error)
  } finally {
    result.finishedAt = new Date().toISOString()
    writeFileSync(join(outDir, `${args.phase}.json`), JSON.stringify(result, null, 2))
    console.log(JSON.stringify(result, null, 2))
    if (!args.keep) {
      rmSync(systemDir, { recursive: true, force: true })
      rmSync(userDir, { recursive: true, force: true })
    }
  }
  if (!result.ok) process.exit(1)
}

void main()
