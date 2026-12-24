#!/usr/bin/env bun

// POO-492 (S3 门禁侧): list/remove release volumes on the updates server that
// the online version has already superseded. A release volume is one version
// directory under `electron/releases/` on the releases volume
// (`/data/releases/electron/releases/<version>`, the layout
// polo-release-pull.ts and publish-electron-release.ts write).
//
// 判定: a volume whose version is LOWER than the online version is superseded.
// The online version itself is never a candidate (equal is not lower), and
// anything that is not a strict SemVer directory (the `latest` symlink,
// `.incoming` staging, stray files) is ignored, never touched.
//
// Safety rails:
//   - default is dry-run: it only lists what WOULD be removed, deleting
//     nothing. `--apply` must be passed explicitly to delete.
//   - `--keep-previous N` (default 1) keeps the N most recent superseded
//     volumes: electron-rollback.yml repoints `electron/latest` at the exact
//     previous version directory, so the immediately previous volume is not
//     safe to delete. `--keep-previous 0` removes every superseded volume.
//   - the online version must be provided and readable; without it the script
//     refuses to judge anything (读不到就停、不猜).
//
// Transport: by default the enumeration and the deletions run on the updates
// server through scripts/updates-server-exec.sh (the sole SSH path). With
// `--mode local` the same logic runs against a local directory — the tests
// use that against throwaway fixtures, and nothing else changes.
//
// Every judgement and every deletion prints one AUDIT line, so the run log is
// its own record of what the cleaner decided and did.

import { existsSync, readdirSync, rmSync, statSync } from 'node:fs'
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
  | { action: 'keep-current'; version: string }
  | { action: 'ignore'; version: undefined; name: string }

export interface DiskPlanInput {
  entries: VolumeEntry[]
  /** Online version, with or without the leading v. */
  onlineVersion: string
  keepPrevious: number
}

export interface DiskPlan {
  candidates: string[]
  rollbackKeepers: string[]
  /** Version directories at or above the online version: never touched. */
  current: string[]
  ignored: string[]
}

export type AuditAction = 'would-remove' | 'removed' | 'keep-rollback' | 'keep-current' | 'ignore'

export function auditLine(action: AuditAction, subject: string, onlineVersion: string): string {
  const stamp = new Date().toISOString()
  return `AUDIT ${stamp} ${action} ${subject} (online v${onlineVersion})`
}

/**
 * Pure judgement: which volumes are superseded, which are kept for rollback,
 * which are ignored. Versions compare with SemVer; a volume at or above the
 * online version is never a candidate; non-version entries are ignored.
 */
export function planDiskClean(input: DiskPlanInput): DiskPlan {
  const online = input.onlineVersion.startsWith('v') ? input.onlineVersion.slice(1) : input.onlineVersion
  if (!isStrictSemver(online)) {
    throw new Error(`线上版本不是严格 SemVer：${input.onlineVersion}`)
  }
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
  // Most recent superseded versions first; the top N stay for rollback.
  const byVersionDesc = (a: string, b: string) => (lt(a, b) ? 1 : -1)
  superseded.sort(byVersionDesc)
  const rollbackKeepers = superseded.slice(0, Math.max(0, input.keepPrevious))
  const candidates = superseded.slice(Math.max(0, input.keepPrevious))
  return { candidates, rollbackKeepers, current, ignored }
}

function serverExec(args: string[]): string {
  const script = resolve(import.meta.dir, 'updates-server-exec.sh')
  const result = Bun.spawnSync(['bash', script, ...args], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString().trim()
    throw new Error(`updates-server-exec ${args.join(' ')} 失败：${stderr !== '' ? stderr : `退出码 ${result.exitCode}`}`)
  }
  return result.stdout.toString()
}

function listServerVolumes(releasesDir: string): VolumeEntry[] {
  const listing = serverExec(['sh', '-c', `ls -1a ${JSON.stringify(`${releasesDir}/electron/releases`)} | while IFS= read -r name; do [ "$name" = "." ] || [ "$name" = ".." ] || { if [ -d "${releasesDir}/electron/releases/$name" ]; then echo "d $name"; else echo "- $name"; fi; }; done`])
  return listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => ({ isDir: line.startsWith('d '), name: line.slice(2) }))
}

function removeServerVolume(releasesDir: string, version: string): void {
  serverExec(['rm', '-rf', '--', `${releasesDir}/electron/releases/${version}`])
}

function listLocalVolumes(releasesDir: string): VolumeEntry[] {
  const root = resolve(releasesDir, 'electron', 'releases')
  if (!existsSync(root)) throw new Error(`读不到 release 卷目录：${root}`)
  return readdirSync(root).map((name) => {
    try {
      return { name, isDir: statSync(join(root, name)).isDirectory() }
    } catch {
      return { name, isDir: false }
    }
  })
}

async function runClean(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      'online-version': { type: 'string' },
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
  const keepPrevious = Number(values['keep-previous'])
  if (!Number.isInteger(keepPrevious) || keepPrevious < 0) {
    throw new Error(`--keep-previous 必须是非负整数：${values['keep-previous']}`)
  }
  const onlineVersion = values['online-version'] ?? ''
  if (onlineVersion.trim() === '') {
    throw new Error('缺少 --online-version（读不到线上版本就停，不猜）')
  }
  const releasesDir = values['releases-dir']!
  if (values.mode === 'local' && !isAbsolute(releasesDir)) {
    throw new Error(`--mode local 需要绝对路径的 --releases-dir：${releasesDir}`)
  }

  const entries = values.mode === 'local' ? listLocalVolumes(releasesDir) : listServerVolumes(releasesDir)
  const plan = planDiskClean({ entries, onlineVersion, keepPrevious })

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
    `updates-disk-clean ${mode}: 线上 v${online}`
      + `，卷 ${entries.length} 个，将清 ${plan.candidates.length} 个${values.apply ? '（已删）' : '（未删，dry-run）'}`
      + `，留作回滚 ${plan.rollbackKeepers.length} 个，忽略 ${plan.ignored.length} 个`,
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
