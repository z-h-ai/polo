/**
 * 能力直通（POO-669 C2）— CLI 侧配对凭据文件。
 *
 * `~/.polo-ai/external-access/cli-pair.json`（补丁 26）：
 * 文件 0600、目录 0700（仅本进程新建的目录，审查 P3）、原子写（临时文件
 * wx + rename，与 runtime-discovery 的 writeElectronRuntimeDiscovery 同纪律）。
 * `POLO_AI_PAIR_FILE` 覆盖整条路径（一份配对文件多 agent 共用时分开，
 * 裁决 J3）。只在批准后写入；拒绝、超时不写文件也不动旧文件。
 *
 * 读时校验 v 与字段形状；坏了视为未配对并通过 stderr 警告
 * （AC-C2-16）。url 不存（每次连接的地址来自 discovery 或显式旗标）。
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { randomUUID } from 'node:crypto'

/** cli-pair.json 的形状（补丁 26 字段表）。 */
export interface CliPairFile {
  v: 1
  pairId: string
  /** base64 编码的 32B 原文 secret（握手 bearer token）。 */
  secret: string
  name: string
  /** 批准时 App 记录的工作区 id；握手与 invoke 的缺省 workspaceId。 */
  workspaceId: string
  pairedAt: string
  poloVersion: string
}

const PAIR_FILE_SCHEMA_VERSION = 1

/** 与 apps/cli/src/cli-thread-store.ts 同款配置目录派生（CLI 无
 * @polo-ai/shared/config/paths 子路径导出，C0 文件所有权不扩）。 */
function configDir(): string {
  return resolve(process.env.POLO_AI_CONFIG_DIR || join(homedir(), '.polo-ai'))
}

export function getCliPairFilePath(): string {
  if (process.env.POLO_AI_PAIR_FILE) return resolve(process.env.POLO_AI_PAIR_FILE)
  return join(configDir(), 'external-access', 'cli-pair.json')
}

export interface ReadPairResult {
  pair: CliPairFile | null
  /** 读到但形状/权限不合格时的 stderr 警告文本（i18n 已解析）。 */
  warning?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

function validateShape(value: unknown): CliPairFile | null {
  if (!isRecord(value)) return null
  if (value.v !== PAIR_FILE_SCHEMA_VERSION) return null
  if (!nonEmptyString(value.pairId)) return null
  if (!nonEmptyString(value.secret)) return null
  if (typeof value.name !== 'string' || value.name.length === 0) return null
  if (typeof value.workspaceId !== 'string') return null
  if (typeof value.pairedAt !== 'string' || value.pairedAt.length === 0) return null
  if (typeof value.poloVersion !== 'string' || value.poloVersion.length === 0) return null
  return {
    v: 1,
    pairId: value.pairId,
    secret: value.secret,
    name: value.name,
    workspaceId: value.workspaceId,
    pairedAt: value.pairedAt,
    poloVersion: value.poloVersion,
  }
}

/** 读配对文件；不存在或损坏都返回 null（损坏附警告文本）。 */
export function readCliPairFile(): ReadPairResult {
  const path = getCliPairFilePath()
  if (!existsSync(path)) return { pair: null }
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch {
    return { pair: null, warning: `cli-pair unreadable: ${path}` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { pair: null, warning: `cli-pair file is corrupted (invalid JSON), treating as unpaired: ${path}` }
  }
  const pair = validateShape(parsed)
  if (!pair) {
    return { pair: null, warning: `cli-pair file has an unexpected shape, treating as unpaired: ${path}` }
  }
  // 属主/权限只警告不拒绝：0600 是写侧强制；读到松弛权限时提醒用户
  // （Windows 无 POSIX 位，跳过）。
  if (process.platform !== 'win32') {
    try {
      const mode = statSync(path).mode & 0o777
      if (mode !== 0o600) {
        return { pair, warning: `cli-pair file permissions are ${mode.toString(8)}, expected 600: ${path}` }
      }
    } catch {
      // stat 失败不影响已读到的内容
    }
  }
  return { pair }
}

/** 原子写配对文件（0700 目录 / 0600 文件；先临时文件后 rename）。 */
export function writeCliPairFile(pair: CliPairFile, options?: { path?: string }): string {
  const path = options?.path ?? getCliPairFilePath()
  const dir = dirname(path)
  // 审查 P3：只对本进程新建的目录收紧到 0700；已存在的目录（POLO_AI_PAIR_FILE
  // 可能落在共享目录）不改权限。
  const dirExisted = existsSync(dir)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (!dirExisted && process.platform !== 'win32') chmodSync(dir, 0o700)

  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`
  try {
    writeFileSync(tempPath, `${JSON.stringify(pair, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    })
    if (process.platform !== 'win32') chmodSync(tempPath, 0o600)
    renameSync(tempPath, path)
    if (process.platform !== 'win32') chmodSync(path, 0o600)
  } finally {
    try {
      if (existsSync(tempPath)) unlinkSync(tempPath)
    } catch {
      // best effort
    }
  }
  return path
}

/** 删除本地配对文件（幂等）。 */
export function removeCliPairFile(options?: { path?: string }): boolean {
  const path = options?.path ?? getCliPairFilePath()
  try {
    if (!existsSync(path)) return false
    unlinkSync(path)
    return true
  } catch {
    return false
  }
}
