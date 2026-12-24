#!/usr/bin/env bun

// POO-492 (S3 门禁侧): list/remove release volumes on the updates server that
// the online version has already superseded. A release volume is one version
// directory under `electron/releases/` on the releases volume
// (`/data/releases/electron/releases/<version>`, the layout
// polo-release-pull.ts and publish-electron-release.ts write).
//
// 判定 (POO-492 review P1-6): a volume whose version is LOWER than the online
// version is superseded. The online version itself is never a candidate
// (equal is not lower), and anything that is not a strict SemVer directory
// (the `latest` symlink, `.incoming` staging, stray files) is ignored, never
// touched. On top of that, the publisher's protection set
// (publish-electron-release.ts protectedReleaseVersions) is authoritative:
// the version `electron/latest` points at and every rollback marker's
// previousTarget are force-kept, however many they are.
//
// --online-version is the ONLINE version (what electron/latest points at,
// i.e. the preflight predecessor), NOT the in-flight version of the release
// being published — the two words are different on purpose. The server-mode
// run reads electron/latest and REFUSES (exit non-zero) when it disagrees
// with --online-version; passing the in-flight version by mistake cannot
// silently judge anything.
//
// Safety rails:
//   - default is dry-run: it only lists what WOULD be removed, deleting
//     nothing. `--apply` must be passed explicitly to delete.
//   - `--keep-previous N` (default 1) keeps the N most recent superseded
//     volumes as rollback slots: the publisher's rollback path
//     (publish-electron-release rollback, driven by the workflow's
//     updates-rollback-failed compensation and re-verified by
//     electron-rollback.yml's feed check) repoints `electron/latest` at a
//     rollback marker's exact previousTarget, so those volumes are not safe
//     to delete. `--keep-previous 0` removes every superseded volume the
//     protection set does not claim.
//   - `--resolve-online` reads the online version from the server's
//     electron/latest contract itself (what disk_clean_safe_cmd uses), so no
//     caller has to thread the version through.
//   - the online version must be available and consistent; anything else
//     refuses to judge (读不到就停、不猜).
//
// Transport: by default the enumeration and the deletions run on the updates
// server through scripts/updates-server-exec.sh (the sole SSH path). A
// missing remote directory is exit 3 from the remote shell snippet and is a
// refusal here (对齐「读不到就停」), never an empty listing. With
// `--mode local` the same logic runs against a local directory — the tests
// use that against throwaway fixtures, and nothing else changes.
//
// Every judgement and every deletion prints one AUDIT line, so the run log is
// its own record of what the cleaner decided and did. The audit label 线上
// always means the online version; an in-flight version never appears here.

import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { lt } from 'semver'
import { isStrictSemver } from './strict-semver'

export const DEFAULT_RELEASES_DIR = '/data/releases'
export const DEFAULT_KEEP_PREVIOUS = 1

export type VolumeMode = 'server' | 'local'

export interface VolumeEntry {
  /** Directory entry name under electron/releases (the version, e.g. 0.91.0). */
  name: string
  /** true when the entry is a directory (or symlink to one) on the volume. */
  isDir: boolean
}

export type Disposition =
  | { action: 'remove'; version: string }
  | { action: 'keep-rollback'; version: string }
  | { action: 'keep-protected'; version: string }
  | { action: 'keep-current'; version: string }
  | { action: 'ignore'; version: undefined; name: string }

export interface DiskPlanInput {
  entries: VolumeEntry[]
  /** Online version (what electron/latest points at), with or without the leading v. */
  onlineVersion: string
  keepPrevious: number
  /**
   * Publisher protection set (latest contract version + rollback markers'
   * previousTargets): superseded versions in here are force-kept.
   */
  protectedVersions?: string[]
}

export interface DiskPlan {
  candidates: string[]
  rollbackKeepers: string[]
  /** Superseded versions the publisher protects (latest / marker previousTargets). */
  protectedKeepers: string[]
  /** Version directories at or above the online version: never touched. */
  current: string[]
  ignored: string[]
}

export type AuditAction =
  | 'would-remove'
  | 'removed'
  | 'keep-rollback'
  | 'keep-protected'
  | 'keep-current'
  | 'ignore'

export function auditLine(action: AuditAction, subject: string, onlineVersion: string): string {
  const stamp = new Date().toISOString()
  return `AUDIT ${stamp} ${action} ${subject} (线上 v${onlineVersion})`
}

/** A rollback/confirmed/compensated marker file on the electron root. */
export interface MarkerEntry {
  name: string
  content: string
}

/**
 * Pure parse of the publisher's protection semantics for one marker
 * (publish-electron-release.ts ROLLBACK_MARKER_PATTERN + previousTarget):
 * returns the previousTarget version, '' when the marker legitimately has
 * none (previousTarget: null), or undefined when the marker is malformed.
 */
export function markerPreviousTarget(marker: MarkerEntry): string | undefined {
  if (marker.name.startsWith('.compensated-history-')) return '' // history archive, not a live marker
  const match = marker.name.match(/^\.(?:rollback|confirmed|compensated)-(.+)\.json$/)
  if (!match || !isStrictSemver(match[1]!)) return undefined
  let parsed: { previousTarget?: unknown }
  try {
    parsed = JSON.parse(marker.content) as { previousTarget?: unknown }
  } catch {
    return undefined
  }
  if (parsed.previousTarget === null) return ''
  if (typeof parsed.previousTarget !== 'string') return undefined
  const version = parsed.previousTarget.match(/^releases\/(.+)$/)?.[1]
  if (version === undefined || !isStrictSemver(version)) return undefined
  return version
}

/**
 * Pure parse of a `MARKER <name>\n<content>` listing from the server snippet.
 * An unreadable marker (MARKER-UNREADABLE) keeps empty content — which
 * markerPreviousTarget reports as malformed, protecting everything (the
 * publisher's own fail-closed behaviour).
 */
export function parseServerMarkers(output: string): MarkerEntry[] {
  const markers: MarkerEntry[] = []
  let current: MarkerEntry | undefined
  for (const rawLine of output.split('\n')) {
    const line = rawLine.trim()
    if (line.startsWith('MARKER ')) {
      current = { name: line.slice('MARKER '.length).trim(), content: '' }
      markers.push(current)
    } else if (line === 'MARKER-UNREADABLE') {
      if (current) current.content = ''
    } else if (line !== '' && current) {
      current.content = current.content === '' ? line : `${current.content}\n${line}`
    }
  }
  return markers
}

/**
 * Publisher protection set from the markers alone: the previousTarget
 * versions, or the whole candidate list when any marker is malformed (fail
 * closed, same as publish-electron-release.ts cleanOldReleases).
 */
export function protectedVersionsFromMarkers(
  markers: MarkerEntry[],
  candidates: string[],
): string[] {
  const versions = new Set<string>()
  for (const marker of markers) {
    const version = markerPreviousTarget(marker)
    if (version === undefined) return [...candidates]
    if (version !== '') versions.add(version)
  }
  return [...versions]
}

/**
 * Pure judgement: which volumes are superseded, which are kept for rollback,
 * which the publisher's protection set force-keeps, which are ignored.
 * Versions compare with SemVer; a volume at or above the online version is
 * never a candidate; protected versions never become candidates; non-version
 * entries are ignored.
 */
export function planDiskClean(input: DiskPlanInput): DiskPlan {
  const online = input.onlineVersion.startsWith('v') ? input.onlineVersion.slice(1) : input.onlineVersion
  if (!isStrictSemver(online)) {
    throw new Error(`线上版本不是严格 SemVer：${input.onlineVersion}`)
  }
  const protectedSet = new Set(
    (input.protectedVersions ?? []).map((version) => (version.startsWith('v') ? version.slice(1) : version)),
  )
  const superseded: string[] = []
  const current: string[] = []
  const ignored: string[] = []
  for (const entry of input.entries) {
    if (!entry.isDir || !isStrictSemver(entry.name)) {
      ignored.push(entry.name)
      continue
    }
    if (lt(entry.name, online)) superseded.push(entry.name)
    else current.push(entry.name)
  }
  // Most recent superseded versions first.
  const byVersionDesc = (a: string, b: string) => (lt(a, b) ? 1 : -1)
  superseded.sort(byVersionDesc)
  const protectedKeepers: string[] = []
  const rollbackKeepers: string[] = []
  const candidates: string[] = []
  for (const version of superseded) {
    if (protectedSet.has(version)) {
      protectedKeepers.push(version)
    } else if (rollbackKeepers.length < Math.max(0, input.keepPrevious)) {
      rollbackKeepers.push(version)
    } else {
      candidates.push(version)
    }
  }
  return { candidates, rollbackKeepers, protectedKeepers, current, ignored }
}

/** Shell-quote one path for a remote `sh -c` snippet (same style as the listing). */
function shq(value: string): string {
  return JSON.stringify(value)
}

function serverExec(args: string[], what: string): string {
  const script = resolve(import.meta.dir, 'updates-server-exec.sh')
  const result = Bun.spawnSync(['bash', script, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    const detail = stderr !== '' ? stderr : `退出码 ${result.exitCode}`
    if (result.exitCode === 3) {
      throw new Error(`远端目录不存在，按读不到拒判（${what}）`)
    }
    if (result.exitCode === 4) {
      throw new Error(`读不到远端 electron/latest 指向的 release-contract.json，拒判（${what}）`)
    }
    throw new Error(`updates-server-exec ${args.join(' ')} 失败（${what}）：${detail}`)
  }
  return result.stdout.toString()
}

function listServerVolumes(releasesDir: string): VolumeEntry[] {
  const root = `${releasesDir}/electron/releases`
  // POO-492 review P1-7: the directory must exist. Without the guard a
  // missing volume would read as an EMPTY listing — i.e. "nothing to clean" —
  // so the snippet fails loudly (exit 3) and the local side refuses.
  const listing = serverExec(
    [
      'sh',
      '-c',
      `test -d ${shq(root)} || exit 3; `
        + `ls -1a ${shq(root)} | while IFS= read -r name; do `
        + `[ "$name" = "." ] || [ "$name" = ".." ] || { `
        + `if [ -d ${shq(root)}/"$name" ]; then echo "d $name"; else echo "- $name"; fi; }; done`,
    ],
    '列远端 release 卷目录',
  )
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => ({ isDir: line.startsWith('d '), name: line.slice(2) }))
}

function readServerLatest(releasesDir: string): { version: string } {
  const electronRoot = `${releasesDir}/electron`
  const contract = serverExec(
    [
      'sh',
      '-c',
      `test -d ${shq(electronRoot)} || exit 3; `
        + `target=$(readlink ${shq(`${electronRoot}/latest`)}) || exit 4; `
        + `cat ${shq(electronRoot)}/"$target"/release-contract.json || exit 4`,
    ],
    '读远端 electron/latest 契约',
  )
  return parseOnlineContract(contract, '远端 electron/latest')
}

function listServerMarkers(releasesDir: string): MarkerEntry[] {
  const electronRoot = `${releasesDir}/electron`
  const output = serverExec(
    [
      'sh',
      '-c',
      `test -d ${shq(electronRoot)} || exit 3; `
        + `cd ${shq(electronRoot)} || exit 3; `
        + `for f in .rollback-*.json .confirmed-*.json .compensated-*.json; do `
        + `[ -f "$f" ] || continue; case "$f" in .compensated-history-*) continue ;; esac; `
        + `printf 'MARKER %s\\n' "$f"; cat "$f" 2>/dev/null || printf 'MARKER-UNREADABLE\\n'; done`,
    ],
    '读远端回滚标记',
  )
  return parseServerMarkers(output)
}

function removeServerVolume(releasesDir: string, version: string): void {
  serverExec(['rm', '-rf', '--', `${releasesDir}/electron/releases/${version}`], '删除远端 release 卷')
}

function parseOnlineContract(text: string, what: string): { version: string } {
  if (text.trim() === '') throw new Error(`${what} 的 release-contract.json 是空的，拒判`)
  let contract: { version?: unknown }
  try {
    contract = JSON.parse(text) as { version?: unknown }
  } catch {
    throw new Error(`${what} 的 release-contract.json 不是合法 JSON，拒判`)
  }
  const version = typeof contract?.version === 'string' ? contract.version : ''
  const bare = version.startsWith('v') ? version.slice(1) : version
  if (!isStrictSemver(bare)) {
    throw new Error(`${what} 的 release-contract.json 没有合法版本号，拒判`)
  }
  return { version: bare }
}

/** The local electron/latest contract, undefined when the pointer is absent. */
function readLatestLocal(releasesDir: string): { version: string } | undefined {
  const electronRoot = resolve(releasesDir, 'electron')
  const latest = join(electronRoot, 'latest')
  let target: string
  try {
    const stat = lstatSync(latest)
    if (!stat.isSymbolicLink()) {
      throw new Error(`本地 electron/latest 不是符号链接，拒判：${latest}`)
    }
    target = readlinkSync(latest)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw error
  }
  const contractPath = join(electronRoot, target, 'release-contract.json')
  if (!existsSync(contractPath)) {
    throw new Error(`本地 electron/latest 指向的 release-contract.json 读不到，拒判：${contractPath}`)
  }
  return parseOnlineContract(readFileSync(contractPath, 'utf8'), '本地 electron/latest')
}

function listLocalVolumes(releasesDir: string): VolumeEntry[] {
  const root = resolve(releasesDir, 'electron', 'releases')
  if (!existsSync(root)) throw new Error(`读不到 release 卷目录，拒判：${root}`)
  return readdirSync(root).map((name) => {
    try {
      return { name, isDir: statSync(join(root, name)).isDirectory() }
    } catch {
      return { name, isDir: false }
    }
  })
}

function listLocalMarkers(releasesDir: string): MarkerEntry[] {
  const electronRoot = resolve(releasesDir, 'electron')
  if (!existsSync(electronRoot)) throw new Error(`读不到 electron 根目录，拒判：${electronRoot}`)
  const markers: MarkerEntry[] = []
  for (const name of readdirSync(electronRoot)) {
    if (name.startsWith('.compensated-history-')) continue
    if (!/^\.(?:rollback|confirmed|compensated)-.+\.(json)$/.test(name)) continue
    try {
      markers.push({ name, content: readFileSync(join(electronRoot, name), 'utf8') })
    } catch {
      // An unreadable marker must protect everything, not delete anything:
      // empty content reports malformed through markerPreviousTarget.
      markers.push({ name, content: '' })
    }
  }
  return markers
}

async function runClean(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      'online-version': { type: 'string' },
      'resolve-online': { type: 'boolean', default: false },
      'releases-dir': { type: 'string', default: DEFAULT_RELEASES_DIR },
      mode: { type: 'string', default: 'server' as VolumeMode },
      apply: { type: 'boolean', default: false },
      'keep-previous': { type: 'string', default: String(DEFAULT_KEEP_PREVIOUS) },
    },
    strict: true,
  })
  if (values.mode !== 'server' && values.mode !== 'local') {
    throw new Error(`--mode 必须是 server 或 local：${values.mode}`)
  }
  if (values['resolve-online'] && (values['online-version'] ?? '').trim() !== '') {
    throw new Error('--resolve-online 与 --online-version 只能给一个（一个从 latest 读，一个显式传）')
  }
  const keepPrevious = Number(values['keep-previous'])
  if (!Number.isInteger(keepPrevious) || keepPrevious < 0) {
    throw new Error(`--keep-previous 必须是非负整数：${values['keep-previous']}`)
  }
  const explicit = (values['online-version'] ?? '').trim()
  if (!values['resolve-online'] && explicit === '') {
    throw new Error('缺少 --online-version 或 --resolve-online（读不到线上版本就停，不猜）')
  }
  const releasesDir = values['releases-dir']!
  if (values.mode === 'local' && !isAbsolute(releasesDir)) {
    throw new Error(`--mode local 需要绝对路径的 --releases-dir：${releasesDir}`)
  }

  // The online version: explicit, or read from electron/latest itself
  // (--resolve-online, what disk_clean_safe_cmd uses).
  let onlineVersion = explicit
  let latestVersion: string | undefined
  if (values['resolve-online']) {
    const latest =
      values.mode === 'local' ? readLatestLocal(releasesDir) : readServerLatest(releasesDir)
    if (latest === undefined) {
      throw new Error('读不到 electron/latest（--resolve-online 需要 latest 指向），拒判')
    }
    onlineVersion = latest.version
    latestVersion = latest.version
  } else {
    // Consistency (review P1-6): the server's electron/latest IS the online
    // version; disagreement means the caller passed the wrong word (e.g. the
    // in-flight version) — refuse, never judge.
    const latest = values.mode === 'local' ? readLatestLocal(releasesDir) : readServerLatest(releasesDir)
    if (values.mode === 'server' && latest === undefined) {
      throw new Error('读不到远端 electron/latest，拒判（server 模式必须有 latest 指向）')
    }
    if (latest !== undefined) {
      if (latest.version !== (onlineVersion.startsWith('v') ? onlineVersion.slice(1) : onlineVersion)) {
        throw new Error(
          `线上版本与 electron/latest 不一致：入参 ${onlineVersion}，latest 指向 ${latest.version}（拒判）`,
        )
      }
      latestVersion = latest.version
    }
  }
  if (latestVersion !== undefined && !isStrictSemver(latestVersion)) {
    throw new Error(`electron/latest 的版本不是严格 SemVer：${latestVersion}`)
  }

  const entries = values.mode === 'local' ? listLocalVolumes(releasesDir) : listServerVolumes(releasesDir)
  const markers = values.mode === 'local' ? listLocalMarkers(releasesDir) : listServerMarkers(releasesDir)
  // Publisher protection set (review P1-6): latest 契约版本 + 回滚标记
  // previousTarget 强制保留；一个标记读不出/解析不了就保护全部版本卷（与发布器
  // cleanOldReleases 同一fail-closed语义）。
  const semverDirs = entries.filter((entry) => entry.isDir && isStrictSemver(entry.name)).map((entry) => entry.name)
  const protectedVersions = new Set([
    ...(latestVersion !== undefined ? [latestVersion] : []),
    ...protectedVersionsFromMarkers(markers, semverDirs),
  ])
  const plan = planDiskClean({ entries, onlineVersion, keepPrevious, protectedVersions: [...protectedVersions] })

  const volumePath = (version: string) =>
    values.mode === 'local'
      ? resolve(releasesDir, 'electron', 'releases', version)
      : `${releasesDir}/electron/releases/${version}`

  for (const name of plan.ignored) {
    console.log(auditLine('ignore', `${volumePath(name)}（非版本卷）`, onlineVersion))
  }
  for (const version of plan.current) {
    console.log(auditLine('keep-current', `${volumePath(version)}（等于或新于线上版本）`, onlineVersion))
  }
  for (const version of plan.protectedKeepers) {
    console.log(auditLine('keep-protected', `${volumePath(version)}（发布器保护集：latest 或回滚标记前序）`, onlineVersion))
  }
  for (const version of plan.rollbackKeepers) {
    console.log(auditLine('keep-rollback', `${volumePath(version)}（近 ${keepPrevious} 个被取代版本留作回滚）`, onlineVersion))
  }
  for (const version of plan.candidates) {
    if (!values.apply) {
      console.log(auditLine('would-remove', volumePath(version), onlineVersion))
    } else {
      if (values.mode === 'local') {
        const root = resolve(releasesDir, 'electron', 'releases')
        const target = resolve(root, version)
        if (!target.startsWith(root + '/') || !isStrictSemver(version)) {
          throw new Error(`拒绝删除卷目录之外的路径：${target}`)
        }
        rmSync(target, { recursive: true, force: true })
      } else {
        removeServerVolume(releasesDir, version)
      }
      console.log(auditLine('removed', volumePath(version), onlineVersion))
    }
  }
  const mode = values.apply ? 'apply' : 'dry-run'
  const online = onlineVersion.startsWith('v') ? onlineVersion.slice(1) : onlineVersion
  console.log(
    `updates-disk-clean ${mode}: 线上（electron/latest）v${online}`
      + `，卷 ${entries.length} 个，将清 ${plan.candidates.length} 个${values.apply ? '（已删）' : '（未删，dry-run）'}`
      + `，留作回滚 ${plan.rollbackKeepers.length} 个，保护集保留 ${plan.protectedKeepers.length} 个，忽略 ${plan.ignored.length} 个`,
  )
  if (!values.apply && plan.candidates.length > 0) {
    console.log('（这是 dry-run；显式加 --apply 才会删除）')
  }
}

if (import.meta.main) {
  try {
    await runClean(process.argv.slice(2))
  } catch (error) {
    console.error(`updates-disk-clean: ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}
