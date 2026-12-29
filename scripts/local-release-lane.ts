#!/usr/bin/env bun

// POO-589 — GitHub 断链备用发版链（本机）v1：GitHub 构建机器池枯竭或本机连不上
// GitHub 时，用这台 Mac 本机完成构建、校验、组装与发布，绕开 GitHub。
//
// 两种模式（设计已定案，不在本脚本里改）：
//   甲 github-draft   — GitHub 可达：本机构建 → 上传十资产到既有 Draft →
//                       提示用 workflow_dispatch（recover_tag/recover_commit）
//                       走 electron-release.yml 既有生产 job 恢复通道。
//   乙 server-direct  — GitHub 完全不可达：本机构建 → 组装发布源 → 经
//                       scripts/updates-server-exec.sh 同通道 SSH 直推更新
//                       服务器暂存目录，调发布器 publish/verify/confirm 等价
//                       命令序列；失败走 rollback-failed 等价补偿。
//
// 版本号仍由发号器（git-flow-release-finish）分配，本链不管发号。钥匙
// （Developer ID 证书）缺失时：自检红、发布拒绝、构建可跑（mac 构建退回
// smoke 校验模式，见 resolveMacValidationMode）。
//
// 安全边界（硬性）：缺省一切不执行 —— publish 缺省 dry-run 只打印确切命令
// 序列；--execute 先强制内嵌自检，模式所需检查项不全绿即拒。本脚本在开发与
// 测试期间绝不允许真的执行任何 publish/上传/SSH 写操作（单测只覆盖纯逻辑与
// 守卫，零网络零 SSH 零真实 gh）。
//
// 落盘纪律：全量日志写 .pipeline/local-release-lane/logs/（.pipeline/ 已被
// .gitignore 覆盖），末行回传四字段汇总（scripts/gate-summary.ts 同款格式）。
//
// 子命令：
//   self-check   只读快速自检（分钟级）：逐项绿/黄/红＋修复指引＋总结论。
//   build        全链构建四平台产物并按架构暂存（含 arm64 清单改名与签名审计
//                落位，做法对照 .github/workflows/electron-artifact-full.yml）。
//   validate     对暂存产物跑校验：mac 签名审计＋无签名即整体「不可发布」；
//                win/linux 包内容检查并标「未真机验证」。
//   assemble     组装发布源目录（十资产＋schema-3 契约＋合并后的 mac 双架构
//                清单），完全复用 scripts/electron-release-bundle.ts prepare
//                （即 draft-release job 的同一入口），本地复刻 validateSource，
//                不触网络。
//   publish      甲/乙两种模式的发布计划；缺省 dry-run，--execute 需自检全绿。
//   record       把一次启用的结果写 .pipeline/local-release-lane/<版本>/
//                record.json（含 GitHub 记账欠账 bookkeepingDebt）。

import { cp, mkdir, readFile, readdir, stat, statfs, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { formatGateSummary } from './gate-summary'
import { prepareReleaseBundle } from './electron-release-bundle'
import {
  parseReleaseContract,
  RELEASE_CONTRACT_SCHEMA_VERSION,
} from './electron-release-contract'
import { RELEASE_ASSET_NAMES } from './electron-release-draft-identity'
import { isStrictSemver, parseStrictSemverTag } from './strict-semver'
import { validateSource } from './publish-electron-release'

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

export const LANE_DIR = '.pipeline/local-release-lane'
export const LANE_LOGS_DIR = `${LANE_DIR}/logs`
export const MIN_FREE_DISK_BYTES = 40 * 1024 * 1024 * 1024
export const SSH_PROBE_TIMEOUT_MS = 20_000
export const UPDATES_VERIFY_URL = 'https://updates.polo.z-h-ai.com/electron/latest'
export const SERVER_RELEASES_DIR = '/data/releases'
export const EXPECTED_PUBLISHER_SCHEMA_LINE = 'POLO_RELEASE_PUBLISHER_SCHEMA=3'
export const EXPECTED_PUBLISHER_ASSETS_LINE = 'POLO_RELEASE_PUBLISHER_ASSETS=10'
/** 与 .github/workflows/electron-artifact-full.yml 的 signing 审计断言逐字对齐。 */
export const REQUIRED_SIGNING_AUDIT_LABELS = [
  '"label":"DMG outer"',
  '"label":"DMG"',
  '"label":"ZIP"',
] as const
export const COMMIT_PATTERN = /^[a-f0-9]{40}$/
const REPOSITORY_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/

export type PublishMode = 'github-draft' | 'server-direct'
export type CheckStatus = 'green' | 'yellow' | 'red'

// ---------------------------------------------------------------------------
// 自检（检查项判定全部是可注入结果的纯函数，IO 只在 CLI 层）
// ---------------------------------------------------------------------------

export interface CheckItem {
  id: string
  label: string
  status: CheckStatus
  detail: string
  remediation?: string
}

export interface SelfCheckSummary {
  items: CheckItem[]
  verdict: 'ready' | 'blocked'
  blockedBy: string[]
}

/** 红即阻塞；黄（公证凭据缺失）不拦构建、不拦自检结论。 */
export function evaluateSelfCheck(items: CheckItem[]): SelfCheckSummary {
  const blockedBy = items.filter(item => item.status === 'red').map(item => item.id)
  return { items, verdict: blockedBy.length === 0 ? 'ready' : 'blocked', blockedBy }
}

export const SELF_CHECK_IDS = [
  'bun',
  'node-modules',
  'disk',
  'updates-server',
  'mac-signing-identity',
  'gh-auth',
  'notarization-credentials',
] as const

export function evaluateBunAvailability(available: boolean, version: string): CheckItem {
  return {
    id: 'bun',
    label: 'bun 可用',
    status: available ? 'green' : 'red',
    detail: available ? `bun ${version}` : 'bun 不在 PATH 上',
    remediation: available
      ? undefined
      : '安装 bun（见 README.md 安装章节）后重试 self-check',
  }
}

export function evaluateNodeModules(installed: boolean): CheckItem {
  return {
    id: 'node-modules',
    label: '依赖已安装',
    status: installed ? 'green' : 'red',
    detail: installed ? 'node_modules 存在' : '仓库根目录缺 node_modules',
    remediation: installed ? undefined : '运行 bun install --frozen-lockfile',
  }
}

export function evaluateDiskSpace(freeBytes: number): CheckItem {
  const freeGib = freeBytes / (1024 * 1024 * 1024)
  const ok = freeBytes >= MIN_FREE_DISK_BYTES
  return {
    id: 'disk',
    label: '磁盘剩余空间（≥40GB）',
    status: ok ? 'green' : 'red',
    detail: `剩余 ${freeGib.toFixed(1)} GiB`,
    remediation: ok
      ? undefined
      : '四平台产物与中间产物体积很大，清理磁盘至剩余 ≥40GB 后重试',
  }
}

export interface PublisherCapabilityProbe {
  /** false = 命令没跑起来（环境缺失/超时/网络不通）。 */
  executed: boolean
  exitCode: number
  output: string
  missingSshEnv: boolean
}

/** 期望输出与 workflow 生产 job 的 capability 探针逐字对齐（只读探针）。 */
export function evaluatePublisherCapability(probe: PublisherCapabilityProbe): CheckItem {
  if (probe.missingSshEnv) {
    return {
      id: 'updates-server',
      label: '更新服务器 SSH 通道与发布器能力',
      status: 'red',
      detail: '缺 UPDATES_SSH_HOST 或 UPDATES_SSH_KEY，无法探测发布器',
      remediation: '设置 UPDATES_SSH_HOST/UPDATES_SSH_KEY（同 electron-release.yml 生产 job 的 secrets/vars）后重试',
    }
  }
  if (!probe.executed) {
    return {
      id: 'updates-server',
      label: '更新服务器 SSH 通道与发布器能力',
      status: 'red',
      detail: `探针未完成（exit ${probe.exitCode}，含 ${SSH_PROBE_TIMEOUT_MS / 1000}s 超时保护；网络不通按红项报告不挂死）`,
      remediation: '检查本机到更新服务器的网络与 UPDATES_SSH_* 配置后重试',
    }
  }
  const lines = probe.output.split('\n').map(line => line.trim())
  const hasSchema = lines.includes(EXPECTED_PUBLISHER_SCHEMA_LINE)
  const hasAssets = lines.includes(EXPECTED_PUBLISHER_ASSETS_LINE)
  const ok = probe.exitCode === 0 && hasSchema && hasAssets
  return {
    id: 'updates-server',
    label: '更新服务器 SSH 通道与发布器能力',
    status: ok ? 'green' : 'red',
    detail: ok
      ? `${EXPECTED_PUBLISHER_SCHEMA_LINE} / ${EXPECTED_PUBLISHER_ASSETS_LINE}（只读探针）`
      : `发布器能力不符（exit=${probe.exitCode}，schema=${hasSchema}，assets=${hasAssets}）`,
    remediation: ok
      ? undefined
      : '服务器侧 updates-static 镜像过旧：先部署含 schema-3 十资产发布器的镜像（对照 workflow「Check updates server publisher」步骤）',
  }
}

/** 从 `security find-identity -v -p codesigning` 输出解析 Developer ID Application 身份。 */
export function parseDeveloperIdentities(output: string): string[] {
  return output
    .split('\n')
    .map(line => line.trim().match(/^\d+\)\s+[A-F0-9]{40}\s+"(Developer ID Application: .+)"$/))
    .filter((match): match is RegExpMatchArray => match !== null)
    .map(match => match[1]!)
}

export function evaluateSigningIdentity(identities: string[]): CheckItem {
  const ok = identities.length > 0
  return {
    id: 'mac-signing-identity',
    label: 'Developer ID Application 签名身份',
    status: ok ? 'green' : 'red',
    detail: ok
      ? `找到 ${identities.length} 个：${identities.join('; ')}`
      : '未找到 Developer ID Application 签名身份',
    remediation: ok
      ? undefined
      : '导入 Developer ID Application 证书到钥匙串（缺失时：自检红、发布拒绝、构建可跑）',
  }
}

export const NOTARIZATION_ENV_KEYS = [
  'APPLE_ID',
  'APPLE_APP_SPECIFIC_PASSWORD',
  'APPLE_TEAM_ID',
] as const

/** 公证凭据缺失=黄：不拦构建；真正拦发布的是 mac 签名审计校验。 */
export function evaluateNotarizationCredentials(env: Record<string, string | undefined>): CheckItem {
  const missing = NOTARIZATION_ENV_KEYS.filter(key => !env[key]?.trim())
  const ok = missing.length === 0
  return {
    id: 'notarization-credentials',
    label: 'mac 公证凭据（APPLE_ID / APPLE_APP_SPECIFIC_PASSWORD / APPLE_TEAM_ID）',
    status: ok ? 'green' : 'yellow',
    detail: ok
      ? '环境变量齐全'
      : `环境变量缺失：${missing.join(', ')}`,
    remediation: ok
      ? undefined
      : '公证凭据可通过环境变量或钥匙串提供；缺失时 mac 构建退回 smoke 校验（产出未签名产物），发布阶段会因签名审计缺失被判红拒绝',
  }
}

export function evaluateGhAuth(authenticated: boolean, ghMissing: boolean): CheckItem {
  return {
    id: 'gh-auth',
    label: 'gh 认证（模式甲需要）',
    status: authenticated ? 'green' : 'red',
    detail: ghMissing
      ? 'gh CLI 未安装'
      : authenticated ? 'gh 已认证' : 'gh 未认证',
    remediation: authenticated
      ? undefined
      : 'gh 缺失则安装 gh；未认证则 gh auth login。GitHub 完全不可达（走模式乙）时本项预期为红，不影响模式乙',
  }
}

/**
 * mac 构建的校验模式选择：签名身份＋公证凭据齐 → signing（workflow 同款，
 * 产出签名审计）；缺任一 → smoke（构建可跑，无审计，发布阶段拒）。
 */
export function resolveMacValidationMode(input: {
  signingIdentityPresent: boolean
  notarizationCredentialsPresent: boolean
}): 'signing' | 'smoke' {
  return input.signingIdentityPresent && input.notarizationCredentialsPresent
    ? 'signing'
    : 'smoke'
}

// ---------------------------------------------------------------------------
// 发布元数据（进命令串前先钉死形状，防注入）
// ---------------------------------------------------------------------------

export interface ReleaseMetadata {
  version: string
  tag: string
  commit: string
  repository: string
}

export function assertReleaseMetadata(metadata: ReleaseMetadata): void {
  if (!isStrictSemver(metadata.version)) {
    throw new Error(`Version must be strict SemVer: ${metadata.version}`)
  }
  if (metadata.tag !== `v${metadata.version}` || !parseStrictSemverTag(metadata.tag)) {
    throw new Error(`Tag must be exactly v<version>: ${metadata.tag}`)
  }
  if (!COMMIT_PATTERN.test(metadata.commit)) {
    throw new Error('Commit must be a lowercase 40-character SHA')
  }
  if (!REPOSITORY_PATTERN.test(metadata.repository)) {
    throw new Error(`Repository is invalid: ${metadata.repository}`)
  }
}

export function parseRepositoryFromRemote(url: string): string | undefined {
  const trimmed = url.trim().replace(/\.git$/, '')
  const https = trimmed.match(/^https?:\/\/[^/]+\/(.+)$/)
  if (https) return https[1]
  const ssh = trimmed.match(/^[^@]+@([^:/]+):(.+)$/)
  if (ssh) return ssh[2]
  const sshUrl = trimmed.match(/^ssh:\/\/[^/]+\/(.+)$/)
  if (sshUrl) return sshUrl[1]
  return undefined
}

// ---------------------------------------------------------------------------
// 校验（validate）
// ---------------------------------------------------------------------------

export type MagicKind = 'zip' | 'mz' | 'elf' | 'dmg' | 'unknown'

/** 纯函数：按文件头判定包格式（只看前 8 字节）。 */
export function detectMagic(bytes: Uint8Array): MagicKind {
  if (bytes.length >= 4 && bytes[0] === 0x50 && bytes[1] === 0x4b && (bytes[2] === 0x03 || bytes[2] === 0x05 || bytes[2] === 0x07)) return 'zip'
  if (bytes.length >= 2 && bytes[0] === 0x4d && bytes[1] === 0x5a) return 'mz'
  if (bytes.length >= 4 && bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46) return 'elf'
  if (bytes.length >= 4 && bytes[0] === 0x78 && bytes[1] === 0x01 && bytes[2] === 0x73 && bytes[3] === 0xda) return 'dmg'
  return 'unknown'
}

export interface PackageCheckInput {
  name: string
  target: 'mac' | 'win' | 'linux'
  exists: boolean
  sizeBytes: number
  magic: MagicKind
  /** true=列举成功；false=列举失败；null=无列举工具/不适合列举。 */
  listable: boolean | null
}

export interface PackageCheckResult {
  target: 'mac' | 'win' | 'linux'
  name: string
  status: CheckStatus
  detail: string
}

const EXPECTED_MAGIC_BY_EXTENSION: Record<string, MagicKind> = {
  '.zip': 'zip',
  '.exe': 'mz',
  '.AppImage': 'elf',
}

/** win/linux/mac 包内容检查：体积>0、魔数对得上、zip 尽量列举。 */
export function evaluatePackageCheck(input: PackageCheckInput): PackageCheckResult {
  if (!input.exists) {
    return { target: input.target, name: input.name, status: 'red', detail: '产物不存在' }
  }
  if (input.sizeBytes <= 0) {
    return { target: input.target, name: input.name, status: 'red', detail: `体积为 0（${input.sizeBytes} bytes）` }
  }
  const expectedMagic = EXPECTED_MAGIC_BY_EXTENSION[extensionOf(input.name)]
  if (expectedMagic && input.magic !== expectedMagic) {
    return {
      target: input.target,
      name: input.name,
      status: 'red',
      detail: `文件头不是 ${expectedMagic}（实际 ${input.magic}，${input.sizeBytes} bytes）`,
    }
  }
  if (input.listable === false) {
    return { target: input.target, name: input.name, status: 'red', detail: `包内容列举失败（${input.sizeBytes} bytes）` }
  }
  const listNote = input.listable === true ? '可列举' : '未列举（本机无列举工具）'
  return {
    target: input.target,
    name: input.name,
    status: 'green',
    detail: `${input.sizeBytes} bytes，魔数 ${input.magic}，${listNote}；未真机验证`,
  }
}

function extensionOf(name: string): string {
  if (name.endsWith('.AppImage')) return '.AppImage'
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot)
}

export interface SigningAuditInput {
  arch: 'x64' | 'arm64'
  exists: boolean
  nonEmpty: boolean
  labelsFound: string[]
}

/** 与 workflow「Require macOS Developer ID signing audit」同一组断言。 */
export function evaluateSigningAudits(audits: SigningAuditInput[]): {
  status: CheckStatus
  detail: string
  remediation?: string
} {
  const problems: string[] = []
  for (const audit of audits) {
    if (!audit.exists || !audit.nonEmpty) {
      problems.push(`${audit.arch}: 审计文件缺失或为空`)
      continue
    }
    const missing = REQUIRED_SIGNING_AUDIT_LABELS.filter(label => !audit.labelsFound.includes(label))
    if (missing.length > 0) {
      problems.push(`${audit.arch}: 缺审计条目 ${missing.join(', ')}`)
    }
  }
  return {
    status: problems.length === 0 ? 'green' : 'red',
    detail: problems.length === 0
      ? `双架构签名审计完整（${REQUIRED_SIGNING_AUDIT_LABELS.join(' / ')}）`
      : problems.join('；'),
    remediation: problems.length === 0
      ? undefined
      : 'mac 产物必须有 Developer ID 签名＋公证审计才算可发布；无签名身份时自检红、发布拒绝（构建可跑）',
  }
}

export interface ValidationOutcome {
  publishable: boolean
  items: PackageCheckResult[]
  signing: { status: CheckStatus; detail: string; remediation?: string }
}

/** 整体裁决：任一项红即「不可发布」；黄/标注不拦。 */
export function evaluateValidation(input: {
  packages: PackageCheckInput[]
  signingAudits: SigningAuditInput[]
  signingIdentityPresent: boolean
}): ValidationOutcome {
  const items = input.packages.map(evaluatePackageCheck)
  const audits = input.signingIdentityPresent
    ? evaluateSigningAudits(input.signingAudits)
    : {
        status: 'red' as CheckStatus,
        detail: '无 Developer ID 签名身份，mac 判红',
        remediation: evaluateSigningAudits(input.signingAudits).remediation,
      }
  const red = items.some(item => item.status === 'red') || audits.status === 'red'
  return { publishable: !red, items, signing: audits }
}

// ---------------------------------------------------------------------------
// 发布源文件集（对照 RELEASE_ASSET_NAMES 白名单）
// ---------------------------------------------------------------------------

/** 组装产物必须恰好是十资产，多一个少一个都拒。 */
export function assertReleaseSourceFileSet(
  files: string[],
  expected: readonly string[] = RELEASE_ASSET_NAMES,
): void {
  const actual = [...files].sort()
  const wanted = [...expected].sort()
  const missing = wanted.filter(name => !actual.includes(name))
  const unexpected = actual.filter(name => !wanted.includes(name))
  if (missing.length > 0 || unexpected.length > 0) {
    throw new Error(
      `Release source file set mismatch; missing=[${missing.join(', ')}] unexpected=[${unexpected.join(', ')}]`,
    )
  }
}

// ---------------------------------------------------------------------------
// 发布计划（纯函数；dry-run 打印与 --execute 执行同一份计划）
// ---------------------------------------------------------------------------

export interface PublishStep {
  id: string
  title: string
  /** 确切命令（shell 形态）；manual 步骤只有提示无命令。 */
  command?: string
  /** 人工步骤：打印但 --execute 不执行（如 workflow_dispatch 恢复通道）。 */
  manual?: boolean
  /** 失败补偿步骤：仅在前面步骤失败后执行。 */
  compensation?: boolean
  note?: string
}

export interface PublishPlanInput {
  version: string
  tag: string
  commit: string
  repository: string
  sourceDir: string
  ssh: { host: string, user: string, port: number }
}

function serverExecCommand(remoteArgs: string): string {
  return `bash scripts/updates-server-exec.sh ${remoteArgs}`
}

/** 模式乙：对照 electron-release.yml 生产 job 的 updates-pull→verify→confirm 序列。 */
export function buildServerDirectPlan(input: PublishPlanInput): PublishStep[] {
  const stagingDir = `${SERVER_RELEASES_DIR}/electron/releases/.incoming-local-${input.version}`
  const publisher = '/usr/local/bin/bun /app/publish-electron-release.ts'
  const scpCommand = [
    'scp',
    '-i "$POLO_RELEASE_LANE_SSH_KEYFILE"',
    `-P ${input.ssh.port}`,
    '-o StrictHostKeyChecking=accept-new',
    `${input.sourceDir}/*`,
    `${input.ssh.user}@${input.ssh.host}:${stagingDir}/`,
  ].join(' ')
  return [
    {
      id: 'probe-capability',
      title: '只读探针：服务器发布器能力（schema=3 / assets=10）',
      command: serverExecCommand(`${publisher} capability`),
    },
    {
      id: 'probe-disk-headroom',
      title: '只读探针：服务器 releases 卷余量（发布器拒绝 ≥70%）',
      command: serverExecCommand(`sh -c 'df -P ${SERVER_RELEASES_DIR} | tail -1'`),
    },
    {
      id: 'prepare-rollback',
      title: '记录回滚前驱（prepare）',
      command: serverExecCommand(`${publisher} prepare --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
    },
    {
      id: 'stage-mkdir',
      title: '创建服务器侧暂存目录',
      command: serverExecCommand(`mkdir -p ${stagingDir}`),
    },
    {
      id: 'stage-upload',
      title: `scp 上传十资产到 ${stagingDir}`,
      command: scpCommand,
      note: '执行时由运行器把 UPDATES_SSH_KEY 物化到临时文件并注入 POLO_RELEASE_LANE_SSH_KEYFILE，用完即删',
    },
    {
      id: 'publish-source',
      title: '调发布器 publish（validateSource＋容量检查＋切换 electron/latest）',
      command: serverExecCommand(
        `${publisher} publish --source ${stagingDir} --releases-dir ${SERVER_RELEASES_DIR}`
        + ` --version ${input.version} --repository ${input.repository} --tag ${input.tag} --commit ${input.commit}`,
      ),
    },
    {
      id: 'public-verify',
      title: '公开面校验更新源',
      command: `bun scripts/electron-release-bundle.ts verify --url ${UPDATES_VERIFY_URL}`
        + ` --repository ${input.repository} --tag ${input.tag} --version ${input.version} --commit ${input.commit}`,
    },
    {
      id: 'confirm',
      title: '确认（confirm）',
      command: serverExecCommand(`${publisher} confirm --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
    },
    {
      id: 'assert-confirmed',
      title: '复核确认指针（assert-confirmed）',
      command: serverExecCommand(`${publisher} assert-confirmed --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
    },
    {
      id: 'rollback-failed',
      title: '补偿：回滚失败发布',
      command: serverExecCommand(`${publisher} rollback-failed --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
      compensation: true,
    },
    {
      id: 'assert-rollback-target',
      title: '补偿：证明精确前驱已恢复 latest',
      command: serverExecCommand(`${publisher} assert-rollback-target --releases-dir ${SERVER_RELEASES_DIR} --version ${input.version}`),
      compensation: true,
    },
  ]
}

/** 模式甲：上传十资产到既有 Draft ＋ 身份快照 ＋ 人工恢复通道提示。 */
export function buildGithubDraftPlan(input: PublishPlanInput): PublishStep[] {
  const releasesJson = `${LANE_DIR}/${input.version}/gh/github-releases.json`
  const selectionJson = `${LANE_DIR}/${input.version}/gh/draft-release-selection.json`
  const releaseJson = `${LANE_DIR}/${input.version}/gh/draft-release.json`
  const identityJson = `${LANE_DIR}/${input.version}/gh/draft-identity.json`
  const assets = RELEASE_ASSET_NAMES.map(name => `${input.sourceDir}/${name}`).join(' ')
  return [
    {
      id: 'fetch-releases',
      title: '拉取 Releases 列表（分页）',
      command: `gh api --paginate "repos/${input.repository}/releases?per_page=100" --slurp > ${releasesJson}`,
    },
    {
      id: 'select-draft',
      title: '严格选中该 tag＋commit 的唯一 Draft',
      command: `bun scripts/electron-release-draft-identity.ts select --github-releases ${releasesJson} --tag ${input.tag} --commit ${input.commit} --output ${selectionJson}`,
      note: '找不到（found 0）时先执行 create-draft 再重新 select',
    },
    {
      id: 'create-draft',
      title: 'Draft 不存在时：创建 Draft Release',
      command: `gh release create ${input.tag} ${assets} --repo ${input.repository} --draft --verify-tag --target ${input.commit} --title ${input.tag} --generate-notes`,
      note: '仅当 select-draft 报 found 0 时执行',
    },
    {
      id: 'upload-assets',
      title: '上传十资产到既有 Draft（同名覆盖，幂等可重跑）',
      command: `gh release upload ${input.tag} ${assets} --repo ${input.repository} --clobber`,
    },
    {
      id: 'fetch-selected-release',
      title: '取选中的 Draft 详情',
      command: `gh api "repos/${input.repository}/releases/$(jq -r .id ${selectionJson})" > ${releaseJson}`,
    },
    {
      id: 'snapshot-identity',
      title: '快照经批准的 Draft 资产身份（对照 draft 身份）',
      command: `bun scripts/electron-release-draft-identity.ts create --release-dir ${input.sourceDir} --github-release ${releaseJson} --output ${identityJson}`,
    },
    {
      id: 'dispatch-recovery',
      title: '人工：触发 workflow_dispatch 恢复通道走生产 job（有环境审批门）',
      command: `gh workflow run electron-release.yml --repo ${input.repository} -f recover_tag=${input.tag} -f recover_commit=${input.commit}`,
      manual: true,
      note: '生产 job 完成前 GitHub Release 仍是 Draft、更新服务器未切换',
    },
  ]
}

export function buildPublishPlan(mode: PublishMode, input: PublishPlanInput): PublishStep[] {
  return mode === 'github-draft' ? buildGithubDraftPlan(input) : buildServerDirectPlan(input)
}

// ---------------------------------------------------------------------------
// 守卫（--execute 放行条件）
// ---------------------------------------------------------------------------

const BASE_REQUIRED_CHECK_IDS = ['bun', 'node-modules', 'disk', 'updates-server', 'mac-signing-identity'] as const

/** 模式甲需要 gh；模式乙 GitHub 不可达时不要求 gh。公证凭据是黄项，不放必过清单。 */
export function requiredCheckIdsForMode(mode: PublishMode): string[] {
  return mode === 'github-draft'
    ? [...BASE_REQUIRED_CHECK_IDS, 'gh-auth']
    : [...BASE_REQUIRED_CHECK_IDS]
}

export interface PublishGuardInput {
  mode: PublishMode
  execute: boolean
  checks: CheckItem[]
  sourceReady: boolean
}

export interface PublishGuardVerdict {
  allowed: boolean
  reasons: string[]
}

export function evaluatePublishGuard(input: PublishGuardInput): PublishGuardVerdict {
  if (!input.execute) {
    return {
      allowed: false,
      reasons: ['dry-run：缺省不执行；--execute 且模式所需自检项全绿、发布源过本地校验才放行'],
    }
  }
  const reasons: string[] = []
  const byId = new Map(input.checks.map(item => [item.id, item]))
  for (const id of requiredCheckIdsForMode(input.mode)) {
    const item = byId.get(id)
    if (!item || item.status !== 'green') {
      reasons.push(`自检项 ${id} 不是绿（${item ? item.status : '缺失'}）`)
    }
  }
  if (!input.sourceReady) {
    reasons.push('发布源未通过本地 validateSource 校验')
  }
  return { allowed: reasons.length === 0, reasons }
}

// ---------------------------------------------------------------------------
// record
// ---------------------------------------------------------------------------

export const RECORD_SCHEMA = 'polo-local-release-lane-record/1' as const
export const WIN_LINUX_VERIFICATION_NOTE = '未真机验证：本链只做包内容检查（列举/魔数/体积），未在真实 Windows/Linux 环境安装验证' as const

export interface ReleaseRecord {
  schema: typeof RECORD_SCHEMA
  version: string
  tag: string
  commit: string
  repository: string
  mode: PublishMode
  recordedAt: string
  executed: boolean
  checks: Record<string, CheckStatus>
  validation: {
    publishable: boolean
    items: Array<{ target: string, name: string, status: CheckStatus, detail: string }>
    signing: { status: CheckStatus, detail: string }
  }
  winLinuxVerified: false
  winLinuxNote: string
  bookkeepingDebt: string[]
}

/** GitHub 记账欠账：模式乙完全没走 GitHub；模式甲走完生产 job 才算清。 */
export function buildBookkeepingDebt(mode: PublishMode, extra: string[] = []): string[] {
  const base = mode === 'server-direct'
    ? [
        'GitHub Release 尚未创建：事后在 GitHub 补建 Draft 并上传十资产（对照 electron-release-draft-identity.ts 白名单）',
        'GitHub Release 尚未公开发布：补齐资产身份后 PATCH draft=false',
        'publish-electron-release.ts finalize 未跑：须等 GitHub 公开发布完成后补（finalize＋assert-finalized）',
      ]
    : [
        'workflow_dispatch 恢复通道（electron-release.yml）尚未触发：生产 job 完成前 Release 仍是 Draft、更新服务器未切换',
      ]
  return [...base, ...extra]
}

export function buildReleaseRecord(input: {
  metadata: ReleaseMetadata
  mode: PublishMode
  recordedAt: string
  executed: boolean
  checks: CheckItem[]
  validation: ValidationOutcome
  extraDebts?: string[]
}): ReleaseRecord {
  return {
    schema: RECORD_SCHEMA,
    version: input.metadata.version,
    tag: input.metadata.tag,
    commit: input.metadata.commit,
    repository: input.metadata.repository,
    mode: input.mode,
    recordedAt: input.recordedAt,
    executed: input.executed,
    checks: Object.fromEntries(input.checks.map(item => [item.id, item.status])),
    validation: {
      publishable: input.validation.publishable,
      items: input.validation.items.map(item => ({
        target: item.target,
        name: item.name,
        status: item.status,
        detail: item.detail,
      })),
      signing: { status: input.validation.signing.status, detail: input.validation.signing.detail },
    },
    winLinuxVerified: false,
    winLinuxNote: WIN_LINUX_VERIFICATION_NOTE,
    bookkeepingDebt: buildBookkeepingDebt(input.mode, input.extraDebts),
  }
}

// ---------------------------------------------------------------------------
// IO 层（以下不再是纯函数；单测只测上面的纯逻辑与守卫）
// ---------------------------------------------------------------------------

interface ExecResult {
  exitCode: number
  stdout: string
  stderr: string
  timedOut: boolean
}

async function execCapture(
  command: string,
  args: string[],
  options: { cwd?: string, env?: Record<string, string>, timeoutMs?: number } = {},
): Promise<ExecResult> {
  const env = options.env
    ? Object.fromEntries(
        Object.entries({ ...process.env, ...options.env })
          .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
      )
    : undefined
  const proc = Bun.spawn([command, ...args], {
    cwd: options.cwd,
    env,
    stdout: 'pipe',
    stderr: 'pipe',
    stdin: 'ignore',
  })
  let timedOut = false
  const timer = options.timeoutMs
    ? setTimeout(() => {
        timedOut = true
        proc.kill()
      }, options.timeoutMs)
    : undefined
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ])
  const exitCode = await proc.exited
  if (timer) clearTimeout(timer)
  return { exitCode: timedOut ? -1 : exitCode, stdout, stderr, timedOut }
}

async function pathExists(path: string): Promise<boolean> {
  return await stat(path).then(() => true).catch(() => false)
}

async function repoRootDir(): Promise<string> {
  const result = await execCapture('git', ['rev-parse', '--show-toplevel'])
  if (result.exitCode !== 0) throw new Error('Not inside a git repository')
  return result.stdout.trim()
}

async function currentCommit(root: string): Promise<string> {
  const result = await execCapture('git', ['rev-parse', 'HEAD'], { cwd: root })
  if (result.exitCode !== 0) throw new Error(`git rev-parse HEAD failed: ${result.stderr.trim()}`)
  return result.stdout.trim().toLowerCase()
}

async function repositoryFromGit(root: string): Promise<string> {
  const result = await execCapture('git', ['remote', 'get-url', 'origin'], { cwd: root })
  const parsed = result.exitCode === 0 ? parseRepositoryFromRemote(result.stdout) : undefined
  if (!parsed) throw new Error('Cannot derive repository from git remote origin; pass --repository')
  return parsed
}

async function readElectronVersion(root: string): Promise<string> {
  const pkg = JSON.parse(await readFile(join(root, 'apps', 'electron', 'package.json'), 'utf8')) as { version?: string }
  if (!pkg.version || !isStrictSemver(pkg.version)) {
    throw new Error(`apps/electron/package.json has no strict SemVer version: ${String(pkg.version)}`)
  }
  return pkg.version
}

async function resolveMetadata(
  root: string,
  values: { version?: string, tag?: string, commit?: string, repository?: string },
): Promise<ReleaseMetadata> {
  const version = values.version ?? await readElectronVersion(root)
  const tag = values.tag ?? `v${version}`
  const commit = (values.commit ?? await currentCommit(root)).toLowerCase()
  const repository = values.repository ?? process.env.GITHUB_REPOSITORY ?? await repositoryFromGit(root)
  const metadata = { version, tag, commit, repository }
  assertReleaseMetadata(metadata)
  return metadata
}

async function laneVersionDir(root: string, version: string): Promise<string> {
  return join(root, LANE_DIR, version)
}

async function appendLog(root: string, slug: string, content: string): Promise<string> {
  const logsDir = join(root, LANE_LOGS_DIR)
  await mkdir(logsDir, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const path = join(logsDir, `${stamp}-${slug}.log`)
  await writeFile(path, content)
  return path
}

function printGateSummary(fields: Parameters<typeof formatGateSummary>[0]): void {
  console.log(formatGateSummary(fields))
}

// ---------------------------------------------------------------------------
// self-check 命令
// ---------------------------------------------------------------------------

async function collectSelfCheckItems(root: string): Promise<CheckItem[]> {
  const items: CheckItem[] = []

  const bunResult = await execCapture('bun', ['--version'])
  items.push(evaluateBunAvailability(bunResult.exitCode === 0, bunResult.stdout.trim()))

  items.push(evaluateNodeModules(await pathExists(join(root, 'node_modules'))))

  const filesystem = await statfs(root)
  items.push(evaluateDiskSpace(Number(filesystem.bfree) * Number(filesystem.bsize)))

  const missingSshEnv = !process.env.UPDATES_SSH_HOST?.trim() || !process.env.UPDATES_SSH_KEY?.trim()
  const probe: PublisherCapabilityProbe = { executed: false, exitCode: -1, output: '', missingSshEnv }
  if (!missingSshEnv) {
    const script = join(root, 'scripts', 'updates-server-exec.sh')
    const result = await execCapture('bash', [
      script, '/usr/local/bin/bun', '/app/publish-electron-release.ts', 'capability',
    ], {
      cwd: root,
      // 自检探针不重试：updates-server-exec.sh 的重试只该留给真实发布。
      env: { UPDATES_SSH_MAX_ATTEMPTS: '1', UPDATES_SSH_RETRY_BASE_SECONDS: '0' },
      timeoutMs: SSH_PROBE_TIMEOUT_MS,
    })
    probe.executed = !result.timedOut
    probe.exitCode = result.exitCode
    probe.output = `${result.stdout}\n${result.stderr}`
  }
  items.push(evaluatePublisherCapability(probe))

  const identitiesResult = await execCapture('security', ['find-identity', '-v', '-p', 'codesigning'])
  items.push(evaluateSigningIdentity(identitiesResult.exitCode === 0 ? parseDeveloperIdentities(identitiesResult.stdout) : []))

  const ghMissing = (await execCapture('sh', ['-c', 'command -v gh'])).exitCode !== 0
  const ghAuth = ghMissing ? { exitCode: 1 } : await execCapture('gh', ['auth', 'status'])
  items.push(evaluateGhAuth(ghAuth.exitCode === 0, ghMissing))

  items.push(evaluateNotarizationCredentials(process.env as Record<string, string | undefined>))
  return items
}

function printCheckItems(items: CheckItem[]): void {
  for (const item of items) {
    const marker = item.status === 'green' ? '绿' : item.status === 'yellow' ? '黄' : '红'
    console.log(`[${marker}] ${item.label}: ${item.detail}`)
    if (item.remediation) console.log(`       修复指引: ${item.remediation}`)
  }
}

async function runSelfCheck(root: string): Promise<number> {
  const summary = evaluateSelfCheck(await collectSelfCheckItems(root))
  printCheckItems(summary.items)
  console.log(`总结论: ${summary.verdict === 'ready' ? '可进入发版链（黄项不拦构建）' : `被红项阻塞: ${summary.blockedBy.join(', ')}`}`)

  const payload = {
    recordedAt: new Date().toISOString(),
    verdict: summary.verdict,
    blockedBy: summary.blockedBy,
    items: Object.fromEntries(summary.items.map(item => [item.id, item.status])),
  }
  await mkdir(join(root, LANE_DIR), { recursive: true })
  await writeFile(join(root, LANE_DIR, 'self-check-latest.json'), `${JSON.stringify(payload, null, 2)}\n`)

  return summary.verdict === 'ready' ? 0 : 1
}

// ---------------------------------------------------------------------------
// build 命令
// ---------------------------------------------------------------------------

export interface BuildTargetDef {
  id: string
  scriptArgs: string[]
  hostPlatform: 'darwin' | 'win32' | 'linux'
  stage: Array<{ from: string, to?: string }>
  kind: 'mac' | 'win' | 'linux'
}

export const BUILD_TARGETS: Record<string, BuildTargetDef> = {
  'mac-arm64': {
    id: 'mac-arm64',
    scriptArgs: ['run', 'electron:dist:mac', '--arch=arm64'],
    hostPlatform: 'darwin',
    // arm64 构建的 latest-mac.yml 按 workflow 同款改名，让双架构清单在暂存
    // 目录共存，交给 assemble 合并（electron-release-bundle.ts prepare）。
    stage: [
      { from: 'Polo-AI-arm64.dmg' },
      { from: 'Polo-AI-arm64.zip' },
      { from: 'latest-mac.yml', to: 'latest-mac-arm64.yml' },
    ],
    kind: 'mac',
  },
  'mac-x64': {
    id: 'mac-x64',
    scriptArgs: ['run', 'electron:dist:mac', '--arch=x64'],
    hostPlatform: 'darwin',
    stage: [
      { from: 'Polo-AI-x64.dmg' },
      { from: 'Polo-AI-x64.zip' },
      { from: 'latest-mac.yml' },
    ],
    kind: 'mac',
  },
  'win': {
    id: 'win',
    scriptArgs: ['run', 'electron:dist:win', '--arch=x64'],
    hostPlatform: 'win32',
    stage: [{ from: 'Polo-AI-x64.exe' }],
    kind: 'win',
  },
  'linux': {
    id: 'linux',
    scriptArgs: ['run', 'electron:dist:linux', '--arch=x64'],
    hostPlatform: 'linux',
    stage: [
      { from: 'Polo-AI-x64.AppImage' },
      { from: 'latest-linux.yml' },
    ],
    kind: 'linux',
  },
}

export const BUILD_TARGET_ORDER = ['mac-arm64', 'mac-x64', 'win', 'linux'] as const

async function runBuild(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      targets: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  if (!values.targets) throw new Error('Usage: build --targets <mac-arm64,mac-x64,win,linux|all> [--version <v>]')
  const requested = values.targets === 'all' ? BUILD_TARGET_ORDER : values.targets.split(',') as Array<keyof typeof BUILD_TARGETS>
  for (const id of requested) {
    if (!BUILD_TARGETS[id]) throw new Error(`Unknown build target: ${id}（可选 ${BUILD_TARGET_ORDER.join(', ')} 或 all）`)
  }

  const metadata = await resolveMetadata(root, values)
  const releaseDir = join(root, 'apps', 'electron', 'release')
  const collectedDir = join(await laneVersionDir(root, metadata.version), 'collected')
  const auditsDir = join(await laneVersionDir(root, metadata.version), 'audits')
  await mkdir(collectedDir, { recursive: true })
  await mkdir(auditsDir, { recursive: true })

  const logs: string[] = []
  const failures: string[] = []
  const steps: string[] = ['electron:build 全链', ...requested.map(id => `dist ${id}`)]
  let passed = 0
  let logContent = `local-release-lane build ${metadata.version} (${new Date().toISOString()})\n`

  const fullBuild = await execCapture('bun', ['run', 'electron:build'], { cwd: root })
  logContent += `\n$ bun run electron:build\nexit=${fullBuild.exitCode}\n${fullBuild.stdout}\n${fullBuild.stderr}\n`
  if (fullBuild.exitCode === 0) passed += 1
  else failures.push('electron:build 全链')

  const signingIdentity = await execCapture('security', ['find-identity', '-v', '-p', 'codesigning'])
  const identities = signingIdentity.exitCode === 0 ? parseDeveloperIdentities(signingIdentity.stdout) : []
  const macMode = resolveMacValidationMode({
    signingIdentityPresent: identities.length > 0,
    notarizationCredentialsPresent: NOTARIZATION_ENV_KEYS.every(key => process.env[key]?.trim()),
  })
  if (macMode === 'smoke') {
    const note = '无 Developer ID 签名身份或公证凭据：mac 构建退回 smoke 校验模式（构建可跑，产出未签名产物，validate/发布阶段判红拒绝）'
    console.log(`提示: ${note}`)
    logContent += `提示: ${note}\n`
  }

  for (const id of requested) {
    const target = BUILD_TARGETS[id]!
    if (target.hostPlatform !== process.platform) {
      const reason = `目标 ${id} 需要 ${target.hostPlatform} 宿主机（scripts/electron-dist.ts 拒绝跨平台打包），本机是 ${process.platform}`
      failures.push(`${id}: ${reason}`)
      logContent += `\n[skip] ${id}: ${reason}\n`
      continue
    }
    const env: Record<string, string> = {}
    if (target.kind === 'mac') {
      // 与 workflow 同款：per-arch 审计文件路径，避免双架构相互覆盖。
      env.POLO_AI_RELEASE_SIGNING_AUDIT_FILE
        = join(releaseDir, `release-signing-audit-macos-${id === 'mac-arm64' ? 'arm64' : 'x64'}.jsonl`)
      env.POLO_AI_ARTIFACT_VALIDATION_MODE = macMode
    }
    const distArgs = target.scriptArgs.slice(1)
    const result = await execCapture('bun', ['run', ...distArgs], { cwd: root, env })
    logContent += `\n$ bun ${distArgs.join(' ')}\nexit=${result.exitCode}\n${result.stdout}\n${result.stderr}\n`
    if (result.exitCode !== 0) {
      failures.push(`dist ${id} (exit ${result.exitCode})`)
      continue
    }
    let targetFailed = false
    let staged = 0
    for (const entry of target.stage) {
      const source = join(releaseDir, entry.from)
      if (!(await pathExists(source))) {
        failures.push(`${id}: 构建后缺产物 ${entry.from}`)
        targetFailed = true
        continue
      }
      await cp(source, join(collectedDir, entry.to ?? entry.from), { force: true })
      staged += 1
    }
    if (target.kind === 'mac') {
      const auditName = `release-signing-audit-macos-${id === 'mac-arm64' ? 'arm64' : 'x64'}.jsonl`
      if (await pathExists(join(releaseDir, auditName))) {
        await cp(join(releaseDir, auditName), join(auditsDir, auditName), { force: true })
      }
    }
    if (!targetFailed) {
      passed += 1
      logContent += `[stage] ${id}: ${staged} 个产物 → ${collectedDir}\n`
    }
  }

  const logPath = await appendLog(root, `build-${metadata.version}`, logContent)
  console.log(`构建步骤: ${steps.join(', ')}`)
  printGateSummary({
    verdict: failures.length === 0 ? 'green' : 'red',
    counts: `${passed}/${steps.length} 通过`,
    countsKey: '步骤',
    failuresKey: '失败',
    failures,
    logPath,
  })
  return failures.length === 0 ? 0 : 1
}

// ---------------------------------------------------------------------------
// validate 命令
// ---------------------------------------------------------------------------

async function listZip(path: string): Promise<boolean> {
  const result = await execCapture('unzip', ['-l', path], { timeoutMs: 60_000 })
  return result.exitCode === 0
}

async function hasSevenZip(): Promise<boolean> {
  return (await execCapture('sh', ['-c', 'command -v 7z'])).exitCode === 0
}

async function listArchiveWith7z(path: string): Promise<boolean> {
  const result = await execCapture('7z', ['l', path], { timeoutMs: 120_000 })
  return result.exitCode === 0
}

export async function collectPackageInputs(
  collectedDir: string,
  names: Array<{ name: string, target: 'mac' | 'win' | 'linux' }>,
): Promise<PackageCheckInput[]> {
  const sevenZip = await hasSevenZip()
  const inputs: PackageCheckInput[] = []
  for (const { name, target } of names) {
    const path = join(collectedDir, name)
    const exists = await pathExists(path)
    if (!exists) {
      inputs.push({ name, target, exists: false, sizeBytes: 0, magic: 'unknown', listable: null })
      continue
    }
    const fileStat = await stat(path)
    if (!fileStat.isFile()) {
      inputs.push({ name, target, exists: false, sizeBytes: 0, magic: 'unknown', listable: null })
      continue
    }
    const bytes = new Uint8Array(await Bun.file(path).slice(0, 8).arrayBuffer())
    const sizeBytes = fileStat.size
    let listable: boolean | null = null
    if (extensionOf(name) === '.zip') listable = await listZip(path)
    else if (sevenZip) listable = await listArchiveWith7z(path)
    inputs.push({ name, target, exists: true, sizeBytes, magic: detectMagic(bytes), listable })
  }
  return inputs
}

async function collectSigningAudits(auditDirs: string[]): Promise<SigningAuditInput[]> {
  const audits: SigningAuditInput[] = []
  for (const arch of ['x64', 'arm64'] as const) {
    const name = `release-signing-audit-macos-${arch}.jsonl`
    let contents: string | undefined
    for (const dir of auditDirs) {
      const path = join(dir, name)
      if (await pathExists(path)) {
        contents = await readFile(path, 'utf8')
        break
      }
    }
    const labelsFound = contents
      ? REQUIRED_SIGNING_AUDIT_LABELS.filter(label => contents!.includes(label))
      : []
    audits.push({
      arch,
      exists: contents !== undefined,
      nonEmpty: (contents ?? '').trim() !== '',
      labelsFound,
    })
  }
  return audits
}

async function resolveSigningIdentityPresent(): Promise<boolean> {
  const result = await execCapture('security', ['find-identity', '-v', '-p', 'codesigning'])
  return result.exitCode === 0 && parseDeveloperIdentities(result.stdout).length > 0
}

/** validate/record 共用的核心校验（IO 采集 → evaluateValidation 纯判定）。 */
async function runValidationCore(
  root: string,
  metadata: ReleaseMetadata,
  collectedDir: string,
): Promise<ValidationOutcome> {
  const packageNames: Array<{ name: string, target: 'mac' | 'win' | 'linux' }> = [
    { name: 'Polo-AI-x64.zip', target: 'mac' },
    { name: 'Polo-AI-arm64.zip', target: 'mac' },
    { name: 'Polo-AI-x64.dmg', target: 'mac' },
    { name: 'Polo-AI-arm64.dmg', target: 'mac' },
    { name: 'Polo-AI-x64.exe', target: 'win' },
    { name: 'Polo-AI-x64.AppImage', target: 'linux' },
  ]
  const packages = await collectPackageInputs(collectedDir, packageNames)
  const versionDir = await laneVersionDir(root, metadata.version)
  const signingAudits = await collectSigningAudits([join(versionDir, 'audits'), join(root, 'apps', 'electron', 'release')])
  return evaluateValidation({
    packages,
    signingAudits,
    signingIdentityPresent: await resolveSigningIdentityPresent(),
  })
}

async function runValidate(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      dir: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  const metadata = await resolveMetadata(root, values)
  const collectedDir = values.dir ?? join(await laneVersionDir(root, metadata.version), 'collected')
  const outcome = await runValidationCore(root, metadata, collectedDir)

  for (const item of outcome.items) {
    const marker = item.status === 'green' ? '绿' : item.status === 'yellow' ? '黄' : '红'
    console.log(`[${marker}] ${item.target}/${item.name}: ${item.detail}`)
  }
  const marker = outcome.signing.status === 'green' ? '绿' : '红'
  console.log(`[${marker}] mac 签名审计: ${outcome.signing.detail}`)
  if (outcome.signing.remediation) console.log(`       修复指引: ${outcome.signing.remediation}`)
  console.log(`整体: ${outcome.publishable ? '可发布（win/linux 未真机验证标注进 record）' : '不可发布'}`)

  const failures = [
    ...outcome.items.filter(item => item.status === 'red').map(item => `${item.target}/${item.name}`),
    ...(outcome.signing.status === 'red' ? ['mac 签名审计'] : []),
  ]
  const logPath = await appendLog(root, `validate-${metadata.version}`, JSON.stringify({ metadata, outcome }, null, 2))
  printGateSummary({
    verdict: outcome.publishable ? 'green' : 'red',
    counts: `${outcome.items.length + 1} 项中 ${outcome.items.length + 1 - failures.length} 通过`,
    countsKey: '检查',
    failuresKey: '失败',
    failures,
    logPath,
  })
  return outcome.publishable ? 0 : 1
}

// ---------------------------------------------------------------------------
// assemble 命令（复用 electron-release-bundle.ts prepare = draft-release job 同一入口）
// ---------------------------------------------------------------------------

async function runAssemble(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      out: { type: 'string' },
      source: { type: 'string' },
      'install-script': { type: 'string' },
      repository: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
      'published-at': { type: 'string' },
    },
    strict: true,
  })
  if (!values.out) throw new Error('Usage: assemble --out <dir> [--source <collected-dir>] [--repository ...] [--tag ...] [--commit ...]')
  const metadata = await resolveMetadata(root, values)
  const sourceDir = values.source ?? join(await laneVersionDir(root, metadata.version), 'collected')
  const installScript = values['install-script'] ?? join(root, 'scripts', 'install-app.sh')

  const contract = await prepareReleaseBundle({
    inputDir: sourceDir,
    outputDir: resolve(values.out),
    installScript,
    repository: metadata.repository,
    tag: metadata.tag,
    version: metadata.version,
    commitSha: metadata.commit,
    publishedAt: values['published-at'] ?? new Date().toISOString(),
  })
  // 组装完本地复刻文件集完整性：恰好十资产（prepareReleaseBundle 内部已跑
  // validateSource：sha 对齐、只许常规文件、契约可解析；这里再对照白名单）。
  const files = (await readdir(resolve(values.out))).sort()
  assertReleaseSourceFileSet(files)
  if (contract.schemaVersion !== RELEASE_CONTRACT_SCHEMA_VERSION) {
    throw new Error(`Assembled contract unexpectedly uses schema ${contract.schemaVersion}`)
  }
  console.log(`发布源已组装: ${resolve(values.out)}`)
  console.log(`十资产齐全; 契约 schema=${contract.schemaVersion}, tag=${contract.tag}, commit=${contract.commitSha.slice(0, 12)}`)
  return 0
}

// ---------------------------------------------------------------------------
// publish 命令（缺省 dry-run；--execute 只实现＋单测守卫逻辑）
// ---------------------------------------------------------------------------

async function runPublish(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string' },
      execute: { type: 'boolean' },
      source: { type: 'string' },
      repository: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  if (values.mode !== 'github-draft' && values.mode !== 'server-direct') {
    throw new Error('Usage: publish --mode <github-draft|server-direct> [--execute] [--source <dir>]')
  }
  const mode: PublishMode = values.mode
  const metadata = await resolveMetadata(root, values)
  const sourceDir = resolve(values.source ?? join(await laneVersionDir(root, metadata.version), 'release'))
  if (!(await pathExists(sourceDir))) {
    throw new Error(`发布源不存在：${sourceDir}（先跑 assemble --out ${sourceDir}）`)
  }
  // 前置：发布源本地复刻 validateSource（不触网）。
  await validateSource(sourceDir, {
    repository: metadata.repository,
    tag: metadata.tag,
    version: metadata.version,
    commitSha: metadata.commit,
  })

  const sshHost = process.env.UPDATES_SSH_HOST?.trim()
  const plan = buildPublishPlan(mode, {
    ...metadata,
    sourceDir,
    ssh: {
      host: sshHost ?? '<UPDATES_SSH_HOST>',
      user: process.env.UPDATES_SSH_USER?.trim() || 'ubuntu',
      port: Number(process.env.UPDATES_SSH_PORT ?? 22),
    },
  })

  const executing = values.execute === true
  let checks: CheckItem[]
  if (executing) {
    // --execute 强制内嵌自检：现场重跑全部检查项（顺带刷新快照），不全绿即拒。
    console.log('内嵌自检（--execute 强制现场重跑）…')
    checks = await collectSelfCheckItems(root)
    printCheckItems(checks)
    await mkdir(join(root, LANE_DIR), { recursive: true })
    const summary = evaluateSelfCheck(checks)
    await writeFile(join(root, LANE_DIR, 'self-check-latest.json'), `${JSON.stringify({
      recordedAt: new Date().toISOString(),
      verdict: summary.verdict,
      blockedBy: summary.blockedBy,
      items: Object.fromEntries(checks.map(item => [item.id, item.status])),
    }, null, 2)}\n`)
  } else {
    const selfCheckRaw = await readFile(join(root, LANE_DIR, 'self-check-latest.json'), 'utf8')
      .then(JSON.parse as (text: string) => { items?: Record<string, CheckStatus> })
      .catch(() => ({ items: {} as Record<string, CheckStatus> }))
    checks = Object.entries(selfCheckRaw.items ?? {}).map(([id, status]) => ({
      id,
      label: id,
      status,
      detail: '来自 self-check-latest.json 快照（dry-run 展示用；--execute 会现场重跑）',
    }))
  }
  const guard = evaluatePublishGuard({ mode, execute: executing, checks, sourceReady: true })

  console.log(`publish 模式: ${mode}${executing ? '（--execute）' : '（dry-run 缺省，不执行）'}`)
  console.log(`发布源: ${sourceDir}（已通过本地 validateSource）`)
  console.log(`前置条件: 内嵌自检必过项 = ${requiredCheckIdsForMode(mode).join(', ')}；发布源过本地校验`)
  for (const step of plan) {
    const tag = step.manual ? '[人工]' : step.compensation ? '[补偿]' : '[执行]'
    console.log(`\n${tag} ${step.id}: ${step.title}`)
    if (step.command) console.log(`  $ ${step.command}`)
    if (step.note) console.log(`  # ${step.note}`)
  }

  if (!guard.allowed) {
    console.log(`\n不放行执行: ${guard.reasons.join('；')}`)
    return executing ? 1 : 0
  }
  await executePublishPlan(root, metadata, mode, plan)
  return 0
}

/** --execute 的真实执行序列。开发/测试期间禁止调用（见文件头安全边界）。 */
async function executePublishPlan(
  root: string,
  metadata: ReleaseMetadata,
  mode: PublishMode,
  plan: PublishStep[],
): Promise<void> {
  const versionDir = await laneVersionDir(root, metadata.version)
  await mkdir(join(versionDir, 'gh'), { recursive: true })
  let logContent = `publish ${metadata.version} mode=${mode} (${new Date().toISOString()})\n`
  let keyFile: string | undefined
  const cleanupKeyFile = () => {
    if (keyFile) {
      Bun.spawnSync(['rm', '-f', keyFile])
      keyFile = undefined
    }
  }
  try {
    for (const step of plan.filter(candidate => !candidate.manual && !candidate.compensation && candidate.command)) {
      console.log(`\n[执行] ${step.id}: ${step.title}`)
      let env: Record<string, string> | undefined
      if (step.command!.includes('POLO_RELEASE_LANE_SSH_KEYFILE')) {
        const key = process.env.UPDATES_SSH_KEY
        if (!key) throw new Error('缺 UPDATES_SSH_KEY，无法物化 scp 密钥文件')
        keyFile = join(tmpdir(), `polo-lane-key-${Date.now()}`)
        await writeFile(keyFile, `${key}\n`, { mode: 0o600 })
        env = { POLO_RELEASE_LANE_SSH_KEYFILE: keyFile }
      }
      const result = await execCapture('bash', ['-c', step.command!], { cwd: root, env, timeoutMs: 30 * 60_000 })
      logContent += `\n$ ${step.command}\nexit=${result.exitCode}\n${result.stdout}\n${result.stderr}\n`
      if (result.exitCode !== 0) {
        console.error(`步骤失败: ${step.id}（exit ${result.exitCode}），转补偿序列`)
        await runCompensation(root, plan, logContent)
        throw new Error(`publish 步骤失败: ${step.id}`)
      }
    }
  } finally {
    cleanupKeyFile()
    await appendLog(root, `publish-${metadata.version}`, logContent)
  }
  console.log(`\n${mode} 执行完成。记账欠账（写入 record）：`)
  for (const debt of buildBookkeepingDebt(mode)) console.log(`  - ${debt}`)
}

async function runCompensation(root: string, plan: PublishStep[], logContent: string): Promise<void> {
  for (const step of plan.filter(candidate => candidate.compensation && candidate.command)) {
    console.log(`[补偿] ${step.id}: ${step.title}`)
    const result = await execCapture('bash', ['-c', step.command!], { cwd: root, timeoutMs: 10 * 60_000 })
    logContent += `\n$ ${step.command}\nexit=${result.exitCode}\n${result.stdout}\n${result.stderr}\n`
    if (result.exitCode !== 0) console.error(`补偿步骤失败: ${step.id}（exit ${result.exitCode}）——需人工按 updates-rollback-failed 语义处置`)
  }
}

// ---------------------------------------------------------------------------
// record 命令
// ---------------------------------------------------------------------------

async function runRecord(root: string, argv: string[]): Promise<number> {
  const { values } = parseArgs({
    args: argv,
    options: {
      mode: { type: 'string' },
      executed: { type: 'boolean' },
      debt: { type: 'string' },
      source: { type: 'string' },
      repository: { type: 'string' },
      tag: { type: 'string' },
      commit: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
  })
  if (values.mode !== 'github-draft' && values.mode !== 'server-direct') {
    throw new Error('Usage: record --mode <github-draft|server-direct> [--executed] [--debt <逗号分隔追加欠账>]')
  }
  const metadata = await resolveMetadata(root, values)
  // record 校验的是组装后的发布源（缺省 <lane>/<version>/release）。
  const sourceDir = resolve(values.source ?? join(await laneVersionDir(root, metadata.version), 'release'))
  await validateSource(sourceDir, {
    repository: metadata.repository,
    tag: metadata.tag,
    version: metadata.version,
    commitSha: metadata.commit,
  })
  const collectedDir = values.source
    ? sourceDir
    : join(await laneVersionDir(root, metadata.version), 'collected')
  const outcome = await runValidationCore(root, metadata, await pathExists(collectedDir) ? collectedDir : sourceDir)
  const selfCheck = await readFile(join(root, LANE_DIR, 'self-check-latest.json'), 'utf8')
    .then(JSON.parse as (text: string) => { items?: Record<string, CheckStatus> })
    .catch(() => ({ items: {} as Record<string, CheckStatus> }))
  const checks: CheckItem[] = Object.entries(selfCheck.items ?? {}).map(([id, status]) => ({
    id,
    label: id,
    status,
    detail: '来自 self-check-latest.json',
  }))
  const record = buildReleaseRecord({
    metadata,
    mode: values.mode,
    recordedAt: new Date().toISOString(),
    executed: values.executed === true,
    checks,
    validation: outcome,
    extraDebts: values.debt ? values.debt.split(',').filter(entry => entry.trim() !== '') : [],
  })
  const recordPath = join(await laneVersionDir(root, metadata.version), 'record.json')
  await mkdir(join(root, LANE_DIR, metadata.version), { recursive: true })
  await writeFile(recordPath, `${JSON.stringify(record, null, 2)}\n`)
  console.log(`record 已写入: ${recordPath}`)
  console.log(`bookkeepingDebt: ${record.bookkeepingDebt.length} 项`)
  return 0
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

const USAGE = 'Usage: local-release-lane.ts <self-check|build|validate|assemble|publish|record> [options]'

async function main(): Promise<void> {
  const [command = '', ...argv] = process.argv.slice(2)
  const root = await repoRootDir()
  switch (command) {
    case 'self-check':
      process.exitCode = await runSelfCheck(root)
      return
    case 'build':
      process.exitCode = await runBuild(root, argv)
      return
    case 'validate':
      process.exitCode = await runValidate(root, argv)
      return
    case 'assemble':
      process.exitCode = await runAssemble(root, argv)
      return
    case 'publish':
      process.exitCode = await runPublish(root, argv)
      return
    case 'record':
      process.exitCode = await runRecord(root, argv)
      return
    default:
      throw new Error(USAGE)
  }
}

if (import.meta.main) await main()
