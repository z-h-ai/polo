// POO-588 —— 连接器授权窗登录态夹具（Electron persist:connector-auth 分区）的唯一口径模块。
// 飞书授权窗的网页登录态落在 <实例目录>/user-data/session/Partitions/connector-auth
// （2026-12-29 实测修正：wrapper 显式 setPath('sessionData', <user-data>/session)，产品码
// 追加的 instance-N 只改 userData 不改 sessionData）。launch 每次重建实例目录即清空、
// stop --purge 同样，所以和 lark-cli 身份夹具（POO-546）一样要走「播种 + 收尾回采」：
// - 播种（--seed-connectors，与 lark-cli 身份同一步骤）：夹具分区整目录拷进新实例；
//   夹具分区缺失不阻塞（它有「首次采集前必然不存在」的生命周期），结果 JSON 写明原因。
// - 回采（每次 stop，rmSync 之前）：先离线验活实例分区，验过才原子替换夹具分区；
//   验不过（过期/读不出）不动夹具，避免把失效登录态盖过还活着的夹具。
// 验活只读分区 Cookies（Chrome 纪元 1601 起的微秒）里的有效期字段——不解密、不读、
// 不输出任何 cookie 名与值，输出只带数量、路径与脱敏 ISO 时间（POO-588 假设 5）。
// 分区夹具只覆盖飞书：其他平台的授权窗分区机制未验证，不播种不回采（POO-588「不做」）。

import { Database } from 'bun:sqlite'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { LiveAdminError } from './live-admin-error.ts'
import { copyIdentityTree, replaceIdentityTreeAtomically } from './connector-identity-fixture.ts'
import { resolveConnectorIdentitiesDir } from './connector-identity-paths.ts'

// ------------------------------------------------------------------ 路径

/** 实例里的授权窗分区目录：`<实例目录>/user-data/session/Partitions/connector-auth`。 */
export function resolveInstanceAuthPartitionDir(instanceDir: string): string {
  return join(instanceDir, 'user-data', 'session', 'Partitions', 'connector-auth')
}

/** 夹具里的授权窗分区目录：`<夹具根>/<平台>/auth-partition/`（与 config/ 平级）。 */
export function resolveFixtureAuthPartitionDir(identitiesDir: string, platform: string): string {
  return join(identitiesDir, platform, 'auth-partition')
}

/** 分区夹具支持的平台（卡面「不做」：机制未验证的其他平台不播种不回采）。 */
export const AUTH_PARTITION_PLATFORMS = ['feishu'] as const

// ------------------------------------------------------------------ 验活

/** 验活四态：valid（有未过期的持久 cookie）/ expired（有持久 cookie 但全过期）/ unknown（未读到可判定的持久 cookie，fail-safe 不写夹具）/ missing（目录不存在）。 */
export type AuthPartitionStatus = 'valid' | 'expired' | 'unknown' | 'missing'

export interface AuthPartitionInspection {
  status: AuthPartitionStatus
  /** 只含路径、数量、原因短语与脱敏 ISO 时间；绝不含 cookie 名与值。 */
  detail: string
  /** 最早过期的未过期 cookie 时间（脱敏 ISO）；主判据命中时才有。 */
  earliestExpiryIso?: string
}

/** Chrome 纪元（1601-01-01）与 Unix 纪元（1970-01-01）的毫秒差。 */
const CHROME_EPOCH_OFFSET_MS = 11_644_473_600_000

/** 判据来源，写进 detail（唯一判据就是 Cookies 库里的有效期，来源显形便于验收核对）。 */
const EVIDENCE_COOKIE = 'cookie 有效期'

/** unknown 态的固定可能原因（输出卫生：不带 cookie 值、不带 SQLite 错误原文；不写「分区被占用」——夹具是普通目录没人占用）。 */
const UNKNOWN_REASONS = '分区为空、手工拷入的半截分区、Electron 版本差异'

export interface InspectAuthPartitionInput {
  /** 注入当前时间（单测定死「过期/未过期」边界）；缺省 now。 */
  now?: Date
}

/**
 * 离线验活实例/夹具分区（不碰网络、不碰产品码）。唯一判据是 Cookies 库里的有效期：
 * - 目录不存在 → missing；
 * - `<分区>/Cookies` 缺失、只读打开失败、表结构读不出来 → unknown（fail-safe：回采据此不动夹具）；
 * - host_key 等于 feishu.cn 或以 .feishu.cn 结尾的 cookie（只取 host_key 与 expires_utc 两列）
 *   里，持久 cookie（expires_utc>0）≥1 条晚于现在 → valid（报最早过期时间）；
 * - 有持久 cookie 但全部已过期 → expired。`<分区>/Local Storage` 目录不能当凭据：
 *   Chromium 建 StoragePartition 时就会创建 Local Storage/leveldb（连 Cookies 都没有的
 *   分区也有它），真机恒在——据此判有效会把过期登录态整体盖回夹具（2026-12-30 审查实证）；
 * - 没有任何持久 cookie（无行 / 全是 expires_utc=0 的会话 cookie）→ unknown，detail 写明
 *   「未读到可判定的持久 cookie，不覆盖夹具」与可能原因。
 */
export function inspectAuthPartition(dir: string, input: InspectAuthPartitionInput = {}): AuthPartitionInspection {
  if (!existsSync(dir)) {
    return { status: 'missing', detail: `授权窗登录态分区不存在：${dir}` }
  }
  const cookiesFile = join(dir, 'Cookies')
  if (!existsSync(cookiesFile)) {
    return { status: 'unknown', detail: `授权窗分区里没有 Cookies 文件，未读到可判定的持久 cookie，不覆盖夹具（可能原因：${UNKNOWN_REASONS}）：${dir}` }
  }
  const now = input.now ?? new Date()
  const rows = readCookieExpiries(cookiesFile)
  if (rows === null) {
    return {
      status: 'unknown',
      detail: `授权窗分区的 Cookies 读不出，未读到可判定的持久 cookie，不覆盖夹具（可能原因：不是 SQLite 库或文件损坏、${UNKNOWN_REASONS}）：${dir}`,
    }
  }
  const feishu = rows.filter((row) => row.host === 'feishu.cn' || row.host.endsWith('.feishu.cn'))
  // 只有持久 cookie 能当判据：expires_utc=0 是会话 cookie（关窗即失效），既不算有效也不算已过期。
  const durable = feishu.filter((row) => !row.session)
  const futureExpiries = durable
    .map((row) => row.expiresAtMs)
    .filter((ms) => Number.isFinite(ms) && ms > now.getTime())
  if (futureExpiries.length > 0) {
    const earliest = new Date(Math.min(...futureExpiries)).toISOString()
    return {
      status: 'valid',
      detail: `授权窗分区登录态有效（判据：${EVIDENCE_COOKIE}，feishu.cn 持久 cookie ${durable.length} 条里 ${futureExpiries.length} 条未过期，最早过期 ${earliest}）：${dir}`,
      earliestExpiryIso: earliest,
    }
  }
  if (durable.length > 0) {
    const sessionNote = feishu.length > durable.length ? `，另有 ${feishu.length - durable.length} 条会话 cookie 不作判据` : ''
    return {
      status: 'expired',
      detail: `授权窗分区登录态已过期（feishu.cn 持久 cookie 共 ${durable.length} 条全部过期${sessionNote}）：${dir}`,
    }
  }
  const shape = feishu.length > 0
    ? `feishu.cn 共 ${feishu.length} 条全是会话 cookie，expires_utc=0`
    : '没有 feishu.cn 的 cookie 行'
  return {
    status: 'unknown',
    detail: `授权窗分区未读到可判定的持久 cookie，不覆盖夹具（${shape}；可能原因：${UNKNOWN_REASONS}）：${dir}`,
  }
}

/**
 * 只读打开 Cookies 库，取全部行的 host_key 与 expires_utc 两列（不取名字与值）。
 * `session` 标记 expires_utc=0 的会话 cookie（无到期时间，不能当验活判据）。
 * 库打不开、表不在、列不对一律返回 null（调用方按 unknown 处理），绝不抛出。
 */
function readCookieExpiries(cookiesFile: string): { host: string; expiresAtMs: number; session: boolean }[] | null {
  let db: Database
  try {
    db = new Database(cookiesFile, { readonly: true })
  } catch {
    return null
  }
  try {
    const rows = db.query('SELECT host_key, expires_utc FROM cookies').all() as {
      host_key?: unknown
      expires_utc?: unknown
    }[]
    const out: { host: string; expiresAtMs: number; session: boolean }[] = []
    for (const row of rows) {
      if (typeof row.host_key !== 'string') continue
      const micros = typeof row.expires_utc === 'number' ? row.expires_utc : Number(row.expires_utc)
      out.push({ host: row.host_key, expiresAtMs: micros / 1000 - CHROME_EPOCH_OFFSET_MS, session: micros === 0 })
    }
    return out
  } catch {
    return null
  } finally {
    try { db.close() } catch { /* 已关闭 */ }
  }
}

// ------------------------------------------------------------------ 播种与回采

export interface SeedAuthPartitionInput {
  instanceDir: string
  /** 夹具分区目录（`<夹具根>/<平台>/auth-partition/`），必须已存在。 */
  fixtureDir: string
}

/**
 * 把夹具分区整目录拷进实例（--seed-connectors 的分区半边；调用前实例目录刚被整份重建、
 * 尚未拉起任何进程）。复用 copyIdentityTree 语义：目录 0700、文件按源权限 chmod、软链
 * 不跟随、跳过 locks/ 与 *.tmp。夹具分区缺失抛 LiveAdminError（退出码 2，对齐 POO-546
 * 「2=用法/夹具缺失」口径）——启动侧在调用前已按缺失分级记结果不抛错（D3），这里兜底
 * 防止静默播出一个空分区。
 */
export function seedAuthPartition({ instanceDir, fixtureDir }: SeedAuthPartitionInput): void {
  if (!existsSync(fixtureDir)) {
    throw new LiveAdminError(
      'AUTH_PARTITION_FIXTURE_MISSING',
      `授权窗登录态夹具分区不存在：${fixtureDir}`,
      2,
      '先对验收实例做一次真实登录（授权窗显示已登录），实例收尾（stop）会自动回采建夹具。',
    )
  }
  copyIdentityTree(fixtureDir, resolveInstanceAuthPartitionDir(instanceDir))
}

/** 回采结果（与 lark-cli 身份回采同一套三态：采了 / 没有可采物 / 验活不过保夹具）。 */
export interface RecaptureOutcome {
  status: 'recaptured' | 'skipped' | 'kept-fixture'
  /** 只含状态、路径、原因短语与脱敏 ISO 时间；绝不含分区文件内容与 cookie 值。 */
  detail: string
}

export interface RecaptureAuthPartitionInput extends InspectAuthPartitionInput {
  /** 注入换名函数（单测验证「换名失败不破坏夹具现状」）；缺省 renameSync。 */
  rename?: (from: string, to: string) => void
}

/**
 * 实例收尾回采（每次 stop，rmSync 之前；与是否 --purge 无关，D4）：
 * - 实例分区 missing → skipped（实例里没有可采物，ACR-04：行为与现状一致，不碰夹具）；
 * - expired / unknown → 不动夹具（kept-fixture），写明原因——验活不过不覆盖夹具（ACR-02）；
 * - valid → 先把实例分区拷进夹具同层的临时目录，再把现有夹具分区原子换名让位、临时目录
 *   换名补位；补位失败把旧分区换回原位并清掉临时目录，夹具现状不破坏。
 */
export function recaptureAuthPartition(
  instanceDir: string,
  fixtureDir: string,
  input: RecaptureAuthPartitionInput = {},
): RecaptureOutcome {
  const instancePartitionDir = resolveInstanceAuthPartitionDir(instanceDir)
  const verdict = inspectAuthPartition(instancePartitionDir, input)
  if (verdict.status === 'missing') {
    return { status: 'skipped', detail: '实例里没有授权窗登录态分区，未回采' }
  }
  if (verdict.status === 'expired' || verdict.status === 'unknown') {
    return {
      status: 'kept-fixture',
      detail: `实例分区验活不过（${verdict.detail}），夹具保持原样；要更新先在授权窗重新登录一次再收尾`,
    }
  }
  replaceIdentityTreeAtomically(instancePartitionDir, fixtureDir, input.rename)
  const expiryPart = verdict.earliestExpiryIso ? `，最早过期 ${verdict.earliestExpiryIso}` : ''
  return { status: 'recaptured', detail: `实例分区已回采进夹具${expiryPart}：${fixtureDir}` }
}

// ------------------------------------------------------------------ 预检（第 7 项共用）

export interface FixtureAuthPartitionInspection {
  status: AuthPartitionStatus
  /** 预检第 7 项的追加句（detail 只含路径、时间与固定文案，永不阻塞）。 */
  detail: string
  /** 日志明细（可含路径与原因短语）。 */
  notes: string[]
}

export interface InspectFixtureAuthPartitionInput {
  /** 注入夹具根（单测）；缺省按 POLO_ACCEPTANCE_CONNECTOR_IDENTITIES_DIR / 默认路径解析。 */
  identitiesDir?: string
  /** 注入当前时间（单测）；缺省 now。 */
  now?: Date
}

/**
 * 预检第 7 项的分区夹具检查（POO-588）：只读夹具分区、只报状态，永不阻塞——调用方
 * （scripts/e2e-preflight.ts 第 7 项）把 detail 追加进本项、状态硬压 pass/autofixed。
 * - missing → 「无授权窗登录态夹具（首次使用先登录一次采集）」；
 * - valid → 报最早过期时间（valid 只能来自 cookie 有效期，恒带这个时间）；
 * - expired → 明确提示已过期与处置（重新登录一次采集，只影响需要授权窗登录态的旅程）；
 * - unknown → 原样透传验活的「未读到可判定的持久 cookie，不覆盖夹具」与可能原因。
 */
export function inspectFixtureAuthPartition(
  input: InspectFixtureAuthPartitionInput = {},
): FixtureAuthPartitionInspection {
  const root = input.identitiesDir ?? resolveConnectorIdentitiesDir()
  // 平台清单与播种/回采同源（AUTH_PARTITION_PLATFORMS）；预检 detail 是单条文案，报首个支持平台。
  const fixtureDir = resolveFixtureAuthPartitionDir(root, AUTH_PARTITION_PLATFORMS[0])
  const verdict = inspectAuthPartition(fixtureDir, { now: input.now })
  const notes = [`# auth-partition fixture: ${fixtureDir}`, `# auth-partition status: ${verdict.status}`]
  switch (verdict.status) {
    case 'missing':
      return { status: 'missing', detail: '无授权窗登录态夹具（首次使用先登录一次采集）', notes }
    case 'valid':
      return {
        status: 'valid',
        detail: verdict.earliestExpiryIso
          ? `授权窗登录态夹具有效，最早过期 ${verdict.earliestExpiryIso}`
          : '授权窗登录态夹具有效',
        notes,
      }
    case 'expired':
      return {
        status: 'expired',
        detail: `⚠️ 授权窗登录态夹具已过期：${verdict.detail}；处置：重新登录一次飞书授权窗采集，只影响需要授权窗登录态的旅程`,
        notes,
      }
    default:
      return {
        status: 'unknown',
        detail: `授权窗登录态夹具读不出判据（${verdict.detail}），不阻塞起跑`,
        notes,
      }
  }
}
