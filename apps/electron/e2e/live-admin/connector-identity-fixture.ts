// POO-546 —— 连接器身份夹具播种：验收实例需要「飞书已连接」时免人到场扫码。
// 夹具是某次真实授权后验收实例 config/connectors/ 的快照，存放于
// ~/.polo-acceptance/connector-identities/<平台>/config/connectors/ 下：
// <账号id>.json（连接记录）+ <平台>-home/<作用域>/（身份；作用域目录名是
// `<账号>::<空间>::<平台>` 的 URL 编码，`::` 写成 `%3A%3A`）。
// 启动器每次启动先 rmSync 整个实例目录再重建（launchIsolatedClient 第 4 步），
// 所以播种必须由启动器在重建之后、拉起任何进程（假服务、客户端）之前完成。
// 访问令牌 2 小时过期、刷新凭据 7 天滚动且「用新废旧」（2026-12-26 实测）：实例里
// 播种的是副本，副本一旦自己刷新（实例连续运行超过 2 小时就会），夹具原件随即作废，
// 所以实例收尾、purge 之前要把身份回采进夹具（做法见 SKILL.md 夹具小节）；夹具的
// 自动保活由预检第 7 项（scripts/e2e-preflight.ts）负责。
//
// POO-546 审查修复（P3-5）：本模块不再反向引用 launch.ts——LiveAdminError 从
// live-admin-error.ts 引入；夹具根解析从 connector-identity-paths.ts 引入并
// 原样再导出（既有导入方不变）。

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { LiveAdminError } from './live-admin-error.ts'
import { CONNECTOR_IDENTITIES_DIR_ENV, resolveConnectorIdentitiesDir } from './connector-identity-paths.ts'

// 夹具根解析的唯一出处是 connector-identity-paths.ts；这里原样再导出保持既有导入方不变。
export { CONNECTOR_IDENTITIES_DIR_ENV, resolveConnectorIdentitiesDir }

export interface SeedConnectorIdentitiesInput {
  instanceDir: string
  identitiesDir: string
}

const SEED_HINT =
  '先对验收实例做一次真实授权（连接飞书），再把实例 config/connectors/ 下的账号记录与 feishu-home/<作用域目录> 采集进夹具目录（保持 <平台>/config/connectors/ 结构），之后启动加 --seed-connectors 即可免扫码。'

/** 夹具账号记录损坏时的处置（审查 G4：让人重采夹具，不劝人重新授权）。 */
const SEED_INVALID_HINT =
  '夹具账号记录损坏：重新采集夹具——以验收实例 config/connectors/ 为准重新拷一份进夹具目录（保持 <平台>/config/connectors/ 结构）。'

/** 账号记录文件名 → spaceId → connectorId → 行（连接实例）。 */
type AccountRecordBuffer = Map<string, Map<string, Map<string, Record<string, unknown>>>>

/** 播种计划：夹具根、可播种平台名与已解析的账号记录行（全部纯读，在清空实例目录之前算好）。 */
export interface SeedPlan {
  identitiesDir: string
  platforms: string[]
  accountRecords: AccountRecordBuffer
}

/**
 * 播种前的存在性预检 + 夹具账号记录解析（审查 P3-1/G4：纯读操作全部在清空实例
 * 目录之前完成，夹具缺失或记录损坏时实例目录原样保留，不被 rmSync 抹掉）：
 * - 夹具根存在，且至少一个平台带 config/connectors，否则抛 SEED_CONNECTORS_MISSING
 *   （退出码 2）；
 * - 各平台顶层的 *.json 账号记录就地读取解析（只收集 connectorId === <平台> 的行），
 *   记录不是合法 JSON 抛 SEED_CONNECTORS_INVALID（退出码 2，处置是重新采集夹具）。
 * 清空之后只做拷贝与写入（applySeedConnectorIdentities），不再读夹具。
 */
export function assertSeedableIdentities(identitiesDir: string): SeedPlan {
  if (!existsSync(identitiesDir)) {
    throw new LiveAdminError(
      'SEED_CONNECTORS_MISSING',
      `连接器身份夹具目录不存在：${identitiesDir}`,
      2,
      SEED_HINT,
    )
  }
  const platforms = readdirSync(identitiesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(identitiesDir, name, 'config', 'connectors')))
    .sort()
  if (platforms.length === 0) {
    throw new LiveAdminError(
      'SEED_CONNECTORS_MISSING',
      `连接器身份夹具里没有任何平台带 config/connectors：${identitiesDir}`,
      2,
      SEED_HINT,
    )
  }
  const accountRecords: AccountRecordBuffer = new Map()
  for (const platform of platforms) {
    const connectorsDir = join(identitiesDir, platform, 'config', 'connectors')
    for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
      if (isSkippedName(entry.name, entry.isDirectory())) continue
      if (entry.isFile() && entry.name.endsWith('.json')) {
        collectPlatformAccountRows(join(connectorsDir, entry.name), entry.name, platform, accountRecords)
      }
    }
  }
  return { identitiesDir, platforms, accountRecords }
}

/**
 * 把播种计划落进实例（POO-546；审查 P1-3/P3-3/G4 修订；调用前实例目录已被清空重建）：
 * - 身份目录（<平台>-home/ 等）逐平台递归拷入 <instanceDir>/config/connectors/，
 *   目录一律 0700、文件保留源权限、软链不跟随——原样复制链接本身；每层跳过
 *   locks/ 目录与 *.tmp.* / 以 .tmp 结尾的临时文件（审查 P3-2/G5：产品原子写的
 *   临时文件形如 `.<文件名>.<pid>.<uuid>.tmp`）。
 * - 账号记录不再从这里读夹具（解析已在计划里完成），只把已收集的行按
 *   space + connectorId 并集合并写进实例的同名文件，不后写覆盖先写、不清空既有行。
 * 返回播种的平台名（按字典序）。
 */
export function applySeedConnectorIdentities(instanceDir: string, plan: SeedPlan): string[] {
  const target = join(instanceDir, 'config', 'connectors')
  // 父目录不能依赖复制顺序：readdir 在 Linux 上可能把 symlink/文件条目排在任何
  // 目录条目之前，此时 target 尚未被 copyIdentityTree 建出，symlinkSync/copyFile
  // 直接 ENOENT（POO-628：CNB run cnb-2bo-1kb41jlt4 双实录）。凭据目录固定
  // 0700（recursive 的 mode 会被 umask 影响，沿 writeMergedAccountRecord 的
  // 显式 chmod 惯例兜住；审查 P1-1：无账号记录布局此前漏兜 0755）。
  mkdirSync(target, { recursive: true, mode: 0o700 })
  chmodSync(target, 0o700)
  for (const platform of plan.platforms) {
    const connectorsDir = join(plan.identitiesDir, platform, 'config', 'connectors')
    for (const entry of readdirSync(connectorsDir, { withFileTypes: true })) {
      if (isSkippedName(entry.name, entry.isDirectory())) continue
      const from = join(connectorsDir, entry.name)
      const to = join(target, entry.name)
      if (entry.isDirectory()) {
        copyIdentityTree(from, to)
      } else if (entry.isSymbolicLink()) {
        rmSync(to, { force: true })
        symlinkSync(readlinkSync(from), to)
      } else if (entry.isFile()) {
        if (entry.name.endsWith('.json')) continue // 账号记录走 plan 的合并写出，不原样拷
        copyFileSync(from, to)
        chmodSync(to, statSync(from).mode & 0o777)
      }
    }
  }
  for (const [name, bySpace] of [...plan.accountRecords].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    writeMergedAccountRecord(target, name, bySpace)
  }
  return plan.platforms
}

/** 一步式（预检 + 落地）：程序化调用与既有导入方的兼容入口。 */
export function seedConnectorIdentities({ instanceDir, identitiesDir }: SeedConnectorIdentitiesInput): string[] {
  return applySeedConnectorIdentities(instanceDir, assertSeedableIdentities(identitiesDir))
}

/** F8/G5：拷贝跳过 locks/ 目录与 *.tmp.*、以 .tmp 结尾的临时文件（任意层级）。 */
function isSkippedName(name: string, isDirectory: boolean): boolean {
  return (name === 'locks' && isDirectory) || name.includes('.tmp.') || name.endsWith('.tmp')
}

/**
 * 整体替换一个夹具目录（POO-588 回采用；先验活再写，验活由调用方负责）：
 * - 先把来源整目录拷进目标同层的临时目录（拷贝失败在这里显形，目标分毫未动）；
 * - 再把现有目标原子换名让位、临时目录换名补位（同层 rename，原子）；
 * - 全程包在 try 里：拷贝、让位、补位任一步失败都清掉暂存目录；让位已发生的把旧目标
 *   换回原位——任何失败路径都不破坏目标现状，也不把整份凭据副本留在 `.<dest>-…tmp`。
 * 临时目录名以 .tmp 结尾，落在 isSkippedName 的跳过名单里，不会被后续拷贝带进实例。
 */
export function replaceIdentityTreeAtomically(
  src: string,
  dest: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  const parent = dirname(dest)
  const suffix = `${process.pid}-${Math.random().toString(36).slice(2, 10)}`
  const stagedDir = join(parent, `.${basename(dest)}-new-${suffix}.tmp`)
  const previousDir = join(parent, `.${basename(dest)}-old-${suffix}.tmp`)
  mkdirSync(parent, { recursive: true, mode: 0o700 })
  let movedAside = false
  try {
    copyIdentityTree(src, stagedDir)
    if (existsSync(dest)) {
      rename(dest, previousDir) // 旧夹具整体让位（同层换名，原子）
      movedAside = true
    }
    rename(stagedDir, dest)
  } catch (error) {
    // 任一步失败：暂存目录清掉；旧夹具已让位的换回原位，夹具维持调用前的现状。
    rmSync(stagedDir, { recursive: true, force: true })
    if (movedAside) {
      try { rename(previousDir, dest) } catch { /* 换回也失败时只能让错误显形 */ }
    }
    throw error
  }
  rmSync(previousDir, { recursive: true, force: true })
}

/**
 * 读一份账号记录，只收集 connectorId === platform 的行进合并缓冲（F6）。
 * 记录形状与产品侧一致（packages/shared/src/connectors/storage.ts）：
 * `{ version, spaces: { <spaceId>: ConnectionInstance[] } }`。spaces 缺失或
 * 不是对象按零贡献处理（其他平台可能仍贡献同名文件）；JSON 坏了明确失败——
 * 带不完整凭据的夹具宁可让人重采，不静默播一半。
 */
function collectPlatformAccountRows(
  file: string,
  name: string,
  platform: string,
  buffer: AccountRecordBuffer,
): void {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
  } catch {
    throw new LiveAdminError(
      'SEED_CONNECTORS_INVALID',
      `连接器身份夹具的账号记录不是合法 JSON：${file}`,
      2,
      SEED_INVALID_HINT,
    )
  }
  const spaces = (parsed as { spaces?: unknown } | null)?.spaces
  if (!spaces || typeof spaces !== 'object') return
  for (const [spaceId, rows] of Object.entries(spaces as Record<string, unknown>)) {
    if (!Array.isArray(rows)) continue
    for (const row of rows) {
      if (!row || typeof row !== 'object' || Array.isArray(row)) continue
      if ((row as { connectorId?: unknown }).connectorId !== platform) continue
      let bySpace = buffer.get(name)
      if (!bySpace) {
        bySpace = new Map()
        buffer.set(name, bySpace)
      }
      let byConnector = bySpace.get(spaceId)
      if (!byConnector) {
        byConnector = new Map()
        bySpace.set(spaceId, byConnector)
      }
      // 并集去重键就是 space + connectorId：同名文件里同一平台的重复行先到先得。
      if (!byConnector.has(platform)) byConnector.set(platform, row as Record<string, unknown>)
    }
  }
}

/**
 * 把某账号记录的合并结果写进实例（F6/审查 P3-3）：实例已有同名文件时既有行
 * 先入并集（不清空、同 space+connectorId 保留实例行），夹具贡献行补缺；都没有
 * 贡献就不动实例文件。实例同名文件坏了明确失败，不覆盖。
 */
function writeMergedAccountRecord(
  target: string,
  name: string,
  contributed: Map<string, Map<string, Record<string, unknown>>>,
): void {
  const to = join(target, name)
  const spaces = new Map<string, Map<string, Record<string, unknown>>>()
  let version = 1
  if (existsSync(to)) {
    let parsed: { version?: unknown; spaces?: unknown }
    try {
      parsed = JSON.parse(readFileSync(to, 'utf8')) as { version?: unknown; spaces?: unknown }
    } catch {
      throw new LiveAdminError(
        'SEED_CONNECTORS_INVALID',
        `实例已有同名账号记录但不是合法 JSON，拒绝覆盖：${to}`,
        2,
        '实例目录每次启动都会重建，出现坏文件说明上一轮启动被打断；删掉该实例目录重试。',
      )
    }
    if (typeof parsed.version === 'number') version = parsed.version
    if (parsed.spaces && typeof parsed.spaces === 'object') {
      for (const [spaceId, rows] of Object.entries(parsed.spaces as Record<string, unknown>)) {
        if (!Array.isArray(rows)) continue
        let byConnector = spaces.get(spaceId)
        if (!byConnector) {
          byConnector = new Map()
          spaces.set(spaceId, byConnector)
        }
        for (const row of rows) {
          if (!row || typeof row !== 'object' || Array.isArray(row)) continue
          const connectorId = (row as { connectorId?: unknown }).connectorId
          if (typeof connectorId === 'string' && !byConnector.has(connectorId)) {
            byConnector.set(connectorId, row as Record<string, unknown>)
          }
        }
      }
    }
  }
  for (const [spaceId, byConnector] of contributed) {
    let out = spaces.get(spaceId)
    if (!out) {
      out = new Map()
      spaces.set(spaceId, out)
    }
    for (const [connectorId, row] of byConnector) {
      if (!out.has(connectorId)) out.set(connectorId, row)
    }
  }
  const spacesOut: Record<string, Record<string, unknown>[]> = {}
  for (const spaceId of [...spaces.keys()].sort()) {
    const rows = [...spaces.get(spaceId)!.values()]
    if (rows.length > 0) spacesOut[spaceId] = rows
  }
  mkdirSync(target, { recursive: true, mode: 0o700 })
  chmodSync(target, 0o700)
  writeFileSync(to, `${JSON.stringify({ version, spaces: spacesOut }, null, 2)}\n`, { mode: 0o600 })
}

/**
 * 递归拷贝：目录一律 0700（mkdir 的 mode 受 umask 影响，chmod 兜底）；
 * 文件用 copyFileSync 后按源权限 chmod（保留权限，身份文件含凭据不放宽）；
 * 软链不跟随（lstat 语义：链接条目不会进目录/文件分支），原样复制链接本身，同名先删再建；
 * 每层跳过 locks/ 目录与 *.tmp.* 临时文件（审查 P3-2：夹具采集可能带上运行残渣）。
 *
 * POO-588：连接器授权窗登录态分区夹具（connector-auth-partition.ts）的播种与回采
 * 复用同一份拷贝语义，这里改为导出（原仅本文件内部使用）。
 */
export function copyIdentityTree(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  chmodSync(dest, 0o700)
  for (const entry of readdirSync(src, { withFileTypes: true })) {
    if (isSkippedName(entry.name, entry.isDirectory())) continue
    const from = join(src, entry.name)
    const to = join(dest, entry.name)
    if (entry.isDirectory()) {
      copyIdentityTree(from, to)
    } else if (entry.isSymbolicLink()) {
      rmSync(to, { force: true })
      symlinkSync(readlinkSync(from), to)
    } else if (entry.isFile()) {
      copyFileSync(from, to)
      chmodSync(to, statSync(from).mode & 0o777)
    }
  }
}
