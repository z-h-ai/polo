// POO-546 —— 连接器身份夹具播种：验收实例需要「飞书已连接」时免人到场扫码。
// 夹具是某次真实授权后验收实例 config/connectors/ 的快照，存放于
// ~/.polo-acceptance/connector-identities/<平台>/config/connectors/ 下：
// <账号id>.json（连接记录）+ <平台>-home/<作用域>/（身份；作用域目录名是
// `<账号>::<空间>::<平台>` 的 URL 编码，`::` 写成 `%3A%3A`）。
// 启动器每次启动先 rmSync 整个实例目录再重建（launchIsolatedClient 第 4 步），
// 所以播种必须由启动器在重建之后、拉起任何进程（假服务、客户端）之前完成。
// 访问令牌 2 小时过期、刷新凭据 7 天滚动（7 天内刷新一次就永不重新扫码）；
// 预检第 7 项（scripts/e2e-preflight.ts）负责过期前的自动保活。
//
// 本模块与 launch.ts 是双向引用：launch.ts 在启动链里调用 seedConnectorIdentities，
// 这里复用它的 LiveAdminError（只在函数体内使用，模块求值期不触碰）。

import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import { LiveAdminError } from './launch.ts'

/** 夹具根目录的环境变量覆盖（预检第 7 项 scripts/e2e-preflight.ts 用同名同义规则解析）。 */
export const CONNECTOR_IDENTITIES_DIR_ENV = 'POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR'

/** 夹具根目录：环境变量优先，缺省 ~/.polo-acceptance/connector-identities。 */
export function resolveConnectorIdentitiesDir(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
): string {
  const raw = env[CONNECTOR_IDENTITIES_DIR_ENV]?.trim()
  return raw ? resolve(raw) : join(homedir(), '.polo-acceptance', 'connector-identities')
}

export interface SeedConnectorIdentitiesInput {
  instanceDir: string
  identitiesDir: string
}

const SEED_HINT =
  '先对验收实例做一次真实授权（连接飞书），再把实例 config/connectors/ 下的账号记录与 feishu-home/<作用域目录> 采集进夹具目录（保持 <平台>/config/connectors/ 结构），之后启动加 --seed-connectors 即可免扫码。'

/**
 * 把夹具播种进实例：<identitiesDir>/<平台>/config/connectors 的内容逐平台合并拷入
 * <instanceDir>/config/connectors/（递归、目录一律 0700、文件保留源权限、软链不跟随——
 * 原样复制链接本身）。目标已有时合并不清空。返回播种的平台名（按字典序）。
 * 夹具目录不存在或没有任何平台的 config/connectors 时抛 SEED_CONNECTORS_MISSING（退出码 2）：
 * 宁可明确失败，不静默退化成「未播种还继续跑」。
 */
export function seedConnectorIdentities({ instanceDir, identitiesDir }: SeedConnectorIdentitiesInput): string[] {
  if (!existsSync(identitiesDir)) {
    throw new LiveAdminError(
      'SEED_CONNECTORS_MISSING',
      `连接器身份夹具目录不存在：${identitiesDir}`,
      2,
      SEED_HINT,
    )
  }
  const target = join(instanceDir, 'config', 'connectors')
  const seeded: string[] = []
  for (const entry of readdirSync(identitiesDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const connectorsDir = join(identitiesDir, entry.name, 'config', 'connectors')
    if (!existsSync(connectorsDir)) continue
    copyIdentityTree(connectorsDir, target)
    seeded.push(entry.name)
  }
  if (seeded.length === 0) {
    throw new LiveAdminError(
      'SEED_CONNECTORS_MISSING',
      `连接器身份夹具里没有任何平台带 config/connectors：${identitiesDir}`,
      2,
      SEED_HINT,
    )
  }
  return seeded.sort()
}

/**
 * 递归拷贝：目录一律 0700（mkdir 的 mode 受 umask 影响，chmod 兜底）；
 * 文件用 copyFileSync 后按源权限 chmod（保留权限，身份文件含凭据不放宽）；
 * 软链不跟随（lstat 语义：链接条目不会进目录/文件分支），原样复制链接本身，同名先删再建。
 */
function copyIdentityTree(src: string, dest: string): void {
  mkdirSync(dest, { recursive: true, mode: 0o700 })
  chmodSync(dest, 0o700)
  for (const entry of readdirSync(src, { withFileTypes: true })) {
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
